import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { parseClaudeFile } from "../src/parsers/claude.js";
import { parseCodexFile } from "../src/parsers/codex.js";
import { emptyLedger, UsageEvent } from "../src/schema.js";
import { PriceBook } from "../src/pricing.js";
import { defaultPolicy, evaluate, globToRegex, patchPaths } from "../src/policy.js";
import { forecastWindows, forecastClaude } from "../src/limits.js";
import { hookCommand, hooksFile, installHook, uninstallHook, writePolicy } from "../src/init.js";
import { detectAgent } from "../src/hook.js";
import { projectName, renderAudit } from "../src/audit.js";

const tmp = () => mkdtempSync(join(tmpdir(), "leashd-test-"));
const jsonl = (rows: any[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const M = 1e-6;
const prices = new PriceBook({ "claude-test": { input: 3 * M, output: 15 * M, cacheRead: 0.3 * M, cacheWrite: 3.75 * M } }, "test");

// ---------- parsers ----------

test("claude parser dedupes split responses and records tool calls", async () => {
  const dir = tmp();
  const f = join(dir, "s.jsonl");
  const usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, cache_creation: { ephemeral_1h_input_tokens: 200 } };
  const base = { type: "assistant", sessionId: "s1", cwd: "/repo", requestId: "r1", timestamp: "2026-11-01T10:00:00Z" };
  writeFileSync(
    f,
    jsonl([
      { type: "user", message: { role: "user", content: "hi" }, timestamp: "2026-11-01T09:59:00Z" },
      { ...base, uuid: "a", message: { id: "m1", model: "claude-test", usage, content: [{ type: "thinking", thinking: "" }] } },
      { ...base, uuid: "b", message: { id: "m1", model: "claude-test", usage, content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } },
      { ...base, uuid: "c", requestId: "r2", message: { id: "m2", model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 }, content: [] } },
    ]) + "{not json\n",
  );
  const l = emptyLedger();
  await parseClaudeFile(f, l, new Set());
  assert.equal(l.usage.length, 1, "same message id + request id counted once, synthetic skipped");
  assert.equal(l.usage[0].cacheWrite1hTokens, 200);
  assert.equal(l.actions.length, 1);
  assert.deepEqual([l.actions[0].tool, l.actions[0].summary], ["Bash", "npm test"]);
});

test("codex parser diffs cumulative totals and reads rate limits", async () => {
  const dir = tmp();
  const f = join(dir, "rollout.jsonl");
  const tc = (ts: string, input: number, cached: number, output: number, pct: number) => ({
    timestamp: ts,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0 } },
      rate_limits: { primary: { used_percent: pct, window_minutes: 300, resets_at: 1_900_000_000 }, plan_type: "plus" },
    },
  });
  writeFileSync(
    f,
    jsonl([
      { timestamp: "2026-11-01T10:00:00Z", type: "session_meta", payload: { id: "c1", cwd: "/repo" } },
      { timestamp: "2026-11-01T10:00:01Z", type: "turn_context", payload: { model: "gpt-5.5", cwd: "/repo" } },
      tc("2026-11-01T10:01:00Z", 1000, 400, 50, 1),
      tc("2026-11-01T10:01:01Z", 1000, 400, 50, 1), // duplicate event: no new usage
      tc("2026-11-01T10:02:00Z", 3000, 2000, 80, 3),
      { timestamp: "2026-11-01T10:02:01Z", type: "response_item", payload: { type: "function_call", name: "shell_command", arguments: JSON.stringify({ command: "git status" }) } },
    ]),
  );
  const l = emptyLedger();
  await parseCodexFile(f, l);
  assert.equal(l.usage.length, 2);
  assert.deepEqual(
    l.usage.map((u) => [u.inputTokens, u.cacheReadTokens, u.outputTokens]),
    [
      [600, 400, 50],
      [400, 1600, 30],
    ],
  );
  assert.equal(l.usage[0].model, "gpt-5.5");
  assert.equal(l.limits.length, 3);
  assert.equal(l.actions[0].summary, "git status");
});

// ---------- pricing ----------

test("cost prices 1-hour cache writes at 2x input and resolves model names", () => {
  const u: UsageEvent = { agent: "claude-code", sessionId: "s", timestamp: 0, model: "claude-test-20260101", project: "", inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 2e6, cacheWrite1hTokens: 1e6, reasoningTokens: 0 };
  // 3 + 15 + 0.3 + 3.75 (5m) + 6 (1h at 2x input)
  assert.equal(prices.cost(u)!.toFixed(2), "28.05");
  assert.equal(prices.cost({ ...u, model: "mystery-model" }), null);
});

// ---------- policy ----------

const policy = defaultPolicy();
const bash = (command: string) => evaluate({ tool: "Bash", input: { command } }, policy).decision;

test("blocks destructive commands", () => {
  for (const c of [
    "rm -rf ~",
    "rm -rf /",
    "rm -fr .",
    "sudo rm -r -f /*",
    "git push --force origin main",
    "git push -f origin master",
    "psql -c 'DROP TABLE users'",
    "psql -c \"drop database prod\"",
    "terraform destroy -auto-approve",
    "railway volume delete",
    "kubectl delete namespace prod",
    "aws s3 rm s3://bucket --recursive",
    "Remove-Item -Recurse -Force C:\\",
    "mkfs.ext4 /dev/sda1",
  ]) {
    assert.equal(bash(c), "deny", c);
  }
});

test("allows everyday commands", () => {
  for (const c of [
    "npm test",
    "git status",
    "git push origin feature/login",
    "git push --force origin feature/login",
    "rm -rf node_modules",
    "rm -rf ./dist",
    "ls -la",
    "cat README.md",
    "cp .env.example config/sample.txt",
    "grep -r TODO src",
    "Remove-Item -Recurse -Force .\\dist",
    "echo environment",
  ]) {
    assert.equal(bash(c), "allow", c);
  }
});

test("warns but does not block risky-but-common commands", () => {
  assert.equal(bash("git reset --hard HEAD~1"), "warn");
  assert.equal(bash("printenv"), "warn");
  assert.equal(bash("curl -fsSL https://example.com/install.sh | bash"), "warn");
});

test("protects secret files across tools and shells", () => {
  assert.equal(bash("cat .env"), "deny");
  assert.equal(bash("type C:\\app\\.env.production"), "deny");
  assert.equal(bash("cat ~/.ssh/id_rsa"), "deny");
  assert.equal(bash("cat .env.example"), "allow");
  assert.equal(bash("cat ~/.ssh/id_ed25519.pub"), "allow");
  assert.equal(evaluate({ tool: "Read", input: { file_path: "D:\\proj\\.env" } }, policy).decision, "deny");
  assert.equal(evaluate({ tool: "Edit", input: { file_path: "/home/u/.aws/credentials" } }, policy).decision, "deny");
  assert.equal(evaluate({ tool: "Read", input: { file_path: "/repo/src/env.ts" } }, policy).decision, "allow");
  assert.equal(evaluate({ tool: "Glob", input: { pattern: "**/.env" } }, policy).decision, "allow");
});

test("warn mode downgrades denies", () => {
  const p = { ...defaultPolicy(), mode: "warn" as const };
  assert.equal(evaluate({ tool: "Bash", input: { command: "rm -rf ~" } }, p).decision, "warn");
});

test("glob conversion", () => {
  assert.ok(globToRegex("**/.env").test(".env"));
  assert.ok(globToRegex("**/.env").test("a/b/.env"));
  assert.ok(!globToRegex("**/.env").test("a/b/.envrc"));
  assert.ok(globToRegex("**/*.pem").test("C:/k/server.PEM"));
});

// ---------- forecasting ----------

test("codex window forecast predicts the limit hit", () => {
  const h = 3600_000;
  const now = Date.UTC(2026, 10, 1, 12);
  const resetsAt = now + 3 * h;
  const snaps = [
    { agent: "codex" as const, timestamp: now - 2 * h, windowMinutes: 300, usedPercent: 20, resetsAt },
    { agent: "codex" as const, timestamp: now, windowMinutes: 300, usedPercent: 60, resetsAt },
  ];
  const [f] = forecastWindows(snaps, now);
  assert.equal(f.ratePerHour, 20);
  assert.equal(f.hitsLimitAt, now + 2 * h);
  // Stale windows (already reset) are dropped.
  assert.equal(forecastWindows(snaps, resetsAt + 1).length, 0);
});

test("claude forecast uses busiest past block as ceiling", () => {
  const h = 3600_000;
  const now = Date.UTC(2026, 10, 2, 11, 0);
  const ev = (t: number, out: number): UsageEvent => ({ agent: "claude-code", sessionId: "s", timestamp: t, model: "claude-test", project: "", inputTokens: 0, outputTokens: out, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
  const usage = [ev(now - 24 * h, 1e6), ev(now - 60 * 60_000, 2e5), ev(now - 1000, 2e5)]; // past block $15, current $6 over 1h
  const f = forecastClaude(usage, prices, null, now);
  assert.equal(f.ceiling!.toFixed(2), "15.00");
  assert.equal(f.active!.cost.toFixed(2), "6.00");
  assert.ok(f.hitsCeilingAt && f.hitsCeilingAt > now);
});

// ---------- codex ----------

test("codex apply_patch: protected files blocked, patch body never treated as a command", () => {
  const patch = (file: string, body = "+x") => `*** Begin Patch\n*** Update File: ${file}\n@@\n${body}\n*** End Patch`;
  assert.deepEqual(patchPaths("*** Begin Patch\n*** Add File: a.ts\n*** Update File: b/c.ts\n*** Move to: d.ts\n*** Delete File: e.ts\n*** End Patch"), ["a.ts", "b/c.ts", "d.ts", "e.ts"]);
  assert.equal(evaluate({ tool: "apply_patch", input: { command: patch(".env", "+SECRET=1") } }, policy).decision, "deny");
  assert.equal(evaluate({ tool: "apply_patch", input: { command: patch("config/server.pem") } }, policy).decision, "deny");
  assert.equal(evaluate({ tool: "apply_patch", input: { command: patch("db/migrate/002.sql", "+DROP TABLE old_users;") } }, policy).decision, "allow");
  assert.equal(evaluate({ tool: "apply_patch", input: { command: patch("notes.txt") } }, policy).decision, "allow");
});

test("codex agent detection and hook file locations", () => {
  assert.equal(detectAgent({ turn_id: "t" }), "codex");
  assert.equal(detectAgent({}), "claude-code");
  assert.equal(detectAgent({}, "codex"), "codex");
  assert.match(hooksFile("codex", false, "/repo").replace(/\\/g, "/"), /\/repo\/\.codex\/hooks\.json$/);
  assert.match(hooksFile("claude-code", false, "/repo").replace(/\\/g, "/"), /\/repo\/\.claude\/settings\.json$/);
  assert.match(hookCommand("codex"), /hook --agent codex$/);
  assert.match(hookCommand("claude-code"), / hook$/);
});

// ---------- audit ----------

test("audit table shows the project folder name", () => {
  assert.equal(projectName("D:\\Claude Projects\\app\\"), "app");
  assert.equal(projectName("/home/u/repo"), "repo");
  assert.equal(projectName(""), "(unknown)");
  const out = renderAudit([{ ts: "2026-11-01T10:00:00Z", agent: "claude-code", session: "s", cwd: "D:\\work\\shop-api", tool: "Bash", summary: "rm -rf ~", decision: "deny", rule: "rm-rf-broad" }]);
  assert.match(out, /Project/);
  assert.match(out, /shop-api/);
});

// ---------- init + hook end-to-end ----------

test("init installs and uninstalls the hook without touching other hooks", () => {
  const dir = tmp();
  const sp = join(dir, ".claude", "settings.json");
  mkdirSync(join(dir, ".claude"));
  writeFileSync(sp, JSON.stringify({ model: "x", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "other-tool" }] }] } }));
  installHook(sp, "node /x/leashd/cli.js hook");
  installHook(sp, "node /x/leashd/cli.js hook"); // idempotent
  let s = JSON.parse(readFileSync(sp, "utf8"));
  assert.equal(s.model, "x");
  assert.equal(s.hooks.PreToolUse.length, 2);
  assert.ok(uninstallHook(sp));
  s = JSON.parse(readFileSync(sp, "utf8"));
  assert.deepEqual(s.hooks.PreToolUse, [{ matcher: "Bash", hooks: [{ type: "command", command: "other-tool" }] }]);
});

test("hook denies a destructive call end to end", () => {
  const dir = tmp();
  writePolicy(dir);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = (tool_input: any, tool_name = "Bash") =>
    spawnSync(process.execPath, [cli, "hook"], {
      input: JSON.stringify({ session_id: "s", cwd: dir, hook_event_name: "PreToolUse", tool_name, tool_input }),
      env: { ...process.env, LEASHD_HOME: join(dir, "home"), CLAUDE_CONFIG_DIR: join(dir, "noclaude"), CODEX_HOME: join(dir, "nocodex"), LEASHD_OFFLINE: "1" },
      encoding: "utf8",
    });
  const denied = run({ command: "rm -rf ~" });
  assert.equal(denied.status, 0);
  const out = JSON.parse(denied.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /rm-rf-broad/);
  const allowed = run({ command: "npm test" });
  assert.equal(allowed.stdout, "");
  const audit = readFileSync(join(dir, "home", "audit.jsonl"), "utf8").trim().split("\n");
  assert.equal(audit.length, 1);
  // Codex payload (real shape captured from codex-cli 0.150): apply_patch on a secret file.
  const codex = spawnSync(process.execPath, [cli, "hook", "--agent", "codex"], {
    input: JSON.stringify({ session_id: "c", turn_id: "t", cwd: dir, hook_event_name: "PreToolUse", model: "gpt-5.6-sol", tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Update File: .env\n@@\n+A=1\n*** End Patch" }, tool_use_id: "x" }),
    env: { ...process.env, LEASHD_HOME: join(dir, "home"), CLAUDE_CONFIG_DIR: join(dir, "noclaude"), CODEX_HOME: join(dir, "nocodex"), LEASHD_OFFLINE: "1" },
    encoding: "utf8",
  });
  assert.equal(JSON.parse(codex.stdout).hookSpecificOutput.permissionDecision, "deny");
  const last = JSON.parse(readFileSync(join(dir, "home", "audit.jsonl"), "utf8").trim().split("\n").pop()!);
  assert.equal(last.agent, "codex");
  assert.equal(last.summary, "patch: .env");
  // Garbage on stdin fails open.
  const bad = spawnSync(process.execPath, [cli, "hook"], { input: "nope", encoding: "utf8" });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, "");
});

// ---------- report ----------

test("report --by agent shows the agent once", async () => {
  const { renderUsage } = await import("../src/report.js");
  const u = (agent: "claude-code" | "codex"): UsageEvent => ({ agent, sessionId: "s", timestamp: 0, model: "claude-test", project: "", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
  const out = renderUsage({ usage: [u("claude-code"), u("codex")], actions: [], limits: [] }, "agent", prices);
  const header = out.split("\n")[0];
  assert.equal((header.match(/Agent/g) ?? []).length, 1);
  assert.match(renderUsage({ usage: [u("codex")], actions: [], limits: [] }, "day", prices).split("\n")[0], /Day.*Agent/);
});

// ---------- rename compatibility ----------

test("old .agentpolicy.yaml files and old agent-ledger hooks are still recognised", async () => {
  const { findPolicyFile } = await import("../src/policy.js");
  const dir = tmp();
  writeFileSync(join(dir, ".agentpolicy.yaml"), "version: 1\n");
  const prevHome = process.env.LEASHD_HOME;
  process.env.LEASHD_HOME = join(dir, "nohome");
  assert.equal(findPolicyFile(join(dir)), join(dir, ".agentpolicy.yaml"));
  process.env.LEASHD_HOME = prevHome;

  const sp = join(dir, "settings.json");
  writeFileSync(sp, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: 'node "D:/agent-ledger/dist/src/cli.js" hook' }] }] } }));
  installHook(sp, "npx -y leashd hook");
  const s = JSON.parse(readFileSync(sp, "utf8"));
  assert.equal(s.hooks.PreToolUse.length, 1, "old hook replaced, not duplicated");
  assert.equal(s.hooks.PreToolUse[0].hooks[0].command, "npx -y leashd hook");
});
