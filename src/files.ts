import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** Recursively list *.jsonl files under dir, optionally only those modified since `sinceMs`. */
export function listJsonl(dir: string, sinceMs = 0): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        if (sinceMs > 0) {
          try {
            if (statSync(p).mtimeMs < sinceMs) continue;
          } catch {
            continue;
          }
        }
        out.push(p);
      }
    }
  };
  walk(dir);
  return out;
}

/** Yield parsed JSON objects from a JSONL file, skipping malformed lines. */
export async function* readJsonl(file: string): AsyncGenerator<any> {
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line || line[0] !== "{") continue;
    try {
      yield JSON.parse(line);
    } catch {
      // Partially written last line or corrupt entry: ignore.
    }
  }
}

export function claudeProjectsDir(): string {
  const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(base, "projects");
}

export function codexSessionDirs(): string[] {
  const base = process.env.CODEX_HOME || join(homedir(), ".codex");
  return [join(base, "sessions"), join(base, "archived_sessions")];
}

export function ledgerHome(): string {
  return process.env.AGENT_LEDGER_HOME || join(homedir(), ".agent-ledger");
}

export function truncate(s: string, n = 200): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}
