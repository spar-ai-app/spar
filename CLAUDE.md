@AGENTS.md

## Claude Code specifics

- Skills in `.claude/skills/` load on their own when their description matches the task. Follow them when they do.
- Hooks in `.claude/settings.json` run the checks when you stop and show project status when a session starts. If the stop check blocks you, fix what it reports; don't argue with it or disable it.
- Before finishing a session that changed code, follow `wrap-up`.
