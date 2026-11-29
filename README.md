# leashd

**One policy file that stops Claude Code and Codex from deleting your database, reading your secrets or burning through your budget.**

In 2026, coding agents wiped production databases in seconds using tokens they found in unrelated files. Teams also spent their yearly AI budgets in months. leashd puts a guard in front of every tool call your agents make, in **both Claude Code and Codex**, from one `.leashd.yaml`:

```bash
npx leashd init        # write .leashd.yaml + install the guard for Claude Code and Codex
npx leashd check "rm -rf ~"
# DENY [rm-rf-broad] Recursive delete of a root, home or whole working directory.
```

The agent is told why it was blocked and carries on with something safer. Normal work like `npm test`, `rm -rf node_modules` and `git push --force` to a feature branch goes through untouched.

Everything runs on your machine. No account, no proxy, no API keys, nothing uploaded.

---

## What it blocks

| Blocked by default | Example |
|---|---|
| Broad recursive deletes | `rm -rf ~`, `rm -rf /`, `Remove-Item -Recurse C:\` |
| Force-push to main/master | `git push -f origin main` |
| Database destruction | `DROP TABLE`, `DROP DATABASE`, `TRUNCATE TABLE` |
| Infra destruction | `terraform destroy`, `kubectl delete ns`, `railway … delete`, `aws s3 rm --recursive` |
| Disk wipes | `mkfs`, `dd of=/dev/…`, `format C:` |
| Secret files, through any tool or shell | `.env*`, `*.pem`, `*.key`, SSH keys, `.aws/credentials`, `.npmrc`, `*.tfstate`… |
| Overspending | a per-session budget, and a daily budget across **all** your agents combined |

Warned about, not blocked: `git reset --hard`, `printenv`, `curl … | bash`.

It checks shell commands, file reads and edits, and Codex `apply_patch` edits. For those it looks at which files the patch touches, so a migration that contains `DROP TABLE` still goes through.

```bash
leashd check "git push -f origin main"   # test any command against your policy (exit code 2 = deny)
leashd check --file .env.local           # test a path
leashd audit                             # every blocked or warned call: when, which agent, which project
```

## Budgets that work across agents

Claude Code and Codex each have their own meter. leashd adds them up locally from their logs and blocks the next tool call once you cross a line you set:

```yaml
budgets:
  session_usd: 25   # one Claude Code or Codex session
  daily_usd: 150    # Claude Code + Codex combined, today
```

Long sessions get expensive because every turn re-reads the whole context. In 90 days of real logs, the median session cost $2.68, but one session cost $113: a third of all spend. A session budget catches that.

Amounts are **API list-price equivalents**, computed from the public [LiteLLM price table](https://github.com/BerriAI/litellm). On a flat subscription they show what the same work would cost on the API, which is the fair number for comparing sessions, models and agents.

## Install

`leashd init` writes the policy and installs a `PreToolUse` hook for every agent it finds on your machine:

| Agent | Project install | `--global` install |
|---|---|---|
| Claude Code | `.claude/settings.json` | `~/.claude/settings.json` |
| Codex CLI | `.codex/hooks.json` | `~/.codex/hooks.json` |

- **Choose agents** with `--agent claude-code,codex`.
- **Home folder:** running `init` there counts as `--global`.
- **Codex trust prompt:** Codex asks you to review and trust a new hook the first time it sees one. Accept it, or run `/hooks` in Codex.
- **Remove it** with `leashd uninstall`.

## Policy

```yaml
version: 1
mode: enforce          # or "warn": nothing blocked, everything logged
budgets:
  session_usd: 25
  daily_usd: 150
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

- **Patterns** are JavaScript regexes; a leading `(?i)` makes one case-insensitive.
- **Paths** are globs (`**/`, `*`, `?`).
- **Which file applies:** the nearest `.leashd.yaml` up the directory tree wins; otherwise `~/.leashd/policy.yaml` or `~/.leashd.yaml`.

> **What this is not.** leashd is a guardrail against honest mistakes, the kind behind the 2026 "agent deleted production" incidents. It is not a sandbox. Pattern rules can be bypassed by a determined or prompt-injected agent. The hook also **fails open**: if it crashes, the call goes ahead, so it never breaks your session. Keep production credentials out of agents' reach, and use OS or container sandboxing as well.

## Also included: usage, limits and what ran

The guard already reads your agent logs, so leashd also shows what it sees. For deep usage analytics, [ccusage](https://github.com/ccusage/ccusage) is excellent; leashd's view is the one its budgets enforce.

```bash
leashd report --by model --since 30d   # tokens + API-equivalent cost, by day|model|project|session|agent
leashd limits                          # where you stand on 5-hour / weekly windows, and when you'll hit them
leashd actions --since 1d              # every tool call your agents made
leashd export --format csv             # or json
```

```
Codex
  5-hour  ████████████░░░░░░░░ 61%  resets in 2h 10m  plan: plus
          Forecast at 18.0%/h you hit the limit at 01:20 (in 2h 10m)
```

- **Codex** logs include the vendor's own limit percentage, so the forecast is a straight projection.
- **Claude Code** logs don't. leashd compares your current 5-hour block with your busiest past one, or with a ceiling you set (`--claude-ceiling 40`).

## Supported agents

| Agent | Guard | Budgets | Usage and cost | Limit forecast |
|---|---|---|---|---|
| Claude Code | ✅ | ✅ | ✅ | ✅ (proxy ceiling) |
| Codex CLI | ✅ | ✅ | ✅ | ✅ (vendor %) |
| Cursor, Gemini CLI, Copilot | planned | planned | planned | planned |

## Team version (planned)

One policy for every developer's agents, a shared audit trail, Slack alerts on blocked actions, and spend per developer and repo. It would send only metadata, never prompts or code. If your team would use it, open an issue titled **"team"** and say what you'd need.

## Configuration

| Env var | Default | Purpose |
|---|---|---|
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Claude Code logs live |
| `CODEX_HOME` | `~/.codex` | Where Codex logs live |
| `LEASHD_HOME` | `~/.leashd` | Price cache, audit log, global policy |
| `LEASHD_OFFLINE` | unset | `1` = never fetch prices (or use `--offline`) |
| `LEASHD_CLAUDE_CEILING` | unset | USD ceiling per Claude 5-hour block |
| `NO_COLOR` | unset | Disable colors |

## Development

```bash
npm install
npm test        # builds, then runs node:test
node dist/src/cli.js check "rm -rf ~"
```

The only runtime dependency is `yaml`. Requires Node 20+.

## License

MIT
