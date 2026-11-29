import { existsSync } from "node:fs";
import { appendAudit } from "./audit.js";
import { truncate } from "./files.js";
import { loadLedger } from "./load.js";
import { parseClaudeFile, describeToolInput } from "./parsers/claude.js";
import { Decision, evaluate, findPolicyFile, loadPolicy, Policy } from "./policy.js";
import { loadPrices, PriceBook } from "./pricing.js";
import { emptyLedger } from "./schema.js";
import { totalCost } from "./report.js";

// Claude Code PreToolUse hook. Claude Code pipes a JSON payload on stdin:
//   { session_id, transcript_path, cwd, hook_event_name, tool_name, tool_input }
// To block, we print a JSON decision on stdout and exit 0.
// The hook FAILS OPEN: any internal error allows the call. This is governance and
// visibility, not a security boundary.

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function startOfToday(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

async function checkBudgets(policy: Policy, transcriptPath: string | undefined, prices: PriceBook): Promise<Decision | null> {
  const b = policy.budgets ?? {};
  if (b.session_usd && transcriptPath && existsSync(transcriptPath)) {
    const l = emptyLedger();
    await parseClaudeFile(transcriptPath, l, new Set());
    const spent = totalCost(l.usage, prices);
    if (spent >= b.session_usd) {
      return { decision: "deny", rule: "budget-session", reason: `Session budget reached: $${spent.toFixed(2)} of $${b.session_usd} (API-equivalent). Start a new session or raise budgets.session_usd in .agentpolicy.yaml.` };
    }
  }
  if (b.daily_usd) {
    const since = startOfToday();
    const l = await loadLedger({ sinceMs: since });
    const spent = totalCost(l.usage, prices);
    if (spent >= b.daily_usd) {
      return { decision: "deny", rule: "budget-daily", reason: `Daily budget reached across all agents: $${spent.toFixed(2)} of $${b.daily_usd} (API-equivalent). Raise budgets.daily_usd in .agentpolicy.yaml to continue.` };
    }
  }
  return null;
}

export async function runHook(): Promise<void> {
  let payload: any;
  try {
    payload = JSON.parse(await readStdin());
  } catch {
    return; // Not a hook invocation we understand: allow.
  }
  const cwd = String(payload.cwd ?? process.cwd());
  const policyFile = findPolicyFile(cwd);
  if (!policyFile) return;

  let policy: Policy;
  try {
    policy = loadPolicy(policyFile);
  } catch (e: any) {
    process.stderr.write(`agent-ledger: ignoring invalid policy ${policyFile}: ${e.message}\n`);
    return;
  }

  const tool = String(payload.tool_name ?? "");
  const input = payload.tool_input ?? {};
  let d = evaluate({ tool, input, cwd }, policy);

  if (d.decision === "allow" && (policy.budgets?.session_usd || policy.budgets?.daily_usd)) {
    try {
      const prices = await loadPrices(false);
      const b = await checkBudgets(policy, payload.transcript_path, prices);
      if (b) d = policy.mode === "warn" ? { ...b, decision: "warn" } : b;
    } catch {
      /* fail open */
    }
  }

  if (policy.audit !== false && d.decision !== "allow") {
    appendAudit({
      ts: new Date().toISOString(),
      agent: "claude-code",
      session: String(payload.session_id ?? ""),
      cwd,
      tool,
      summary: truncate(describeToolInput(tool, input)),
      decision: d.decision,
      rule: d.rule,
      reason: d.reason,
    });
  }

  if (d.decision === "deny") {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `[agent-ledger:${d.rule}] ${d.reason}`,
        },
      }),
    );
  } else if (d.decision === "warn") {
    process.stdout.write(JSON.stringify({ systemMessage: `agent-ledger warning (${d.rule}): ${d.reason}` }));
  }
}
