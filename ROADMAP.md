# Roadmap

## Now: v0.1 (free, local, MIT)
- [x] Unified schema for Claude Code + Codex logs (usage, actions, rate limits)
- [x] `report` by day / model / project / session / agent, API-equivalent cost
- [x] `limits`: 5-hour and weekly forecast (Codex vendor %, Claude block proxy)
- [x] `actions`: tool-call ledger across agents
- [x] `.agentpolicy.yaml` + Claude Code PreToolUse guard (destructive commands, secret paths, session/daily budgets)
- [x] `check`, `audit`, `export` (CSV / JSON)
- [x] Codex guard: same policy through Codex PreToolUse hooks (`.codex/hooks.json`), including file checks on `apply_patch` edits

## Next: v0.2–0.4 (weeks 3–8)
- [ ] Cursor and Gemini CLI parsers
- [ ] `limits --watch` / statusline output for Claude Code
- [ ] Cost per git commit / merged PR (join sessions to `git log` by time + cwd)
- [ ] Learn the real Claude ceiling from the "limit reached" events in logs
- [ ] OpenTelemetry export (GenAI semantic conventions)

## Paid: Agent Ledger Cloud (validate pricing with design partners first)
Ships **metadata only**: token counts, cost, tool names, policy decisions. Never prompts, code or file contents.
- Team dashboard: spend per developer, agent, repo and PR
- Org-wide policy distributed to every developer's hook
- Slack / email alerts on budget burn and blocked destructive actions
- Audit export (CSV, OTel, SIEM) for security and compliance reviews
- SSO / SCIM, retention controls (Business / Enterprise)

Price hypotheses: Free (local) · Team $99/mo flat up to 15 devs · Business $399/mo · Enterprise from $25k/yr.

Kill criteria (from the research): fewer than 2,000 weekly active installs or fewer than 15 paying teams by week 16 → pivot to a model-upgrade regression gate.
