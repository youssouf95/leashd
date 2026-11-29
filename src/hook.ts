import { existsSync } from "node:fs";
import { appendAudit } from "./audit.js";
import { truncate } from "./files.js";
import { loadLedger } from "./load.js";
import { parseClaudeFile, describeToolInput } from "./parsers/claude.js";
import { parseCodexFile } from "./parsers/codex.js";
import { Decision, evaluate, findPolicyFile, loadPolicy, patchPaths, Policy } from "./policy.js";
import { loadPrices, PriceBook } from "./pricing.js";
import { AgentName, emptyLedger } from "./schema.js";
import { totalCost } from "./report.js";

// PreToolUse hook for Claude Code and Codex CLI. Both pipe the same JSON shape on stdin:
//   { session_id, transcript_path, cwd, hook_event_name, tool_name, tool_input }
// (Codex adds turn_id, model and tool_use_id; its shell tool is "Bash" and its file edits
// are "apply_patch" with the patch text in tool_input.command.)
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

async function checkBudgets(policy: Policy, agent: AgentName, transcriptPath: string | undefined, prices: PriceBook): Promise<Decision | null> {
  const b = policy.budgets ?? {};
  if (b.session_usd && transcriptPath && existsSync(transcriptPath)) {
    const l = emptyLedger();
    if (agent === "codex") await parseCodexFile(transcriptPath, l);
    else await parseClaudeFile(transcriptPath, l, new Set());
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

/** Which agent called us: the installer passes --agent, else Codex payloads carry a turn_id. */
export function detectAgent(payload: any, flag?: string): AgentName {
  if (flag === "codex" || flag === "claude-code") return flag;
  return payload && typeof payload.turn_id === "string" ? "codex" : "claude-code";
}

function summarize(tool: string, input: any): string {
  const cmd = input?.command;
  if (tool === "apply_patch" && typeof cmd === "string") return truncate(`patch: ${patchPaths(cmd).join(", ")}`);
  return truncate(describeToolInput(tool, input));
}

export async function runHook(agentFlag?: string): Promise<void> {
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

  const agent = detectAgent(payload, agentFlag);
  const tool = String(payload.tool_name ?? "");
  const input = payload.tool_input ?? {};
  let d = evaluate({ tool, input, cwd }, policy);

  if (d.decision === "allow" && (policy.budgets?.session_usd || policy.budgets?.daily_usd)) {
    try {
      const prices = await loadPrices(false);
      const b = await checkBudgets(policy, agent, payload.transcript_path, prices);
      if (b) d = policy.mode === "warn" ? { ...b, decision: "warn" } : b;
    } catch {
      /* fail open */
    }
  }

  if (policy.audit !== false && d.decision !== "allow") {
    appendAudit({
      ts: new Date().toISOString(),
      agent,
      session: String(payload.session_id ?? ""),
      cwd,
      tool,
      summary: summarize(tool, input),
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
          // Codex appends its own ". Command: …", so drop our trailing period there.
          permissionDecisionReason: `[agent-ledger:${d.rule}] ${agent === "codex" ? String(d.reason).replace(/\.$/, "") : d.reason}`,
        },
      }),
    );
  } else if (d.decision === "warn") {
    process.stdout.write(JSON.stringify({ systemMessage: `agent-ledger warning (${d.rule}): ${d.reason}` }));
  }
}
