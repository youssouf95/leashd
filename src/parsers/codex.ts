import { listJsonl, readJsonl, codexSessionDirs, truncate } from "../files.js";
import { Ledger, emptyLedger } from "../schema.js";

// Codex CLI writes rollout files under ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl.
// `event_msg` / `token_count` entries carry cumulative `total_token_usage` for the session
// and `rate_limits` with the vendor's own used_percent for the 5h and weekly windows.
// We diff the cumulative totals, so repeated token_count events are counted once.
// OpenAI convention: input_tokens INCLUDES cached_input_tokens, and output_tokens
// INCLUDES reasoning_output_tokens.

interface Totals {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

function readTotals(t: any): Totals {
  return {
    input: t?.input_tokens ?? 0,
    cached: t?.cached_input_tokens ?? 0,
    cacheWrite: t?.cache_write_input_tokens ?? 0,
    output: t?.output_tokens ?? 0,
    reasoning: t?.reasoning_output_tokens ?? 0,
  };
}

export async function parseCodexFile(file: string, ledger: Ledger): Promise<void> {
  let sessionId = "";
  let project = "";
  let model = "unknown";
  let prev: Totals = { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 };

  for await (const o of readJsonl(file)) {
    const p = o.payload ?? {};
    const ts = Date.parse(o.timestamp);
    if (Number.isNaN(ts)) continue;

    if (o.type === "session_meta") {
      sessionId = String(p.id ?? p.session_id ?? sessionId);
      project = String(p.cwd ?? project);
      continue;
    }
    if (o.type === "turn_context") {
      if (p.model) model = String(p.model);
      if (p.cwd) project = String(p.cwd);
      continue;
    }

    if (o.type === "event_msg" && p.type === "token_count") {
      const total = p.info?.total_token_usage;
      if (total) {
        const cur = readTotals(total);
        const d = {
          input: cur.input - prev.input,
          cached: cur.cached - prev.cached,
          cacheWrite: cur.cacheWrite - prev.cacheWrite,
          output: cur.output - prev.output,
          reasoning: cur.reasoning - prev.reasoning,
        };
        if (d.input + d.output > 0 && d.input >= 0 && d.output >= 0) {
          ledger.usage.push({
            agent: "codex",
            sessionId,
            timestamp: ts,
            model,
            project,
            inputTokens: Math.max(0, d.input - d.cached),
            outputTokens: d.output,
            cacheReadTokens: Math.max(0, d.cached),
            cacheWriteTokens: Math.max(0, d.cacheWrite),
            reasoningTokens: Math.max(0, d.reasoning),
          });
        }
        // A reset (new totals lower than before) means a fresh counter.
        prev = cur;
      }
      const rl = p.rate_limits;
      if (rl) {
        for (const w of [rl.primary, rl.secondary]) {
          if (!w || typeof w.used_percent !== "number") continue;
          ledger.limits.push({
            agent: "codex",
            timestamp: ts,
            windowMinutes: w.window_minutes ?? 0,
            usedPercent: w.used_percent,
            resetsAt: typeof w.resets_at === "number" ? w.resets_at * 1000 : undefined,
            plan: rl.plan_type ?? undefined,
          });
        }
      }
      continue;
    }

    if (o.type === "response_item" && (p.type === "function_call" || p.type === "local_shell_call" || p.type === "custom_tool_call")) {
      let summary = "";
      try {
        const args = typeof p.arguments === "string" ? JSON.parse(p.arguments) : p.arguments ?? p.action ?? p.input;
        const cmd = args?.command;
        summary = Array.isArray(cmd) ? cmd.join(" ") : typeof cmd === "string" ? cmd : JSON.stringify(args ?? "");
      } catch {
        summary = String(p.arguments ?? p.input ?? "");
      }
      ledger.actions.push({
        agent: "codex",
        sessionId,
        timestamp: ts,
        project,
        tool: String(p.name ?? p.type),
        summary: truncate(summary),
      });
    }
  }
}

export async function loadCodex(sinceMs = 0, dirs = codexSessionDirs()): Promise<Ledger> {
  const ledger = emptyLedger();
  const files = new Set<string>();
  for (const d of dirs) for (const f of listJsonl(d, sinceMs)) files.add(f);
  for (const f of files) await parseCodexFile(f, ledger);
  return ledger;
}
