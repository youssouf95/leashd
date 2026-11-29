import { listJsonl, readJsonl, claudeProjectsDir, truncate } from "../files.js";
import { Ledger, emptyLedger } from "../schema.js";

// Claude Code writes one JSONL transcript per session under ~/.claude/projects/<project>/.
// Assistant entries carry `message.usage`. A single API response can be split across
// several entries (one per content block) that repeat the same usage, so we dedupe by
// message id + request id.

export function describeToolInput(name: string, input: any): string {
  if (!input || typeof input !== "object") return "";
  if (typeof input.command === "string") return truncate(input.command);
  if (typeof input.file_path === "string") return truncate(input.file_path);
  if (typeof input.notebook_path === "string") return truncate(input.notebook_path);
  if (typeof input.path === "string" && typeof input.pattern === "string") return truncate(`${input.pattern} in ${input.path}`);
  if (typeof input.pattern === "string") return truncate(input.pattern);
  if (typeof input.url === "string") return truncate(input.url);
  if (typeof input.query === "string") return truncate(input.query);
  if (typeof input.description === "string") return truncate(input.description);
  return truncate(name);
}

export async function parseClaudeFile(file: string, ledger: Ledger, seen: Set<string>): Promise<void> {
  for await (const o of readJsonl(file)) {
    if (o.type !== "assistant" || !o.message) continue;
    const msg = o.message;
    const ts = Date.parse(o.timestamp);
    if (Number.isNaN(ts)) continue;
    const sessionId = String(o.sessionId ?? "");
    const project = String(o.cwd ?? "");

    const key = `${msg.id ?? o.uuid}:${o.requestId ?? ""}`;
    const u = msg.usage;
    if (u && !seen.has(key)) {
      seen.add(key);
      // Synthetic entries (errors, local commands) have model "<synthetic>" and zero usage.
      if (msg.model && msg.model !== "<synthetic>") {
        ledger.usage.push({
          agent: "claude-code",
          sessionId,
          timestamp: ts,
          model: String(msg.model),
          project,
          inputTokens: u.input_tokens ?? 0,
          outputTokens: u.output_tokens ?? 0,
          cacheReadTokens: u.cache_read_input_tokens ?? 0,
          cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
          cacheWrite1hTokens: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
          reasoningTokens: u.output_tokens_details?.thinking_tokens ?? 0,
        });
      }
    }

    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type !== "tool_use") continue;
        const actionKey = `tool:${block.id}`;
        if (seen.has(actionKey)) continue;
        seen.add(actionKey);
        ledger.actions.push({
          agent: "claude-code",
          sessionId,
          timestamp: ts,
          project,
          tool: String(block.name),
          summary: describeToolInput(String(block.name), block.input),
        });
      }
    }
  }
}

export async function loadClaude(sinceMs = 0, dir = claudeProjectsDir()): Promise<Ledger> {
  const ledger = emptyLedger();
  const seen = new Set<string>();
  for (const f of listJsonl(dir, sinceMs)) await parseClaudeFile(f, ledger, seen);
  return ledger;
}
