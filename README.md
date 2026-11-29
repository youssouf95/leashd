# agent-ledger

**One ledger for what your AI coding agents spend and do.**

Claude Code and Codex each keep their own logs, meters and limits. agent-ledger reads all of them locally and gives you one view: tokens, API-equivalent cost, when you'll hit your 5-hour limit, and which tools your agents actually ran. A one-file policy also **blocks destructive commands, secret-file reads and budget overruns before they happen**, in both Claude Code and Codex.

```bash
npx agent-ledger            # daily usage + cost across Claude Code and Codex
npx agent-ledger limits     # where you stand on the 5-hour / weekly windows, and when you'll hit them
npx agent-ledger init       # add .agentpolicy.yaml + a guard hook for Claude Code and Codex
```

Everything runs on your machine. No account, no proxy, no API keys, nothing uploaded.

---

## What you get

### `report`: usage and cost across agents

```
$ agent-ledger report --by model --since 30d
Model             Agent         Input  Output  Cache read  Cache write    Total  API-equiv cost
claude-sonnet-5   claude-code    3.6k  967.6k     783.97M        7.44M  792.38M         $196.25
claude-opus-5-5   claude-code    2.2k   1.06M     318.35M        7.62M  327.03M         $144.45
gpt-5.5           codex         5.81M  528.6k     149.69M            0  156.02M         $119.74
...
```

Group with `--by day|model|project|session|agent`. Filter with `--since 12h|7d|2w|2026-11-01` and `--agent claude-code,codex`. Add `--json` to get raw data.

Cost is the **API list-price equivalent** (prices from the public [LiteLLM table](https://github.com/BerriAI/litellm), cached for 7 days, with a bundled fallback). On a flat subscription it shows what the same work would cost on the API. That's the number to compare plans and agents on.

### `limits`: forecast before you get cut off

```
Claude Code
  Current block  2026-11-29 22:00 → 2026-11-30 03:00  (resets in 4h 45m)
  Used so far    $6.92 API-equivalent, 68 requests, burn $27.46/h
  vs ceiling     █████░░░░░░░░░░░░░░░ 25% of $27.42 (busiest past block)
  Forecast       at this pace you reach the ceiling at 22:59 (in 45m)

Codex
  5-hour  ████████████░░░░░░░░ 61%  resets in 2h 10m  plan: plus
          Forecast at 18.0%/h you hit the limit at 01:20 (in 2h 10m)
  weekly  ███░░░░░░░░░░░░░░░░░ 14%  resets in 4d 2h
```

- **Codex** logs report the vendor's own `used_percent`, so the forecast is a straight burn-rate projection.
- **Claude Code** logs don't include a limit percentage. agent-ledger rebuilds your 5-hour blocks and compares the current one with your busiest past block, or with your own ceiling (`--claude-ceiling 40`, or the env var `AGENT_LEDGER_CLAUDE_CEILING`).

### `actions`: what your agents actually ran

Counts every tool call (Bash, Edit, MCP tools, Codex shell calls…) across agents. `--json` gives the full list with commands and file paths.

### `init`: guardrails for Claude Code and Codex

`agent-ledger init` writes `.agentpolicy.yaml` and installs a `PreToolUse` hook for every agent installed on your machine:

| Agent | Project install | `--global` install |
|---|---|---|
| Claude Code | `.claude/settings.json` | `~/.claude/settings.json` |
| Codex CLI | `.codex/hooks.json` | `~/.codex/hooks.json` |

Pick agents with `--agent claude-code,codex`. Running `init` in your home folder counts as `--global`. Codex asks you to review and trust a new hook the first time it sees it; accept it, or run `/hooks` in Codex.

Before each tool call the hook checks the call against your policy. That covers shell commands and file reads and edits, including Codex `apply_patch` edits, where it checks the files being changed. If a call matches, it is blocked and the agent is told why:

```
[agent-ledger:rm-rf-broad] Recursive delete of a root, home or whole working directory.
```

Default rules:

| Blocked | Example |
|---|---|
| Broad recursive deletes | `rm -rf ~`, `rm -rf /`, `Remove-Item -Recurse C:\` |
| Force-push to main/master | `git push -f origin main` |
| Database destruction | `DROP TABLE`, `DROP DATABASE`, `TRUNCATE TABLE` |
| Infra destruction | `terraform destroy`, `kubectl delete ns`, `railway … delete`, `aws s3 rm --recursive` |
| Disk wipes | `mkfs`, `dd of=/dev/…`, `format C:` |
| Secret files, via any tool or shell | `.env*`, `*.pem`, `*.key`, SSH keys, `.aws/credentials`, `.npmrc`, `*.tfstate`… |
| Budgets | `session_usd`, and `daily_usd` across **all** agents |

These are warned about, not blocked: `git reset --hard`, `printenv`, `curl … | bash`.

`rm -rf node_modules`, `git push --force` to feature branches, `.env.example` and the rest of normal work go through untouched. Try any command:

```bash
agent-ledger check "rm -rf ~"          # DENY [rm-rf-broad] …   (exit code 2)
agent-ledger check --file .env.local   # DENY [protect-path] …
agent-ledger audit                     # every blocked / warned call
```

## Policy

```yaml
version: 1
mode: enforce          # or "warn": nothing blocked, everything logged
budgets:
  session_usd: 25      # per Claude Code session
  daily_usd: 150       # Claude Code + Codex combined, today
deny_commands:
  - id: no-prod-db
    pattern: "psql .*prod"
    reason: "Agents don't touch the prod database."
    action: deny       # or warn
protect_paths:
  - "**/.env"
  - "**/config/master.key"
allow_paths:
  - "**/.env.example"
```

Patterns are JavaScript regexes; a leading `(?i)` makes one case-insensitive. Paths are globs (`**/`, `*`, `?`). The nearest `.agentpolicy.yaml` up the directory tree wins, then `~/.agent-ledger/policy.yaml`.

> **What this is not.** The hook is a guardrail against honest mistakes, the kind behind the 2026 "agent deleted production" incidents. It is not a sandbox. Pattern rules can be bypassed by a determined or prompt-injected agent, and the hook **fails open** (if it crashes, the call proceeds) so it never bricks your session. Keep production credentials out of agent reach and use OS or container sandboxing too.

## Configuration

| Env var | Default | Purpose |
|---|---|---|
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Claude Code logs live |
| `CODEX_HOME` | `~/.codex` | Where Codex logs live |
| `AGENT_LEDGER_HOME` | `~/.agent-ledger` | Price cache, audit log, global policy |
| `AGENT_LEDGER_OFFLINE` | unset | `1` = never fetch prices (or use `--offline`) |
| `AGENT_LEDGER_CLAUDE_CEILING` | unset | USD ceiling per Claude 5-hour block |
| `NO_COLOR` | unset | Disable colors |

## Supported agents

| Agent | Usage and cost | Limit forecast | Actions | Guard hook |
|---|---|---|---|---|
| Claude Code | ✅ | ✅ (proxy ceiling) | ✅ | ✅ |
| Codex CLI | ✅ | ✅ (vendor %) | ✅ | ✅ |
| Cursor, Gemini CLI, Copilot | planned | planned | planned | planned |

## Development

```bash
npm install
npm test        # builds, then runs node:test
node dist/src/cli.js report
```

Zero runtime dependencies besides `yaml`. Node 20+.

## License

MIT
