# Lessons

One line per mistake, so no agent makes it twice. Add a line whenever an agent gets corrected, a bug traces back to a wrong assumption, or a check catches something it shouldn't have had to. Newest at the bottom. Keep each line short and specific.

- Claude Code silently accepts misspelt settings keys. Prove a setting works by behaviour (a blocked write, a refused command), never by "it was accepted".
- zsh doesn't word-split `$VAR`, so `G="git -c x"; $G status` runs nothing. Use arrays in bash, or spell the command out, in probe scripts.
- When a test checks that a filter or hook never runs, the test's own setup git commands (`commit -a`, `add`) can run it. Clear the marker after setup, right before the step under test.
- A new test run against old code must fail for the reason it tests, not at an unrelated earlier assertion. Read the failure before calling it proof.
- Codex may run a probe in its own temp copy with Node's permission flags, which proves nothing about the Codex sandbox. Tell it to run the probe directly in the repo.
- Both Claude Code's and Codex's sandboxes allow writes to the system temp folders. Nothing spar relies on for safety may live there.
- Two code matches started in the same second collided on the branch name. Anything named from a timestamp needs a uniqueness check.
- The agent kit picks its reviewer from `Co-Authored-By` trailers; this repo forbids them, so the reviewer is set explicitly in `.agentkit/config.json`.
- Editing the real `~/.claude/settings.json` changes every running Claude session (it hot-reloads). Use inert marker entries, restore byte for byte, and never put "sandbox off" there.
- Git hooks run with GIT_DIR and GIT_INDEX_FILE set. The kit's pre-commit check passed them on to `npm test`, whose fixture `git init` then re-initialised this repo as bare and moved a branch (1 Dec 2026, repaired). The kit now strips GIT_* before running checks or reviewers.
- When changing a prompt marker, check the fake CLIs for code that uses it to distinguish review turns from user replies.
- For a two-turn chat smoke test, check the reported turn count. A failed review can still leave a first answer and exit 0.
- Validate digit strings after numeric conversion. A long agreement version can become Infinity and pass a minimum version check.
- Test both private-material coverage and realistic ordinary prose. Single-word fingerprints can match unrelated contributions.
- Strip file extensions only from file names when classifying private-material names.
- Block network entry points in CLI tests without replacing the exported socket classes Node needs to load TLS.
- Check unchanged capture files explicitly. Node SQLite can bind a zero-length buffer as NULL, so store an empty BLOB explicitly.
- Node SQLite can truncate TEXT at a NUL when reading it. Read archived content as BLOB and decode it for lossless export.
- Forward only the SQLite runtime flag to hub test subprocesses. Forwarding the full Node argument list can replay the test runner’s inline script.
- Use path-based permission changes for live SQLite sidecars. Closing another descriptor for the SHM can release SQLite's POSIX locks.

- Report loopback bind refusals separately from bridge-handler checks. An in-process check cannot verify the HTTP transport.

- Check the hub marker in the shared opener before local commands reach SQLite. The remote opener already checks its own storage role.

- Compare file timestamps using the same stat mode. Node can round ordinary and BigInt stat timestamps differently.
- A plain FTS5 table stores a full copy of every indexed value. Use `content=''` when the source text must stay out of the database.
- Use the index tokenizer to pick search excerpts. Regex matching can confuse a substring with a token and miss accented text.
- Hub CLI validation errors return exit status 2. Assert the specific stderr message so a fixture proves why the command failed.
- When filtering injected context from captured messages, check archived raw JSON as well as searchable text.
- Keep first-time setup hints distinct from expired sign-in recovery commands for default players.
- When separating account homes, check inherited OAuth credentials as well as API keys in both status and turn launches.
- Check manual login hints for the same credential isolation as automatic launches. PowerShell treats curly single quotes as delimiters and environment assignments outlive a script block unless restored.
- Match Windows credential names case-insensitively after copying the environment, and validate JSONL record types before reading their fields.
- Match login hints by their `Run ` prefix in tests when setup can also print a warning.
- Windows ignores POSIX mkdir modes for ACL privacy. Set and verify the ACL before using a profile folder.
- Pass Claude chat settings by file on Windows because the launcher rejects embedded double quotes.
- Use unlinkSync for dangling symlink fixtures. Recursive forced removal can leave the link in place.
- Windows private folders commonly inherit SYSTEM and Administrators access. Exercise those entries when testing profile ACLs.
- Pin cloudflared DNS overwrite to false and strip its environment overrides. A default setting should never decide whether setup replaces a record.
- Inspect the raw SQLite database bytes only after closing connections in that process. Closing a separate descriptor for the database can release SQLite locks and invalidate a concurrent writer test.
- Treat OS uptime as optional for process liveness checks. macOS can deny the underlying call in a sandbox.
- When testing incremental persistence, check the saved turn count together with the reply after an abrupt exit.
- A private Windows directory does not guarantee that an existing file inside it has a private DACL.
- Stop the process group of a tunnel or CLI, not only the child. A launcher script ends alone and leaves the real client running. A child in its own group no longer gets the terminal's signals, so handle SIGHUP and SIGQUIT as well as SIGINT and SIGTERM.
- Record an owner in a lock folder. A lock that only exists cannot be told from one whose holder died.
- Do not judge liveness or age across processes by the wall clock. The remote suite moves the clock, and a boot time worked out from it made a running bridge look gone. Compare filesystem timestamps from the same folder instead.
- Check how a failed turn ends before asserting an exit code. A turn that fails once an answer stands stops early with exit 0.
- The age of a lock is not proof that its holder ended. Clear a lock only on a record that names a dead process on this computer, read its token again right before removing it, and release only your own.
- A PID means nothing on another computer or in another container. Record where it is valid before checking whether it is alive.
- After a child is reaped its process group ID can go to other processes. Stop signalling the group once it is gone, and give what a launcher started the same grace period as the launcher.
- Node resets inherited ignored signals when it starts, so `nohup` does not protect a Node process from SIGHUP. Probe the platform before accepting a review claim about it.
- The suite must give everything it starts a throwaway home folder. `players list` and the hub's queue replay list folders under the real one.
