import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ledgerHome } from "./files.js";
import { localTime, red, table, yellow } from "./format.js";

export interface AuditEntry {
  ts: string;
  agent: string;
  session: string;
  cwd: string;
  tool: string;
  summary: string;
  decision: "allow" | "deny" | "warn";
  rule?: string;
  reason?: string;
}

export function auditFile(): string {
  return join(ledgerHome(), "audit.jsonl");
}

export function appendAudit(e: AuditEntry): void {
  try {
    mkdirSync(ledgerHome(), { recursive: true });
    appendFileSync(auditFile(), JSON.stringify(e) + "\n");
  } catch {
    // Auditing must never break the agent.
  }
}

/** Last folder name of the project, e.g. "D:\Claude Projects\app" -> "app". */
export function projectName(cwd: string): string {
  const parts = cwd.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : cwd || "(unknown)";
}

export function renderAudit(entries: AuditEntry[]): string {
  const rows = entries.slice(-50).map((e) => [
    localTime(Date.parse(e.ts)),
    e.decision === "deny" ? red("deny") : yellow("warn"),
    e.rule ?? "",
    e.agent,
    projectName(e.cwd).slice(0, 24),
    e.tool,
    e.summary.slice(0, 60),
  ]);
  return table(["When", "Decision", "Rule", "Agent", "Project", "Tool", "What"], rows);
}

export function readAudit(): AuditEntry[] {
  const f = auditFile();
  if (!existsSync(f)) return [];
  const out: AuditEntry[] = [];
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip */
    }
  }
  return out;
}
