# Security

spar runs Claude Code and Codex on your computer with your own sign-in. It never reads, stores or sends your credentials, and it sends your prompts only to those two tools.

In `--code` mode the agents can edit files in the current git repository and run test commands. spar switches the checkout to a separate `spar/…` branch and the agents edit it in place. Each turn that changes tracked or new files is committed there; ignored files, temp folders and submodule commits are not recorded.

- Code matches run only on macOS for now. Linux is refused until its sandbox release check has run, and other platforms, Windows included, are refused before anything runs.
- Claude's Bash runs in Claude Code's OS sandbox (no network, no unsandboxed fallback, and spar stops if the sandbox is unavailable). Its file tools can't write inside `.git`, and it loads no user, project or local Claude settings. An organisation's managed policy overrides spar's settings, so code mode is refused when spar finds a managed source (managed-settings.json or managed-settings.d in /Library/Application Support/ClaudeCode, a com.anthropic.claudecode profile in /Library/Managed Preferences, or remote-settings.json in your Claude config folder, `CLAUDE_CONFIG_DIR` if set) unless you pass `--allow-managed-claude`. The check runs again before every Claude turn. A policy helper or settings sent from the server during the run leave no file, so a missing file doesn't prove there's no policy.
- The `claude` and `codex` executables are resolved once before the match, by absolute path, and refused if they're inside the repo, so a turn can't swap in its own. In code mode both agents get a PATH with no relative folders and no folders inside the repo, so a launcher can't pick up a planted `node` either. Codex runs in its own `workspace-write` sandbox with no network, never asks for approval, and doesn't load your Codex config or the repo's.
- Web search is off in code matches unless you pass `--web`.
- Both sandboxes allow writes to the system temp folders, so spar's git hooks setting points at `/dev/null`, not a temp folder. (Codex's reply file is still written to the temp folder and read back as text.)
- spar's own git uses one git binary resolved at start (refused if it's inside the repo), is bound to the checked `.git` folder, runs no repo hooks, fsmonitor or signing, never looks inside submodule worktrees, and refuses `.git/commondir` and repo config outside a short allowlist (no includes, filters, aliases, diff drivers or other extensions), checked before the match and before every `git add` and commit.
- The branch records tracked changes. It doesn't isolate side effects or keep secrets apart. Don't run code matches on untrusted checkouts from a machine that holds credentials.

Found a vulnerability? Email sumer@mercedesandsingh.com rather than opening a public issue. We'll reply within 3 business days.
