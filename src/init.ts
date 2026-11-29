import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { ledgerHome } from "./files.js";
import { defaultPolicy, POLICY_FILENAME } from "./policy.js";
import { AgentName } from "./schema.js";

// Recognises our hook entries, including ones installed before the rename from agent-ledger.
const MARKER = /leashd|agent-ledger/;

export function policyTemplate(): string {
  const p = defaultPolicy();
  p.budgets = { session_usd: 25, daily_usd: 150 };
  const header = `# leashd policy — checked before every Claude Code and Codex tool call.
# Docs: https://github.com/youssouf95/leashd#policy
#
# mode: enforce  -> deny rules block the tool call and tell the agent why
# mode: warn     -> nothing is blocked; matches are shown and written to the audit log
#
# budgets are API-list-price equivalents (what the work would cost on the API),
# computed locally from your agent logs. daily_usd counts Claude Code AND Codex.
#
# This is a guardrail for honest mistakes, not a sandbox: a determined agent can
# work around pattern rules. Keep real secrets out of reach and use OS sandboxing too.
`;
  return header + "\n" + YAML.stringify(p, { lineWidth: 0 });
}

/** Write the policy file into `dir` (as .leashd.yaml) or, with `global`, to ~/.leashd/policy.yaml. */
export function writePolicy(dir: string, force = false, global = false): { path: string; created: boolean } {
  const path = global ? join(ledgerHome(), "policy.yaml") : join(resolve(dir), POLICY_FILENAME);
  if (existsSync(path) && !force) return { path, created: false };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, policyTemplate());
  return { path, created: true };
}

export function hookCommand(agent: AgentName = "claude-code"): string {
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url)).replace(/\\/g, "/");
  const suffix = agent === "codex" ? " --agent codex" : "";
  // When run through `npx`, the package lives in a temporary cache that can be cleaned.
  if (/[\\/]_npx[\\/]/.test(cli)) return `npx -y leashd hook${suffix}`;
  return `node "${cli}" hook${suffix}`;
}

/** Where the hook goes for each agent. Both files use the same {"hooks":{"PreToolUse":[...]}} shape. */
export function hooksFile(agent: AgentName, global: boolean, cwd: string): string {
  if (agent === "codex") {
    if (global) return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "hooks.json");
    return join(resolve(cwd), ".codex", "hooks.json");
  }
  if (global) return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
  return join(resolve(cwd), ".claude", "settings.json");
}

export function settingsPath(global: boolean, cwd: string): string {
  return hooksFile("claude-code", global, cwd);
}

export function isInstalled(agent: AgentName): boolean {
  if (agent === "codex") return existsSync(process.env.CODEX_HOME || join(homedir(), ".codex"));
  return existsSync(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
}

function readSettings(path: string): any {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON; fix it before installing the hook.`);
  }
}

function withoutOurs(entries: any[]): any[] {
  return entries
    .map((e) => ({ ...e, hooks: (e.hooks ?? []).filter((h: any) => !MARKER.test(String(h.command ?? ""))) }))
    .filter((e) => e.hooks.length > 0);
}

export function installHook(path: string, command = hookCommand()): void {
  const s = readSettings(path);
  s.hooks ??= {};
  const pre = withoutOurs(s.hooks.PreToolUse ?? []);
  pre.push({ matcher: "*", hooks: [{ type: "command", command, timeout: 15 }] });
  s.hooks.PreToolUse = pre;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(s, null, 2) + "\n");
}

export function uninstallHook(path: string): boolean {
  if (!existsSync(path)) return false;
  const s = readSettings(path);
  const before = JSON.stringify(s.hooks?.PreToolUse ?? []);
  if (!s.hooks?.PreToolUse) return false;
  s.hooks.PreToolUse = withoutOurs(s.hooks.PreToolUse);
  if (s.hooks.PreToolUse.length === 0) delete s.hooks.PreToolUse;
  if (Object.keys(s.hooks).length === 0) delete s.hooks;
  writeFileSync(path, JSON.stringify(s, null, 2) + "\n");
  return before !== JSON.stringify(s.hooks?.PreToolUse ?? []);
}
