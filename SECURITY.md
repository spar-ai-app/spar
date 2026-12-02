# Security

spar runs Claude Code and Codex on your computer with your own sign-in. It never reads, stores or sends your credentials, and it sends your prompts only to those two tools.

In `--code` mode the agents can edit files in the current git repository and run test commands. Every turn is a commit on a separate `spar/…` branch.

- Code matches run only on macOS and Linux. Other platforms, Windows included, are refused before anything runs.
- Claude's Bash runs in Claude Code's OS sandbox (no network, no unsandboxed fallback, and spar stops if the sandbox is unavailable). Its file tools can't write inside `.git`. Codex runs in its own `workspace-write` sandbox with no network, never asks for approval, and doesn't load your Codex config or the repo's.
- Web search is off in code matches unless you pass `--web`.
- spar's own git runs no repo hooks, fsmonitor or signing, and refuses repo config outside a short allowlist (no includes, filters, aliases, diff drivers or other extensions), checked before the match and after every turn.
- The branch records tracked changes. It doesn't isolate side effects or keep secrets apart. Don't run code matches on untrusted checkouts from a machine that holds credentials.

Found a vulnerability? Email sumer@mercedesandsingh.com rather than opening a public issue. We'll reply within 3 business days.
