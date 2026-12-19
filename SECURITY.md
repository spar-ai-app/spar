# Security

spar runs Claude Code and Codex on your computer with your own sign-in. It never reads, stores or sends your credentials, and it sends your prompts only to those two tools.

In `--code` mode the agents can edit files in the current git repository and run test commands. spar switches the checkout to a separate `spar/…` branch and the agents edit it in place. Each turn that changes tracked or new files is committed there; ignored files, temp folders and submodule commits are not recorded.

- Code matches refuse `--use-api-keys` and remove known provider keys and the Anthropic auth token from the agents' environment.
- Code matches run only on macOS for now. Linux is refused until its sandbox release check has run, and other platforms, Windows included, are refused before anything runs.
- Claude's Bash runs in Claude Code's OS sandbox (no network, no unsandboxed fallback, and spar stops if the sandbox is unavailable). Its file tools can't write inside `.git`, and it loads no user, project or local Claude settings. An organisation's managed policy overrides spar's settings, so code mode is refused when spar finds a managed source (managed-settings.json or managed-settings.d in /Library/Application Support/ClaudeCode, a com.anthropic.claudecode profile in /Library/Managed Preferences, or remote-settings.json in your Claude config folder, `CLAUDE_CONFIG_DIR` if set) unless you pass `--allow-managed-claude`. The check runs again before every Claude turn. A policy helper or settings sent from the server during the run leave no file, so a missing file doesn't prove there's no policy.
- The `claude` and `codex` executables are resolved once before the match, by absolute path, and refused if they're inside the repo, so a turn can't swap in its own. In code mode both agents get a PATH worked out once per match, keeping only folders that exist at the start, are written without `.` or `..` parts and really live outside the repo and the temp folders (the places a turn can write), plus the system folders, each by its real path so a swapped symlink changes nothing, so a launcher can't pick up a planted `node` either. A `claude`, `codex` or `git` that lives in a temp folder is refused for the same reason. spar's own git gets the same pinned PATH (git runs helpers such as `git-lfs` from PATH, outside any sandbox), and in code mode neither the agents nor spar's git get `NODE_OPTIONS`, `NODE_PATH` or dynamic-loader variables, which can make a program load a file from the repo at start.
- `--save` writes the report only into a real `spar-matches` folder inside the current folder, never through a symlink. Codex runs in its own `workspace-write` sandbox with no network, never asks for approval, and doesn't load your Codex config or the repo's.
- Web search is off in code matches unless you pass `--web`.
- Both sandboxes allow writes to the system temp folders, so nothing spar relies on for safety is a fixed path there: spar's git hooks setting points at `/dev/null`, and spar's own scratch files (the ChatGPT persona, Codex's reply) live in a fresh private folder per run.
- spar's own git uses one git binary resolved at start (refused if it's inside the repo), is bound to the checked `.git` folder, runs no repo hooks, fsmonitor or signing, never looks inside submodule worktrees, and refuses `.git/commondir` and repo config outside a short allowlist (no includes, filters, aliases, diff drivers or other extensions), checked before the match and before every `git add` and commit.
- spar's own git reads no system or global git config and no global attributes file, so a `.gitattributes` a turn writes can't switch on a filter you defined globally. Only your global ignore file and `core.autocrlf` are carried over. Git LFS is the one filter spar runs: a `git-lfs` found once (refused if it's in the repo or a temp folder), clean side only, with downloads off. Every file's filter is checked with `git check-attr` at the start and before each turn is recorded; any other filter refuses the match, or stops it if a turn introduced it.
- spar's git ignores attribute rules a turn adds, but your own git uses them when you merge. So the report lists every rule the turns added to any `.gitattributes` (renamed, any letter case, committed or not) before the keep command, and the printed diff runs without external diff tools or converters.
- Before every commit spar checks it is still on its own branch and that `.git/hooks` is unchanged. The printed keep and undo commands run git with hooks off and quote branch names.
- A turn's background jobs are stopped when the turn ends.
- `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_CONFIG_HOME` must not point into the repo or a temp folder. Variables that make a program load code or a shell run a file at start (`NODE_OPTIONS`, `BASH_ENV`, `CLAUDE_ENV_FILE`, `PYTHONPATH`, any `DYLD_*` or `LD_*`, and similar) are dropped in code mode. A CLI that is a Node script is started with node's real binary, so a version-manager shim can't choose an interpreter from the repo's settings.
- The branch records tracked changes. It doesn't isolate side effects or keep secrets apart. Don't run code matches on untrusted checkouts from a machine that holds credentials.
- Known limits: spar can't see managed Claude policy delivered from the server on Claude's first run, or managed Codex config; agents edit your live checkout, so ignored files and nested repos have no backup copy.

## Stop switch

`spar stop` writes `~/.spar/STOP` (Windows: `%USERPROFILE%\.spar\STOP`). Only `spar stop --clear`, typed in a terminal, removes it.

- In Claude code matches, the file tools and the sandboxed Bash are denied writes to the `~/.spar` folder entry, so they can't rename or remove it. They are also denied writes to `STOP`, `STOP.lock` and `stop-audit.jsonl`. The rules use the absolute path spar reads (and the resolved path when your home folder is a link), never a `~` the Claude process expands with its own `HOME`.
- In Gemini code matches, the sandbox profile denies reading and writing anything under `~/.spar`, the folder entry included. Codex code matches run in `workspace-write`, which can't write outside the repo and the temp folders.
- To check Claude's sandbox enforcement for real, run `node test/stop-sandbox.js` on macOS outside any sandbox. It starts the real `claude` with spar's code-mode settings and a local stand-in for the API, so it needs no sign-in, and it fails if any write to the stop switch succeeds.

**Residual risk until CT-6a-2.** These player paths have no OS sandbox yet and can still delete or rewrite `~/.spar/STOP`, its lock and audit files, or the folder:

- debates and other non-code matches
- consults (`spar_consult`) and other connector runs
- agy (Gemini) outside code mode
- the PC runner that starts players for phone and remote requests

The same holds for any unconfined process that runs as your OS user, such as local model servers and other tools you start. Tool restrictions narrow this but can't prevent it. If the file is removed, spar runs as if it was never stopped. CT-6a-2 wires the non-code sandbox profile, which must deny the same paths.

Found a vulnerability? Email sumer@mercedesandsingh.com rather than opening a public issue. We'll reply within 3 business days.
