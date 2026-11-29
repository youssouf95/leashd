import { loadClaude } from "./parsers/claude.js";
import { loadCodex } from "./parsers/codex.js";
import { AgentName, Ledger, emptyLedger } from "./schema.js";

export interface LoadOptions {
  sinceMs?: number;
  agents?: AgentName[];
}

/** Load and merge every supported agent's logs into one ledger. */
export async function loadLedger(opts: LoadOptions = {}): Promise<Ledger> {
  const sinceMs = opts.sinceMs ?? 0;
  const agents = opts.agents ?? ["claude-code", "codex"];
  const parts = await Promise.all([
    agents.includes("claude-code") ? loadClaude(sinceMs) : Promise.resolve(emptyLedger()),
    agents.includes("codex") ? loadCodex(sinceMs) : Promise.resolve(emptyLedger()),
  ]);
  const out = emptyLedger();
  for (const p of parts) {
    out.usage.push(...p.usage.filter((u) => u.timestamp >= sinceMs));
    out.actions.push(...p.actions.filter((a) => a.timestamp >= sinceMs));
    out.limits.push(...p.limits.filter((l) => l.timestamp >= sinceMs));
  }
  out.usage.sort((a, b) => a.timestamp - b.timestamp);
  out.actions.sort((a, b) => a.timestamp - b.timestamp);
  out.limits.sort((a, b) => a.timestamp - b.timestamp);
  return out;
}
