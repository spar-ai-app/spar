# Decisions

Short records of choices. Each says what was chosen, why, and who decided.

1. **Subscriptions, not API keys.** spar runs the official Claude Code and Codex CLIs on the person's own sign-in and strips API-key variables. Chat matches can opt in with `--use-api-keys`. Code matches refuse the flag and strip known provider credentials on every launch. (Maintainer, task 1.6.)

2. **No runtime dependencies.** Node built-ins only, Node 18 or later. (Maintainer, CONTRIBUTING.)

3. **Code mode follows the 0.7 fix agreement** (Claude and Codex agreed, the maintainer approved): each agent's OS sandbox with no network and no `.git` writes, web off unless `--web`, spar's own git without repo hooks and with a config allowlist, one commit per turn on a `spar/…` branch. spar commits with `--no-verify` inside the user's repo on purpose, so the repo's hooks never run.

4. **Deviations from 0.7, measured on 1 Dec 2026:** Codex uses `--ignore-user-config` because a `trust_level` override did not stop a trusted repo's `.codex/config.toml`; `--safe-mode` is not added until its interaction with the sandbox settings is tested; Claude gets `--setting-sources ""` (no user, project or local settings). (Claude Code, accepted in Codex review.)

5. **macOS only for code mode** until each platform's sandbox release check has run. (Codex review round 1, agreed.)

6. **Submodules are never recorded.** `git add` would otherwise inspect submodule worktrees and run their filters, so spar leaves them out and resets any staged pointer. (Codex accepted the trade-off in review round 2.)

7. **Managed Claude policy: refuse when a visible managed source is present, with `--allow-managed-claude`.** A full policy parser would copy Claude Code's merge rules and still miss sources; documenting only would leave common Team and Enterprise setups silently unsafe. Recommended by the independent Fable audit, chosen by Claude Code at the maintainer's request, accepted by Codex in review round 3. Amended 3 Dec 2026: a source that is a regular file whose whole content is an empty JSON object (`{}`, which Claude Code now writes as `remote-settings.json` for ordinary accounts) counts as no policy. It gives the same guarantee as an absent file at check time; the existing limit (a policy can still arrive between the check and Claude's launch) is unchanged. Any other content, folders, symlinks and plists still block. Reviewed by Codex.

8. **One vendor authors, the other reviews; at most two disagreement rounds, then both positions to the maintainer.** (Maintainer.)

9. **Security review split (2 Dec 2026).** Codex reviews one named defensive property per pass, with the diff, the relevant code and tests; Claude is an independent second reviewer and does the open-ended adversarial pass; the maintainer does hands-on testing and decides on shipping. A pass a reviewer can't complete is recorded as incomplete, never reworded and retried. (Fable and ChatGPT agreed after two rounds; Claude Code adopted it.)

10. **Code mode for this release, judged against spar's goals (2 Dec 2026).** Agents keep editing the live checkout (so tests run with the setup you already have), with one plain line before the first turn and a README note that ignored files aren't backed up. spar's git keeps system and global git config off, and runs Git LFS through a pinned git-lfs (clean side only, no downloads); any other filter refuses the match. The report lists every attribute rule a turn added, because your own git uses them when you merge. This changes the earlier 0.7 design, which kept global config. Next: `spar keep` / `spar undo`, then an opt-in `--copy` pilot that becomes the default only on evidence. (Codex, Fable and Claude Code debated it; the maintainer delegated the final call.)

11. **Continuity hub pre-merge scope (Maintainer, 3 Dec 2026).** Keep SQLite local and lazy-loaded with Node 22.5+, retain Node 18 support for the core CLI, and keep owner maintenance in the CLI. Remote MCP is next, with a principal derived from authenticated credentials.

12. **Remote MCP first slice (Maintainer, 3 Dec 2026).** Default to LOCAL. Explicitly activated SYNTHETIC serves only a separate fictional hub. PRIVATE refuses activation pending acceptance tests and owner approval for one project.

13. **Synthetic marker provenance and folder swaps (Maintainer, remote review).** A writable marker cannot prove provenance and folders can be swapped between check and open. Both require someone who can already write to the owner's home directory and read the real hub directly.

14. **Owner terminal (Maintainer, remote review).** The terminal shows the request ID and sanitized client name. The owner approves or denies the exact request in the local CLI. The bridge consumes approval once and binds it to the original client, callback and PKCE challenge. An OAuth authorization code in the client's own callback URL is standard. The callback page belongs to the client.

15. **Local CLI errors (Maintainer, remote review).** Local CLI errors may include local paths.

16. **Remote project permissions (Maintainer, pre-merge review).** Project grants give `continuity:read`. Checkpoint grants add `continuity:checkpoint:write` and preserve existing write grant rows. Remote checkpoints are immutable versions and record the acting account. Memory proposals and segment appends are disabled remotely.

17. **Project file confinement (Maintainer, Codex review).** Node has no openat or RESOLVE_BENEATH, so path checks and the open are not one atomic step. Every read and search excerpt is disclosed only if its bytes match the sha256 recorded at scan, so a swap at read time cannot reveal outside content. The remaining limit is a symlink or folder swap during a scan, which needs a process that can already write inside the owner's registered folder. A registered folder is stored as its resolved real path, following the owner's explicit choice.

18. **Named player sign-ins (Maintainer, 3 Dec 2026).** Named profiles separate accounts for billing and preferences. They are not a security boundary against agents running as the same OS user. Named launches strip known provider credentials and refuse `--use-api-keys`. On POSIX, the current user must own the resolved home, `~/.spar`, `~/.spar/profiles` and the selected profile folder. Group and others cannot write to the home or `~/.spar`, and the profile directories are private.

    On Windows, spar disables ACL inheritance on new profile directories and grants the current account full control. It requires drive-letter absolute paths for USERPROFILE and SystemRoot and verifies that `~/.spar`, the profile registry and the selected folder each have exactly that access entry. Spar checks the DACL only. NTFS ownership and folders pre-created by another local user on a shared machine are outside this check. `spar players add` reuses a pre-existing folder only if it passes the directory and privacy checks, and leaves its ACL alone. This includes a `~/.spar` created earlier by another spar feature with inherited access: `players add` refuses it until its ACL is made private. `players list` still shows the built-in players when no profile registry exists. Unrecognized `icacls` output, including localized summaries, causes refusal. Spar tries to remove a newly created folder that fails this check, so a rerun can set the ACL again. Windows profile login hints specify PowerShell.

    Claude chat and code turns deny Read, Glob, Grep, Write and Edit for `~/.spar/profiles`, its contents, `~/.claude/.credentials.json` and `~/.codex/auth.json`. The rules use the `~` spelling and the resolved path when they differ. These rules cover those file tools and paths. They give no guarantee about shell reads (including repo code run by an allowed test command) or other credential paths, such as a default config folder moved with `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. Codex workspace-write permits reads outside the checkout. New Codex profiles request the OS keyring for login, status and turns. This keeps new sign-ins out of `auth.json` when secure storage works. Existing regular `auth.json` files keep file-backed sign-in. Other file types, including symlinks, cause refusal. If Codex reports that secure storage is unavailable, changing the login hint to `cli_auth_credentials_store=file` opts into file storage. Spar warns about same-user reads because it cannot verify keyring availability during setup.

    Named Claude status checks, turns and login hints clear inherited Claude credentials, provider routing and API-key-helper environment overrides. PowerShell hints quote single-quote delimiters and restore inherited variables after login.
