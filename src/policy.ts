import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import YAML from "yaml";
import { ledgerHome } from "./files.js";

export const POLICY_FILENAME = ".leashd.yaml";
/** Name used before the rename to leashd; still read so existing setups keep working. */
const LEGACY_POLICY_FILENAME = ".agentpolicy.yaml";
const POLICY_NAMES = [POLICY_FILENAME, LEGACY_POLICY_FILENAME];

export type Action = "deny" | "warn";

export interface CommandRule {
  id: string;
  pattern: string;
  reason: string;
  action?: Action;
}

export interface Policy {
  version: number;
  /** enforce: deny rules block. warn: everything is downgraded to a warning. */
  mode: "enforce" | "warn";
  budgets?: { session_usd?: number; daily_usd?: number };
  deny_commands?: CommandRule[];
  protect_paths?: string[];
  allow_paths?: string[];
  audit?: boolean;
}

export const DEFAULT_RULES: CommandRule[] = [
  { id: "rm-rf-broad", pattern: String.raw`\brm\s+(?=(?:-{1,2}\w+\s+)*(?:-\w*[rR]|--recursive))(?:-{1,2}\w+\s+)+(?:--\s+)?(?:/|~/?|\$HOME/?|\*|/\*|\.\.?/?)(?:\s|$)`, reason: "Recursive delete of a root, home or whole working directory." },
  { id: "powershell-rm-broad", pattern: String.raw`\bRemove-Item\b(?=.*-Recurse)(?=.*(?:[A-Za-z]:\\?(?:\s|$|['"])|\$env:USERPROFILE|\$HOME|~))`, reason: "Recursive delete of a drive root or home directory." },
  { id: "git-force-push-main", pattern: String.raw`\bgit\s+push\b(?=.*(?:\s--force\b|\s-f\b|\s--force-with-lease\b|\s\+(?:main|master)\b))(?=.*\b(?:main|master)\b)`, reason: "Force-push to main/master rewrites shared history." },
  { id: "git-reset-hard", pattern: String.raw`\bgit\s+(?:reset\s+--hard|clean\s+-\w*f\w*d|checkout\s+--\s+\.)`, reason: "Discards uncommitted work that cannot be recovered.", action: "warn" },
  { id: "sql-drop", pattern: String.raw`(?i)\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b`, reason: "Destroys database objects or data." },
  { id: "infra-destroy", pattern: String.raw`\b(?:terraform|tofu|pulumi)\s+destroy\b|\bkubectl\s+delete\s+(?:ns|namespace|--all)\b|\baws\s+s3\s+rb\b|\baws\s+s3\s+rm\b.*--recursive|\b(?:railway|flyctl|fly|heroku|supabase|neonctl)\b.*\b(?:delete|destroy)\b`, reason: "Destroys cloud infrastructure or data." },
  { id: "disk-wipe", pattern: String.raw`\bmkfs(?:\.\w+)?\b|\bdd\b.*\bof=/dev/|\bformat\s+[A-Za-z]:|\bdiskpart\b`, reason: "Formats or overwrites a disk." },
  { id: "dump-env", pattern: String.raw`^\s*(?:printenv|env|set|Get-ChildItem\s+env:|gci\s+env:|dir\s+env:)\s*(?:$|\||>)`, reason: "Prints every environment variable, which often includes secrets.", action: "warn" },
  { id: "pipe-to-shell", pattern: String.raw`\b(?:curl|wget|iwr|Invoke-WebRequest)\b[^|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|iex|Invoke-Expression|python\d?)\b`, reason: "Downloads and executes remote code.", action: "warn" },
];

export const DEFAULT_PROTECT = [
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/id_rsa*",
  "**/id_ed25519*",
  "**/.ssh/*",
  "**/.aws/credentials",
  "**/.netrc",
  "**/.npmrc",
  "**/.pypirc",
  "**/.docker/config.json",
  "**/secrets.json",
  "**/secrets.yaml",
  "**/secrets.yml",
  "**/secrets.toml",
  "**/*.tfstate",
  "**/.claude/settings.local.json",
];

export const DEFAULT_ALLOW = ["**/.env.example", "**/.env.sample", "**/.env.template", "**/*.pub"];

export function defaultPolicy(): Policy {
  return { version: 1, mode: "enforce", budgets: {}, deny_commands: DEFAULT_RULES, protect_paths: DEFAULT_PROTECT, allow_paths: DEFAULT_ALLOW, audit: true };
}

/** Find the nearest .leashd.yaml walking up from `cwd`, else the global one. */
export function findPolicyFile(cwd: string): string | null {
  let dir = resolve(cwd);
  for (;;) {
    for (const name of POLICY_NAMES) {
      const p = join(dir, name);
      if (existsSync(p)) return p;
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  // Fall back to a user-wide policy, so it applies to projects on any drive.
  for (const p of [join(ledgerHome(), "policy.yaml"), ...POLICY_NAMES.map((n) => join(homedir(), n))]) {
    if (existsSync(p)) return p;
  }
  return null;
}

export function loadPolicy(file: string): Policy {
  const raw = YAML.parse(readFileSync(file, "utf8")) ?? {};
  const p: Policy = {
    version: raw.version ?? 1,
    mode: raw.mode === "warn" ? "warn" : "enforce",
    budgets: raw.budgets ?? {},
    deny_commands: Array.isArray(raw.deny_commands) ? raw.deny_commands : [],
    protect_paths: Array.isArray(raw.protect_paths) ? raw.protect_paths : [],
    allow_paths: Array.isArray(raw.allow_paths) ? raw.allow_paths : [],
    audit: raw.audit !== false,
  };
  for (const r of p.deny_commands!) {
    if (!r.id || !r.pattern) throw new Error(`${file}: every deny_commands entry needs an id and a pattern`);
    compileRule(r); // fail fast on a bad regex
  }
  return p;
}

const ruleCache = new Map<string, RegExp>();
export function compileRule(r: CommandRule): RegExp {
  let re = ruleCache.get(r.pattern);
  if (!re) {
    // Support a leading (?i) flag, which JavaScript regexes don't understand inline.
    const ci = r.pattern.startsWith("(?i)");
    re = new RegExp(ci ? r.pattern.slice(4) : r.pattern, ci ? "i" : "");
    ruleCache.set(r.pattern, re);
  }
  return re;
}

// ---------- path globs ----------

export function globToRegex(glob: string): RegExp {
  let s = "";
  const g = glob.replace(/\\/g, "/");
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          s += "(?:.*/)?";
          i += 2;
        } else {
          s += ".*";
          i += 1;
        }
      } else s += "[^/]*";
    } else if (c === "?") s += "[^/]";
    else s += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${s}$`, "i");
}

export function normalizePath(p: string): string {
  let n = p.trim().replace(/^['"]|['"]$/g, "").replace(/\\/g, "/");
  n = n.replace(/^\.\//, "");
  return n;
}

export function pathMatches(path: string, globs: string[]): string | null {
  const n = normalizePath(path);
  if (!n) return null;
  for (const g of globs) if (globToRegex(g).test(n)) return g;
  return null;
}

// ---------- evaluation ----------

export interface ToolCall {
  tool: string;
  input: Record<string, any>;
  cwd?: string;
}

export interface Decision {
  decision: "allow" | "deny" | "warn";
  rule?: string;
  reason?: string;
}

const SHELL_TOOLS = new Set(["bash", "powershell", "shell", "shell_command", "local_shell", "exec_command"]);
const FILE_TOOLS = new Set(["read", "edit", "write", "multiedit", "notebookedit", "notebookread", "grep"]);

/** Split a shell command into candidate path tokens. */
export function commandTokens(cmd: string): string[] {
  return cmd.split(/[\s"'`<>|;&()=,]+/).filter((t) => t && !t.startsWith("-"));
}

function protectedHit(path: string, policy: Policy): string | null {
  if (pathMatches(path, policy.allow_paths ?? [])) return null;
  return pathMatches(path, policy.protect_paths ?? []);
}

/** File paths touched by a Codex apply_patch body ("*** Update File: path", "*** Move to: path", ...). */
export function patchPaths(patch: string): string[] {
  const out: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
    out.push((m[1] ?? m[2]).trim());
  }
  return out;
}

const isPatch = (s: string) => /^\s*\*\*\* Begin Patch/.test(s);

export function evaluate(call: ToolCall, policy: Policy): Decision {
  const tool = call.tool.toLowerCase();
  const downgrade = (d: Decision): Decision => (policy.mode === "warn" && d.decision === "deny" ? { ...d, decision: "warn" } : d);
  const raw = call.input?.command ?? call.input?.patch ?? call.input?.input;

  // Codex file edits: apply_patch carries the whole patch as text. Check the files it
  // touches, never the patch body against command rules (a migration may contain DROP TABLE).
  if (tool === "apply_patch" || (typeof raw === "string" && isPatch(raw))) {
    for (const p of patchPaths(String(raw ?? ""))) {
      const g = protectedHit(p, policy);
      if (g) return downgrade({ decision: "deny", rule: "protect-path", reason: `Patch edits a protected file (${p} matches ${g}).` });
    }
    return { decision: "allow" };
  }

  if (SHELL_TOOLS.has(tool)) {
    const cmd = Array.isArray(raw) ? raw.join(" ") : String(raw ?? "");
    for (const r of policy.deny_commands ?? []) {
      if (compileRule(r).test(cmd)) return downgrade({ decision: r.action ?? "deny", rule: r.id, reason: r.reason });
    }
    for (const tok of commandTokens(cmd)) {
      const g = protectedHit(tok, policy);
      if (g) return downgrade({ decision: "deny", rule: "protect-path", reason: `Command touches a protected file (${tok} matches ${g}).` });
    }
    return { decision: "allow" };
  }

  if (FILE_TOOLS.has(tool)) {
    const p = call.input?.file_path ?? call.input?.notebook_path ?? call.input?.path;
    if (typeof p === "string") {
      const g = protectedHit(p, policy);
      if (g) return downgrade({ decision: "deny", rule: "protect-path", reason: `${call.tool} on a protected file (${p} matches ${g}).` });
    }
  }
  return { decision: "allow" };
}
