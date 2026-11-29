// One schema for every agent. Parsers turn vendor logs into these records;
// everything else (reports, forecasts, policy budgets) only reads these.

export type AgentName = "claude-code" | "codex";

export interface UsageEvent {
  agent: AgentName;
  sessionId: string;
  /** Epoch milliseconds. */
  timestamp: number;
  model: string;
  /** Working directory the agent ran in. */
  project: string;
  /** Input tokens that were NOT served from cache. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Subset of cacheWriteTokens written with a 1-hour TTL (billed higher than 5-minute writes). */
  cacheWrite1hTokens?: number;
  /** Informational: reasoning tokens are already included in outputTokens. */
  reasoningTokens: number;
}

export interface ActionEvent {
  agent: AgentName;
  sessionId: string;
  timestamp: number;
  project: string;
  tool: string;
  /** Short description: the shell command or file path, truncated. */
  summary: string;
}

export interface RateLimitSnapshot {
  agent: AgentName;
  timestamp: number;
  /** e.g. 300 for the 5-hour window, 10080 for the weekly window. */
  windowMinutes: number;
  usedPercent: number;
  /** Epoch milliseconds, if the vendor reports it. */
  resetsAt?: number;
  plan?: string;
}

export interface Ledger {
  usage: UsageEvent[];
  actions: ActionEvent[];
  limits: RateLimitSnapshot[];
}

export function emptyLedger(): Ledger {
  return { usage: [], actions: [], limits: [] };
}

export function totalTokens(u: UsageEvent): number {
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}
