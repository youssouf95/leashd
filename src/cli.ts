#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { auditFile, readAudit, renderAudit } from "./audit.js";
import { bold, dim, green, red, yellow } from "./format.js";
import { runHook } from "./hook.js";
import { hookCommand, hooksFile, installHook, isInstalled, uninstallHook, writePolicy } from "./init.js";
import { renderLimits } from "./limits.js";
import { loadLedger } from "./load.js";
import { defaultPolicy, evaluate, findPolicyFile, loadPolicy } from "./policy.js";
import { loadPrices } from "./pricing.js";
import { aggregate, GroupBy, renderActions, renderUsage, toCsv } from "./report.js";
import { AgentName } from "./schema.js";

const VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const HELP = `${bold("agent-ledger")} ${VERSION} — one ledger for what your AI coding agents spend and do.

${bold("Usage")}
  agent-ledger [report] [--by day|model|project|session|agent] [--since 7d] [--agent claude-code|codex]
  agent-ledger limits [--claude-ceiling <usd>]   Where you stand on 5-hour / weekly limits, and when you'll hit them
  agent-ledger actions [--since 1d]              What tools your agents ran
  agent-ledger export [--format csv|json] [--by day]
  agent-ledger init [--global] [--agent claude-code,codex] [--no-hook]
                                                 Write .agentpolicy.yaml and install the guard hook
                                                 (default: every agent installed on this machine)
  agent-ledger uninstall [--global] [--agent …]  Remove the guard hook
  agent-ledger check "<command>" | --file <path>  Test a command or path against your policy
  agent-ledger audit [--since 7d]                Show blocked and warned tool calls
  agent-ledger hook [--agent codex]              (internal) PreToolUse hook for Claude Code and Codex

${bold("Options")}
  --since <n>[h|d|w] | YYYY-MM-DD   Only include activity after this point (default: 30d for report)
  --offline                         Don't fetch the price table; use cached or bundled prices
  --json                            Machine-readable output

Everything runs locally. Nothing leaves your machine.`;

type Flags = Record<string, string | boolean>;

const AGENT_LABEL: Record<AgentName, string> = { "claude-code": "Claude Code", codex: "Codex" };

function parseArgs(argv: string[]): { cmd: string; pos: string[]; flags: Flags } {
  const flags: Flags = {};
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith("--") && !["global", "offline", "json", "no-hook", "force", "help", "version"].includes(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else if (a === "-h") flags.help = true;
    else if (a === "-v") flags.version = true;
    else pos.push(a);
  }
  const cmd = pos.shift() ?? "report";
  return { cmd, pos, flags };
}

export function parseSince(v: string | boolean | undefined, fallbackMs: number | null): number {
  if (typeof v !== "string") return fallbackMs == null ? 0 : Date.now() - fallbackMs;
  const m = /^(\d+)([hdw])$/.exec(v);
  if (m) {
    const n = Number(m[1]);
    const unit = { h: 3600_000, d: 86400_000, w: 7 * 86400_000 }[m[2] as "h" | "d" | "w"];
    return Date.now() - n * unit;
  }
  const t = Date.parse(v.length === 10 ? v + "T00:00:00" : v);
  if (Number.isNaN(t)) throw new Error(`Can't read --since ${v}. Use e.g. 12h, 7d, 2w or 2026-11-01.`);
  return t;
}

function agentsFlag(f: Flags): AgentName[] | undefined {
  if (typeof f.agent !== "string") return undefined;
  const a = f.agent.split(",").map((s) => s.trim()) as AgentName[];
  for (const x of a) if (x !== "claude-code" && x !== "codex") throw new Error(`Unknown agent "${x}". Use claude-code or codex.`);
  return a;
}

function groupFlag(f: Flags, d: GroupBy): GroupBy {
  const v = typeof f.by === "string" ? f.by : d;
  if (!["day", "model", "project", "session", "agent"].includes(v)) throw new Error(`--by must be day, model, project, session or agent.`);
  return v as GroupBy;
}

async function main() {
  const { cmd, pos, flags } = parseArgs(process.argv.slice(2));
  if (flags.version) return console.log(VERSION);
  if (flags.help || cmd === "help") return console.log(HELP);
  if (flags.offline) process.env.AGENT_LEDGER_OFFLINE = "1";

  switch (cmd) {
    case "hook":
      return runHook(typeof flags.agent === "string" ? flags.agent : undefined);

    case "report": {
      const by = groupFlag(flags, "day");
      const [ledger, prices] = await Promise.all([loadLedger({ sinceMs: parseSince(flags.since, 30 * 86400_000), agents: agentsFlag(flags) }), loadPrices()]);
      if (flags.json) return console.log(JSON.stringify(aggregate(ledger.usage, by, prices).map((r) => ({ ...r, agents: [...r.agents] })), null, 2));
      return console.log(renderUsage(ledger, by, prices));
    }

    case "limits": {
      const ceiling = typeof flags["claude-ceiling"] === "string" ? Number(flags["claude-ceiling"]) : Number(process.env.AGENT_LEDGER_CLAUDE_CEILING) || null;
      // Needs enough history to find your busiest past block.
      const [ledger, prices] = await Promise.all([loadLedger({ sinceMs: Date.now() - 30 * 86400_000 }), loadPrices()]);
      return console.log(renderLimits(ledger, prices, ceiling));
    }

    case "actions": {
      const ledger = await loadLedger({ sinceMs: parseSince(flags.since, 7 * 86400_000), agents: agentsFlag(flags) });
      if (flags.json) return console.log(JSON.stringify(ledger.actions, null, 2));
      return console.log(renderActions(ledger));
    }

    case "export": {
      const by = groupFlag(flags, "day");
      const [ledger, prices] = await Promise.all([loadLedger({ sinceMs: parseSince(flags.since, null), agents: agentsFlag(flags) }), loadPrices()]);
      if (flags.format === "json") return console.log(JSON.stringify(ledger.usage.map((u) => ({ ...u, costUsd: prices.cost(u) })), null, 2));
      return console.log(toCsv(aggregate(ledger.usage, by, prices), by));
    }

    case "init": {
      // Running init in the home folder writes ~/.claude/settings.json, which applies to every
      // project, so treat it as --global and say so.
      const atHome = resolve(process.cwd()).toLowerCase() === resolve(homedir()).toLowerCase();
      const global = !!flags.global || atHome;
      if (atHome && !flags.global) console.log(dim("• You're in your home folder, so this installs a user-wide guard (same as --global)."));
      const { path, created } = writePolicy(process.cwd(), !!flags.force, global);
      console.log(created ? `${green("✓")} Wrote policy ${path}` : `${dim("•")} Policy already exists: ${path} (use --force to overwrite)`);
      if (!flags["no-hook"]) {
        // Default: every agent that is installed on this machine.
        const agents = agentsFlag(flags) ?? (["claude-code", "codex"] as AgentName[]).filter(isInstalled);
        if (agents.length === 0) agents.push("claude-code");
        for (const agent of agents) {
          const file = hooksFile(agent, global, process.cwd());
          installHook(file, hookCommand(agent));
          console.log(`${green("✓")} Installed ${AGENT_LABEL[agent]} guard hook in ${file}${global ? " (all projects)" : ""}`);
        }
        if (global) console.log(dim(`  Projects with their own .agentpolicy.yaml use that one; all others use ${path}.`));
        if (agents.includes("claude-code")) console.log(dim(`  Claude Code: restart it (or run /hooks) for the hook to take effect.`));
        if (agents.includes("codex")) console.log(dim(`  Codex: on next start it asks you to review and trust the new hook; accept it (or run /hooks).`));
        console.log(dim(`  Test your policy with: agent-ledger check "rm -rf ~"`));
      }
      return;
    }

    case "uninstall": {
      const agents = agentsFlag(flags) ?? (["claude-code", "codex"] as AgentName[]);
      for (const agent of agents) {
        const file = hooksFile(agent, !!flags.global, process.cwd());
        if (uninstallHook(file)) console.log(`${green("✓")} Removed ${AGENT_LABEL[agent]} guard hook from ${file}`);
        else console.log(`${dim("•")} No agent-ledger hook for ${AGENT_LABEL[agent]} in ${file}`);
      }
      return;
    }

    case "check": {
      const file = findPolicyFile(process.cwd());
      const policy = file ? loadPolicy(file) : defaultPolicy();
      const call = typeof flags.file === "string" ? { tool: "Read", input: { file_path: flags.file } } : { tool: "Bash", input: { command: pos.join(" ") } };
      if (!call.input.command && !("file_path" in call.input)) throw new Error(`Give a command in quotes, or --file <path>.`);
      const d = evaluate(call, policy);
      const label = d.decision === "deny" ? red("DENY") : d.decision === "warn" ? yellow("WARN") : green("ALLOW");
      console.log(`${label}${d.rule ? ` ${dim(`[${d.rule}]`)}` : ""}${d.reason ? ` ${d.reason}` : ""}`);
      console.log(dim(`policy: ${file ?? "built-in defaults (no .agentpolicy.yaml found)"}`));
      process.exitCode = d.decision === "deny" ? 2 : 0;
      return;
    }

    case "audit": {
      const since = parseSince(flags.since, 7 * 86400_000);
      const entries = readAudit().filter((e) => Date.parse(e.ts) >= since);
      if (flags.json) return console.log(JSON.stringify(entries, null, 2));
      if (entries.length === 0) return console.log(`No blocked or warned tool calls. ${dim(`(${auditFile()})`)}`);
      return console.log(renderAudit(entries));
    }

    default:
      console.error(`Unknown command "${cmd}".\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`${red("error")} ${e?.message ?? e}`);
  if (process.env.DEBUG) console.error(e);
  // Never block an agent because the hook crashed.
  process.exitCode = process.argv[2] === "hook" ? 0 : 1;
});
