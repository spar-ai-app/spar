# Lessons

One line per mistake, so no agent makes it twice. Add a line whenever an agent gets corrected, a bug traces back to a wrong assumption, or a check catches something it shouldn't have had to. Newest first. Keep each line short and specific.

- Finish every SQLite cursor and restore connection settings before yielding. Only a fresh locked snapshot can decide remote delivery.
- A title witness must pass the display rule at capture and delivery. Matching two denials proves nothing.
- Test a withdrawn activity date while a different message still keeps the chat title readable.
- A process that outlives an install must also start its children from its own version.
- A process group does not hold everything a CLI started: a shell tool that detaches gets a group of its own. Record descendants while their parents live.
- Test printed selectors through a shell with a leading dash and a space in the ID. Quote the whole option including its equals sign.
- Check release membership by message ID for each imported web source and export in both directions.
- Compare the complete file list on both sides of confirmation. Checking only current files misses removals.
- Check filtered run clocks after lease recovery as well as in the archive header.
- Older matches can omit connector_account. Test the starting account, a conflicting account and a synced copy with the same run ID.
- Check run tools and history separately with the same remote account. A run grant covers the reply even when its history stays local.
- Verify returned edits on the original local row. A sync version can advance while the stored text stays unchanged.
- Check the last writer for mutable checkpoints. Use origin for immutable messages. Checkpoint links and summaries need the same reader checks as their sources. Include checkpoints without a chat in release tests.
- Check a real older save before requiring a new marker. The history revision upgrade leaves older messages without a revision until an edit.
- Compare owner selection with a recorded mixed history. Filter memory source IDs and timestamps independently of the approved memory.
- Check both sides of message joins and cached totals. Compare real CLI bytes and validated connector responses for held and missing selectors.
- Check title visibility before paging. Test mixed turns because prompt records can contain copies of held replies. Compare counts before and after adding an unreadable project.
- Revoke releases with revision changes, including raw prompt edits and restored titles. Test both held and released rows during confirmation.
- Check copied file text against the source checksum and path. A sibling can have the same bytes.
- Treat both resume commands as handoffs even in an owner terminal. Test marked owner reading separately with history show and export.
- `npm test -- --help` starts the whole suite. The runner ignores arguments, so read test/shards.js instead of probing it.
- Check edit targets while the turn folder still exists. A tool name alone cannot prove where an edit landed.

- Set HOME on the existing process.env object and verify os.homedir() before starting isolated hub work. Replacing the object can leave native home lookup unchanged.

- Compare Windows image paths with native realpath while the reviewer still has the file. Scratch cleanup removes it before the terminal test resumes.

- Give player fixtures the same roster for playerIds and listedPlayerIds. Check saved prompts against the final CLI input after attachment instructions are added.
- Resetting Git helpers leaves earlier environment values readable. Test what each child inherits as well as what Git uses.
- Test doctor exit status with missing, empty and populated profile folders when ~/.spar permissions fail.
- Probe profiles first in every caller. Only ENOENT from the initial profiles lstat is silent. A failed doctor recheck cannot prove absence. Only terminal `spar players list` stops other reads on refusal. Connector listings and doctor keep independent checks. Doctor alone can downgrade a readable empty registry to a notice.
- Check for a stop before looking up a finished commit, including on failed turns. Check the clock after synchronous probes because they block timers.
- Wait for the player group before checking scoped edits. A closed output pipe alone does not mean all writers have stopped.
- Validate Cursor tool names separately from judging what each call did. Cursor can add tools between probe runs.
- Keep staged tests inside the host test profile. A reviewer with file or command tools can expose private data even when it only runs tests.
- Attach an error handler to every accepted socket before closing it. Even a probe control can receive a late reset.
- Launch the probe outside Seatbelt first to verify its executable permission and confirm both bait files are readable.
- Test Windows CLI lookup through the shared launcher and pass PowerShell split arguments separately in CLI tests.
- Verify rollback against both snapshots, including absent targets.
- Pin npm project and user settings alongside lifecycle scripts.
- Distinguish sandbox denial from test assertions before offering a repair.
- Codex 0.179 reports host disablement once per session in an item.completed error. Require one stderr router line per completed exec, even across chunks.
- For exec turns, retain unreadable and unterminated stdout through final validation and check nested objects and arrays for outcomes.
- Check the empty working folder after both locked Codex probe turns, including web off.
- Codex 0.179 may need the code-mode host for search. Keep search capability separate from the web-off lockdown result.
- Codex 0.179 can announce exec with the host disabled. Check the same turn's error and output streams before deciding whether it ran.
- Trace every use of a recorded CLI version before caching it. Codex also uses the image record’s version to decide whether safety features are available.
- A durable stop must wait for the player to exit and for guarded turn cleanup to finish, even when the scope check reports a violation.
- Never test a kill loop against a fork-and-exit chain as your own uid, and cap RLIMIT_NPROC in any test that starts a fork loop. One escaped loop filled the Mac's process table until nothing could start.
- A launcher that cleans up on lifeline close must not be killed by its caller first. Close the lifeline, and kill only as a late last resort.
- Trace generic executable names to their callers and check player options in the spawn inventory. Record fake launches separately from successful checks so ignored probe failures still fail tests.
- Keep Git config paths and counted settings when resetting helpers. Drop parameters that Git applies after the reset.
- Apply credential filtering at the final player launch. Profile setup alone misses custom environments and helpers that inherit the parent environment.
- Exclude writer accounts before ranking reviewers. Check locks and directives through the same filter and recheck saved connector plans at launch.
- Test changes to conversation titles as well as message bodies. Recall includes titles, so an edit after release can introduce new instructions.
- Reserve space for notices before paging run replies and check escaped bytes as resume history grows. Test both with multibyte text.
- Preserve notification history when a state read fails. Only a valid snapshot can show that a pause ended.
- Include connector notices before filling a resume budget. Test the serialized reply with enough history to fill it.
- Size connector notices with the bridge's byte limit (fitsWait), not characters, so a notice never turns a fitting reply into an error.
- Check both stderr and JSON for automatic plan skips. Recording a JSON notice must still let the terminal warning print.
- Collect roster notices during selection and print them at match start, after usage and Git checks can no longer refuse the match.
- Check the first connector reply even when a run finishes during the first wait. Its display instructions must still include roster notices.
- Check reply cursors in Unicode code points and bridge budgets in escaped UTF-8 bytes. JavaScript string length measures neither.
- Check the fallback roster and piece assignments even when `spar plan` exits with `ok: false`. A failed plan can still suggest a local player.
- Install the Windows DPAPI fake in the test process before its first in-process key read. Subprocesses load it with local-cli, but in-process calls hit real PowerShell, which hangs on hosted runners.
- Scope rollback must leave pre-existing empty folders alone. Clean only the reported untracked paths and skip restore when there are no tracked edits.
- Run printed undo commands from a sibling worktree in tests. A checkout without an explicit directory switches whichever worktree runs the command.
- The wait for answer text can include minutes of reasoning. Use server prefill timings for prompt speed and start a separate clock on the first reasoning delta.
- When a relay can repeat a reviewer, pass along its latest revision and label it with the actual author. The opposite seat may have spoken only once.
- Check HTTP status before parsing a bridge fixture response. A plain text 429 can leave the caller waiting if JSON parsing throws inside the response callback.
- Keep local model history per session. Test two overlapping conversations on the same player and refuse a saved endpoint change before reusing its key.
- Match tasks also appear in conversation and segment titles. Check both in snapshot and outbox privacy tests.
- A connector consult can return on search progress. For final assertions, wait with get_run, progress false and an explicit wait_seconds bound.
- Compare automatic picks with the original player list. Usage ranking already removed players at their limit.

- A staged swap changes bytes but leaves the capture generation alone, so any state keyed by generation (saved send digests) must be dropped in the swap.
- Check explicit web false before applying defaults. Automatic picks must honor it in both fast and relay runs.
- When a migration test recreates an older hub, remove dependent triggers before dropping the tables they read.
- Invalidate attachment totals when a message becomes local-only or history sync deletes the attachment.

- A reconnect can register a fresh OAuth client. Compare project grants by ID, use self-declared names only for warnings, and test saving through the bridge as well as in SQLite.

- Test repeated refreshes with the original token for OAuth clients that authenticate with a secret. Gemini can keep using it after the public-client replay window.

- Test OAuth approval in a browser. Form submission CSP can block a later callback redirect, even when curl follows it.

- Disable the receive write time budget in the heartbeat gate test so a slow write cannot trigger an unrelated reprepare.

- Derive fixture errno values from the host and gate Darwin-specific download errors by platform.

- Remember an unfinished receive before its first cursor commit, and give an expired slice a shorter retry delay than a missing file.
- A fresh SQLite query still reads the old hub after the database file is replaced. Compare the file identity before listing projects.
- Re-prepare a receive chunk when SQLite data_version changes between read and write. Keep the worker's lease renewal out of that window.
- Match archived files by attachment checksum. Cap the first resume message pass so long chats retain linked memories and file entries.

- Apply the same project exclusions to remote search and resume, and keep remote grants separate from the local cross-account opt-in.

- Match unfiled conversations against the global history grant with NULL-safe equality, and filter account access before ranking titles.
- Read Windows ACL owners with .NET and give stripped PowerShell processes a private temp directory to avoid module startup stalls.
- Suppress PowerShell 5.1 progress before module loading when an encoded command pipes stderr.
- Check lease renewal before a Windows connector guard sends its start message.
- Keep NTFS device and file IDs as BigInts through token checks.
- Require process cleanup even for informational probe checks.
- Check for relevant entries before validating a shared probe file’s ACL.

- On Windows, contain a connector's descendants before launch. Taskkill alone cannot confirm cleanup once the launcher exits.

- Check whether read-only operations change directory ctime before relying on a Windows ACL cache.

- Distinguish API and subscription players when they share a provider ID, and enforce output ceilings independently of the dollar reservation.

- Test common key administration word orders through every run tool, including shorthand aliases and similar coding requests.

- Validate approved key identities before handling skippable automatic player refusals. Preserve skipped roster slots for positional key bindings.

- Treat an agy update as a trigger to refresh Gemini connector safety evidence while keeping the requesting run refused.
- Check query plans, committed chunk sizes and CPU work directly so host scheduling delays cannot stand in for regressions.
- Scope Keychain platform simulation to backend selection so Windows key tests still exercise native paths, ACLs and file publication.
- Observe legacy retirement at the IPC probes and control elapsed time so slow status calls cannot put the first survival check past the deadline.
- A throwaway home does not isolate the macOS login Keychain. Disable host API Keychain access in test processes and mock it for native storage fixtures.
- Check that a newly assigned default can serve an unnamed request before adding a second key.
- Use current request deadlines in ported fixture budgets and test continuation reservations on the selected key.
- Once the key registry rename succeeds, preserve its secret and treat a directory sync error as a durability warning.
- Check OpenRouter credit in both fast and relay launches. Give fake API players model listings as well as key responses.
- Exercise single-player relay prompts separately. They have no roster position and are also used by consults.
- When raising an output allowance, check the stream timeout, budget expiry window and interrupted-stream settlement together.
- Stop Claude API continuations when a pass adds no visible text. Preserve earlier text and usage if a continuation fails.
- Canonical JSONL embeds attachment bytes on one line. Parse its metadata separately so a large binary payload never has to fit in a V8 string.

- Resolve a canonical import conversation against its provider account and native segment before creating a hub conversation.

- Apply connector-aware sync pacing to retry yields too. A journal retry used its 25 ms backoff while a connector run held a live lease.

- Coalesce remote worker recovery when an update probe and the worker close event observe the same exit.
- Invalidate a legacy worker’s cached run count on dispatch, and let retirement tests exercise the real post-drain disconnect.
- Check legacy retirement with missed probes after a positive run count. The deadline cannot override an active run.
- Check the saved run reply after a reload. A live worker PID can still hide cancellation, and a missing IPC reply can still hide active work.
- Check the filesystem entry type when a sync exclusion marker must be a file.
- A finished connector record can still hold its player lease. Wait for lease deletion before racing or restarting plans that reuse that player.
- Keep the short no-output watchdog in the silence cases. Starting a SQLite lock helper can otherwise abort the player before the write-retry test begins.
- A 50,000-row sync snapshot takes more batches and paced yields when slow writes hit the chunk budget. Observe the locked write attempt and give the full workload a larger CI-only watchdog.
- Test tree-delete cursor progress with the row budget alone. A wall-clock rollback can split the earlier inserts before the delete starts.
- Release the paused remote write as soon as the stopper reports lock contention. Read the state file directly so spawning a status command cannot spend the stop retry window.

- Fast connector runs need an explicit choice for independent answers. Flag a repeated closing reply before saving progress so the chat can show it once.
- Check nearby negation before treating task wording as permission to broaden recall.
- Pin the history scope disclosed by a plan and check for newly granted history at start.
- Keep pending memory behind its account grant and rank it separately from verified memory.
- Apply the distinct-term relevance floor before limiting ranked recall candidates.
- Resolve recall defaults during planning. An omitted start option preserves the approved setting.
- Use the archive search grant filter on each recalled conversation. A global grant covers unfiled history.
- Filter recall at the connector player boundary on every transport.
- Reuse file selector resolution and tool availability when adding attachments, and page each reply with its own offset.
- Bound the complete Gemini argument in UTF-8 bytes, including quoted context and peer output.
- Build tools inside the request error handler, including for image calls, access calls and tool lists.
- Check tool names before logging them and build test stacks with the private text in the original error message.
- Give busy waits the disconnect signal and keep the first-launch hangup check separate from run cancellation.
- Start fixture lock timers at the first write, use private logs, and report exit checks without interrupting cleanup.
- Resolve repo aliases before checking whether a turn's scratch is inside it.
- Remove partial turn folders when setup throws before the caller gets a cleanup function.
- Keep spar's launcher locks out of Gemini's private home.
- Check the type and owner of both scratch folders and the owner marker, and check the marker's size before reading it.
- Give direct sandbox probes the prepared turn path for private files and report staging errors separately from execution results.
- When extending match records, check direct callers of the player record builder as well as callers that start a match.
- When a connector tool starts waiting by default, a test that expects `running` right after the call must pass `wait_seconds: 0`.
- Check dynamic labels and step text when verifying the ASCII glyph tier.
- Quote shell launcher paths for POSIX sh and execute a fixture with shell metacharacters to check the exact arguments.
- Test shared locks with separate processes so an in-memory reference count cannot hide exclusive disk locking.
- Keep try and catch return shapes aligned in probe runners so every field callers inspect (such as `deniedActions`) is always defined on both branches.
- Check the private bridge before adding grant writes to shared account code. It uses a read-only grants view.
- Keep own-property checks when adding a capability alias to the strengths table. Inherited keys are not capabilities.
- Optional coordination state must respect `--no-history`. Check that a fresh home stays untouched while the overlap warning still appears.
- Keep remote audit lookups separate from tool execution. The tool must enforce its own grants and report its own errors.
- Track agy tool attempts by step index when present. Same-name calls can overlap.
- A capability canary may be informational about search and still invalidate a pass on confirmed restricted activity.
- Check an unterminated final stream event for tool activity before reporting a timeout.
- In agy 1.5.25, headless strict mode denies even allowlisted tools. Omit strict mode from the Gemini probe controls so they can exercise their allowlist.
- Serialize stale-lock removal and verify the owner has exited. File age alone cannot establish that a probe has stopped.
- When a sign-in hint is pasted into a fresh shell, use an absolute path if the probe ran with an overridden HOME.

- If approval writes account-level grants before OAuth completes, clear those grants on denial, request replacement and registration expiry.
- Windows scheduler actions have one command-line string. Quote it for Windows argv parsing and keep status metadata out of lossy console encodings.
- Escape regular expressions and newlines twice when embedding a child Node script in a template literal.
- When shutdown verifies external state, assert that the stop happened before verification. A successful stop need not be the last event.
- Set the simulated platform before loading the code under test, and put a refused player second behind an allowed player to verify both debate slots.
- When a connector cannot enforce a process stop on a platform, refuse the launch there and keep the breach checks strict on supported platforms.
- The suite must give everything it starts a throwaway home folder. `players list` and the hub's queue replay list folders under the real one.
- Node resets inherited ignored signals when it starts, so `nohup` does not protect a Node process from SIGHUP. Probe the platform before accepting a review claim about it.
- After a child is reaped its process group ID can go to other processes. Stop signalling the group once it is gone, and give what a launcher started the same grace period as the launcher.
- A PID means nothing on another computer or in another container. Record where it is valid before checking whether it is alive.
- The age of a lock is not proof that its holder ended. Clear a lock only on a record that names a dead process on this computer, read its token again right before removing it, and release only your own.
- Check how a failed turn ends before asserting an exit code. A turn that fails once an answer stands stops early with exit 0.
- Do not judge liveness or age across processes by the wall clock. The remote suite moves the clock, and a boot time worked out from it made a running bridge look gone. Compare filesystem timestamps from the same folder instead.
- Record an owner in a lock folder. A lock that only exists cannot be told from one whose holder died.
- Stop the process group of a tunnel or CLI, not only the child. A launcher script ends alone and leaves the real client running. A child in its own group no longer gets the terminal's signals, so handle SIGHUP and SIGQUIT as well as SIGINT and SIGTERM.
- Connector run tests share the limit of 20 starts a day. Date finished runs back before adding more starts, or a later start is refused for the wrong reason.
- Arm a fake CLI version failure after connector preflight and only once when testing the failed lookup cache.
- A fake that announces an event from a stream write callback can be killed before the callback runs. Write the marker first, then the line.
- A check that reads a CLI's event stream fails open unless it requires the start-up report, counts every line it could not read and reads the last line without a line ending.
- A POSIX process group outlives its leader. A kill guarded by "the child has not exited" skips whatever the child started, which can also hold the output pipe open. Signal the group whenever the child was started.
- A foreground Funnel leader can exit before its descendants or Serve registration. Signal the POSIX process group and check Serve status after teardown before reporting success.
- A private Windows directory does not guarantee that an existing file inside it has a private DACL.
- A regex alternation repeated with `*` across megabytes overflows the V8 regex stack. Give it a fixed limit or scan with `indexOf`.
- An unbounded name scan such as `\b[\w-]+` in front of a separator is quadratic on long URL-safe base64. Limit the length and start only at the start of a run.
- URL-safe base64 holds every short token prefix somewhere by chance. Anchor key prefixes to the start of a run, and use fixed test noise so a failure can be reproduced.
- Write each redaction rule so a second pass finds nothing. Test that redacting twice equals redacting once and that the second pass counts zero.
- A guard that throws away a redacted result (an ID changed, so keep the original) keeps the credentials too. Protect the one field and redact the rest.
- Narrowing a character class to stop a false positive can leak part of a real value: without `@`, a URL password that holds `@` is cut short. Decide such cases in the replace callback.
- A step that runs after the commit and outside error handling loses the report when it fails. Put it in the transaction or catch it and report it.
- Keep past decisions and their review status. Append changes in scope and keep actionable details of unresolved weaknesses private.
- Check that a performance fixture exercises the intended scanner before using its timing as evidence.
- Exercise quoted commands in ordinary prose as well as quoted client names when changing command-line redaction.
- Check for attached short password options after unwrapping a quoted shell argument. Measure quote-table allocations with a fixture that enters a nested scan.
- When testing incremental persistence, check the saved turn count together with the reply after an abrupt exit.
- Treat OS uptime as optional for process liveness checks. macOS can deny the underlying call in a sandbox.
- Inspect the raw SQLite database bytes only after closing connections in that process. Closing a separate descriptor for the database can release SQLite locks and invalidate a concurrent writer test.
- Pin cloudflared DNS overwrite to false and strip its environment overrides. A default setting should never decide whether setup replaces a record.
- Windows private folders commonly inherit SYSTEM and Administrators access. Exercise those entries when testing profile ACLs.
- Use unlinkSync for dangling symlink fixtures. Recursive forced removal can leave the link in place.
- Pass Claude chat settings by file on Windows because the launcher rejects embedded double quotes.
- Windows ignores POSIX mkdir modes for ACL privacy. Set and verify the ACL before using a profile folder.
- Match login hints by their `Run ` prefix in tests when setup can also print a warning.
- Match Windows credential names case-insensitively after copying the environment, and validate JSONL record types before reading their fields.
- Check manual login hints for the same credential isolation as automatic launches. PowerShell treats curly single quotes as delimiters and environment assignments outlive a script block unless restored.
- When separating account homes, check inherited OAuth credentials as well as API keys in both status and turn launches.
- Keep first-time setup hints distinct from expired sign-in recovery commands for default players.
- When filtering injected context from captured messages, check archived raw JSON as well as searchable text.
- Hub CLI validation errors return exit status 2. Assert the specific stderr message so a fixture proves why the command failed.
- Use the index tokenizer to pick search excerpts. Regex matching can confuse a substring with a token and miss accented text.
- A plain FTS5 table stores a full copy of every indexed value. Use `content=''` when the source text must stay out of the database.
- Compare file timestamps using the same stat mode. Node can round ordinary and BigInt stat timestamps differently.
- Check the hub marker in the shared opener before local commands reach SQLite. The remote opener already checks its own storage role.
- Report loopback bind refusals separately from bridge-handler checks. An in-process check cannot verify the HTTP transport.
- Use path-based permission changes for live SQLite sidecars. Closing another descriptor for the SHM can release SQLite's POSIX locks.
- Forward only the SQLite runtime flag to hub test subprocesses. Forwarding the full Node argument list can replay the test runner’s inline script.
- Node SQLite can truncate TEXT at a NUL when reading it. Read archived content as BLOB and decode it for lossless export.
- Check unchanged capture files explicitly. Node SQLite can bind a zero-length buffer as NULL, so store an empty BLOB explicitly.
- Block network entry points in CLI tests without replacing the exported socket classes Node needs to load TLS.
- Strip file extensions only from file names when classifying private-material names.
- Test both private-material coverage and realistic ordinary prose. Single-word fingerprints can match unrelated contributions.
- Validate digit strings after numeric conversion. A long agreement version can become Infinity and pass a minimum version check.
- For a two-turn chat smoke test, check the reported turn count. A failed review can still leave a first answer and exit 0.
- When changing a prompt marker, check the fake CLIs for code that uses it to distinguish review turns from user replies.
- Git hooks run with GIT_DIR and GIT_INDEX_FILE set. Passing them on to `npm test` lets fixture `git init` commands act on the host repository. The kit strips GIT_* before running checks or reviewers.
- Editing the real `~/.claude/settings.json` changes every running Claude session (it hot-reloads). Use inert marker entries, restore byte for byte, and never put "sandbox off" there.
- The agent kit picks its reviewer from `Co-Authored-By` trailers; this repo forbids them, so the reviewer is set explicitly in `.agentkit/config.json`.
- Two code matches started in the same second collided on the branch name. Anything named from a timestamp needs a uniqueness check.
- Both Claude Code's and Codex's sandboxes allow writes to the system temp folders. Nothing spar relies on for safety may live there.
- Codex may run a probe in its own temp copy with Node's permission flags, which proves nothing about the Codex sandbox. Tell it to run the probe directly in the repo.
- A new test run against old code must fail for the reason it tests, not at an unrelated earlier assertion. Read the failure before calling it proof.
- When a test checks that a filter or hook never runs, the test's own setup git commands (`commit -a`, `add`) can run it. Clear the marker after setup, right before the step under test.
- zsh doesn't word-split `$VAR`, so `G="git -c x"; $G status` runs nothing. Use arrays in bash, or spell the command out, in probe scripts.
- Claude Code silently accepts misspelt settings keys. Prove a setting works by behaviour (a blocked write, a refused command), never by "it was accepted".

- A server started for one launch does not confine a CLI. Check everything else that launch can reach: its file tools and shell, the user's own settings and MCP servers, and its environment.
- Redact the whole text before cutting an excerpt from it. A cut can drop the header or prefix that makes a secret recognisable.
- `node:sqlite` ignores `readOnly` before Node 22.12. Set `PRAGMA query_only = ON` as well and check that it took.
- `node:sqlite` can lack FTS5 (Node 22.13.0). Test for the feature, not the version.
- If a CLI's `--help` cannot be run in a session, treat its flags as unverified and take the fallback that needs none.

- Test value-based redaction in the process that returns archive text. A filtered child environment can omit credentials the parent knows.
- Give each Windows recall launch a fresh MCP config so it always carries that launch's project and redaction arguments.
- Record follow-up decisions in a new entry. Edit an earlier entry only to remove an exploitable detail. Record verification gaps publicly and exploitable unfixed weaknesses privately.
- Preserve prior probe evidence on launcher and storage errors. Revoke a pass after a completed negative check.
- Pass `--no-web` explicitly when testing an offline chat launch. Chat defaults to web on.
- Keep confirmed lockdown breaches in probe evidence even if the same turn or a later turn fails to finish.
- On agy 1.5.25, strict denies even allow-listed tools, with an exception for `search_web`. Require observed denials in the locked-on probe and record changes in web-off capability separately.
- Keep capability canary observations in the evidence and apply pass criteria to the turns named in the decision.
- Run direct connector refusal fixtures under their fixture HOME so a real probe pass cannot change the result.
- A one-shot signal listener removes itself before its callback runs. Check for other cleanup listeners before that callback can run.
- Node delivers a signal on a later turn of the event loop. Removing the last listener in the same step loses a signal that already arrived.
- An elevated Windows process can create a directory owned by BUILTIN\Administrators. Validate the token and ACL without relying on an ownership rewrite.
- Compare registry modes when diagnosing subprocess failures. The CLI test helper adds `--no-history` by default, so it exercises the temp registry even when in-process registration uses the home registry.
- Preserve known Anthropic token counts across null streaming fields. Require a non-null final output count before settling a reservation.
- Use UTF-8 byte counts with framing overhead for Anthropic budget reservations. Require an injected test key reader before honoring the test endpoint override.

- Connector project discovery must account for history read and run grants independently. Use the bridge’s scoped grant views when listing projects.
- Share connector project resolution with the bridge so permission checks and audit records follow the same name and ID matching rules.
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

- When a migration adds triggers that reference newer columns, remove those triggers in fixtures that intentionally roll a populated schema backwards.

- Pairing proves both public keys in a terminal. An owner-carried group key is a recovery secret, and a shared-folder rename can overwrite a racing publisher.

- Run natural-identity scans on a read transaction and recheck SQLite data_version before applying a sync batch. A read scan inside BEGIN IMMEDIATE can block capture.

- Check usage at the shared turn launch boundary so session retries, connector runs and probe controls all honor the same billing refusal.
- Keep the first lockdown verification error when a simultaneous usage stop prevents a retry. Record the usage warning alongside the lockdown outcome.

- An image turn can need the code mode host while still disabling shell, apps and the local image viewer. Check the exact flags and gate the JSON items before collecting the artifact.

- Codex can load its global AGENTS.md with user config disabled. Use a fresh Codex home for image makers, and check the current CLI’s feature names before relying on disable flags.

- Keep candidate worker output private until promotion, and let only one handoff own recovery when the active worker exits. A newest-file timestamp alone can hide changes to other files.
- Read approval fixture environment variables in the test harness so a source checkout uses native prompts during normal operation.

- Identify Claude API budget players by their player IDs in listing fixtures. Subscription Claude players share their provider label.
- Time broad FTS queries against large stored payloads. Small fixture rows hide database page-read costs.
- On MCP stdin close, stop run waits with the hangup signal so image requests can still finish sending their replies.
- Make stand-ins distinguish a feature enabled by a CLI flag from the same feature explicitly disabled.

- Use the saved connector plan to identify how a player joined. The owner can change the always-player setting after planning.

- Give the POSIX connector supervisor the run lease deadline. It can stop its player while the owner process is suspended.

- Classify player failures at the player call so prompt and other internal errors keep their own status.
- Give a CLI a private copy of a sign-in file when it can write to that file. A writable symlink lets in-place changes bypass refresh validation.
- Bind a Gemini refresh to the saved refresh token. Treat candidate expiry as a validity bound and compare the saved digest even with a profile lease.

- Bound prompt fields before serializing JSON, and measure the prepared prompt after adding evidence and provider instructions. A player with no later scheduled turn still has a current reply.

- Page connector replies before the bridge encodes them. Test escaped text and a surrogate pair at the page boundary.

- Classify Codex error items before generic failed statuses. An error item can carry both a message and a failure status.

- Page connector events by their sequence and include the escaped metadata when budgeting reply text. Store structured tool failures on the attempt that reported them so retries keep separate counts.

- When an opener gains a position line, update stand-ins that use the task text to find their fixture files.

- Keep zero-wait starts synchronous for existing callers. Background the promise returned by a start with a wait.
- A heartbeat counter counts notifications. Keep the turn limit in display text.
- When a worker suppresses a reply, it must still tell the MCP front that the request settled. Test cancellation around a real worker swap.
- Check whole clauses for recall opt-outs before applying the deep steering window. Count FTS postings by term to avoid a fresh index lookup for every candidate.

- Exercise the actual start-time sign-in check before listing players. A warmed cache can hide a missing refusal reason or an invalid alternative.

- When reducing a reply page for the bridge response limit, keep its original continuation offset if the page already fits.

- Chat clients may supply a wait maximum on their own. Use a separate explicit opt-out for whole-run waits.

- A simulated Keychain still writes to the host filesystem. Keep Windows publication on its native path so it skips the POSIX directory flush. Use an always-expired deadline to stop after one batch when testing partial rotation.

- Keep the reload handoff deadline separate from worker shutdown so swapping new requests never cancels work the old worker still owns.
- Record when spar initiates a worker stop before sending IPC so its disconnect can be distinguished from a self-disconnect.
- When removing recall length caps, preserve the line structure of record labels and the full body of each selected record.

- If every sampled redaction boundary fails, hold the remaining text for a bounded whole-string scan or refuse it. An unchecked cutoff can expose credential fragments.
- Carry the reserved ledger's label into the pre-send budget check so expiry errors identify the ledger even after its lock is released.

- Apply auto-pick when selecting an unnamed key. Budget edits and pinned continuations use the key they already identify.

- Capture provider requests before extracting transport. Check cancellation accounting separately from clean EOF with final usage.

- Persist paid key IDs from plan through execution and recheck by ID before reserving. Match complete admin requests, and scan tasks and player selectors independently for credentials.

- Match chat budget deadlines against a closed vocabulary, and resolve calendar dates from the host local day before formatting them.

- Price Responses API reasoning tokens inside the reported output count, and keep the reservation when the response reports an unexpected service tier or a contradictory terminal error.

- When a Windows ACL fixture changes its fake permissions, update the directory change time so the cache sees the metadata change an NTFS ACL edit would cause.

- A remote worker version can advance while OAuth routes still serve old code from the front. Verify discovery and registration after an installed update as well as the tool version.
- When a live OAuth update changes what client records can contain, test the next request against a front that started with the old storage validator.
- Allowlist OAuth form field names in refusal logs because arbitrary keys can carry credentials too.
- Keep remote permissions and sync identities separate from the app name shown in chat history.
- Treat Remote as provisional when a connector identifies itself. Synced hubs can have different account IDs for the same connection.
- Chat apps can reuse an unfinished registration hours later. Test the age of the registration and the age of the approval request separately.
- Initialize the Chats project before testing automatic grants in a fresh hub. Set SPAR_HUB_DIR for isolated CLI tests.

- A web-on probe needs a completed search event. A normal reply alone can hide a disabled Codex search host.

- The full connector tool descriptions are part of the machine-prefix snapshot in test/hub.js. Check the description change before updating its digest.
- Check a short wait in a real terminal with NO_COLOR. A step change can disappear between animation frames unless the terminal refreshes immediately.
- Check a stale ticket against its filename and recheck the token before removal. If ownership changes, keep waiting.
- Check the player ID type before using string methods in run status. A malformed progress label must leave the status readable.
- Keep planner and match fixtures in a separate hub when later replay checks depend on an exact account and match count.
- Check cloud calls on refusal paths and before roster selection. Even a list of alternatives can start a CLI probe. Redact recalled credentials before saving the prompt as well as before sending it.
- Check who actually replied in a multi-turn fixture. A requested turn limit can hide a match that stopped after the first draft.

- Test path redaction with the same folder after `./`, `../`, a directory, a flag and `...`. Only the last two can introduce glued absolute paths.
- Check a durable stop before launcher maintenance. A broken launcher can otherwise add a warning to the one-line refusal.

- Check all history readers, including resume attachments, and keep sync provenance across later match revisions. Test upgrades with realistic row counts before making them automatic.
- On macOS, libc's kill(-1) is the POSIX form and also signals the caller. A launcher that stops its uid's processes with it kills itself. Test the signal step itself (a harmless signal in a sandbox), not only the code around it, when the real step can't run in the test build.
- A busy Mac can take over three seconds to run agy --version. Test slow replies and timeouts separately from unreadable output.
- An in-place CLI rewrite can leave the size, mtime and ctime unchanged within one clock tick. Read the version fresh for every lockdown decision and probe. Cache only successful reads for display or records.
- Count committed sync batches because a finished apply can still roll back. Hold a test stream at the expected event instead of racing two timers.
- Test sync rollback and partial progress separately. Force a row budget and check the saved offset, allow real watchdogs time for gated child processes, and wait for stream closure before reuse.
- A hub can migrate while a connector waits for a player. Test a write prepared before migration and executed after it. Checking only when opening the hub or receiving the call misses that race.
- A changed install stamp does not guarantee a swap. Test a schema upgrade with a run held open and check the new worker answers before releasing the run.
- SQLite TEMP triggers belong to the connection. Give each sign-in handler its own connection so a new handler cannot change the guard on an old prepared write.

- `-c features.X=false` did not remove the shell tool from `codex exec`. Use `exec --disable` for both shell tools and `-c skills.include_instructions=false` to prevent skill reads.
- Check both top-level and nested Codex tool calls with web on and off. A disabled host alone does not prove a tool is absent.
- A host-disabled diagnostic covers one exec call. Match refusals by call id or stream order and never count the same refusal twice across stdout and stderr.

- Keep applied settlement IDs for the full replay history. A rolling list lets old log entries charge the ledger again.
- A spend log error in a finally block can replace a paid reply. Report the missing entry separately from settlement.
- Git stores only the executable distinction for regular files. Check filesystem special bits separately and use `git ls-files -v -s` for assume-unchanged and skip-worktree flags.
- Five-minute reset drift can overlap across three readings. Keep candidates near the furthest reset so merging in a different order cannot lose the eventual winner.
- A run with one named player always answers once. Use two players and count the closing turn when testing fast mode.
- Track which seats the caller named. When a roster shrinks to one player, test with history on so metadata cannot target a missing second seat.
- Order usage events within their own account. One player ID can hold two subscriptions, and a good reading of one must never clear or replace what is known of the other.
- Keep owner settings separate from usage readings. Check which players can be suggested separately from which can start automatically.
- Check named seats for sign-in and usage limits before counting workers. Keep the list of available players separate from the players spar may start automatically.
- Test swapped defaults and both Claude authentication methods in fresh processes. Code matches strip shell keys even when chat can keep them.
- Revoke a probe pass at detection, before scanning for other effects, cleaning up or awaiting another check.
- Count committed starts per connector account. Commit guard events before throwing a refusal so the start transaction cannot roll back the audit record.
- Check full slots and repeated tasks before recording a burst pause. Test the deadline with a controlled clock through each shared adapter.
- A pseudo-terminal can have both TTY flags set inside an AI session. Check session markers for guard edits.
- Check SQLite query plans on large histories. Selecting only IDs from a view can still scan every message body page.
- Preserve the reason for a player lookup failure. A folder privacy refusal does not tell you whether the account exists.
- Open scoped output streams before registering stop handlers. On macOS a first access after terminal hangup can block even the cleanup timer.

A sync version can also describe a local publication. Check origin and actual writes before treating a saved app message as incoming.

- Count injected database errors at the throw site and assert the count. A SQL alias change can silently disable a test fixture.
- Test late files with both fresh and retained grants. Confirm that the parent message stays held in both cases.
- Check project resume with a held chat checkpoint and an approved project checkpoint. A held notice can prevent fallback.
- Force equal checkpoint timestamps in recall tests. Random IDs cannot determine which save came last.

- A released match prompt can cache the full reply and its model. Check the reader against the underlying rows before using any whole-match cache.
- Compare the project and grant recipients at release confirmation. Conversation moves need no trigger or change to saved approvals.

- Check the raw turn cache against its prompts and replies. File copies have separate visibility rules.
- Test sync with zero readable messages and send an edited outcome back to the original hub. A reduced header cannot supply the original timeline.
- Match injected run reads by table and both ID filters. Selected columns and joins can change without changing which run is read.

- Test history upgrades with missing capture IDs and overlapping checkpoint and conversation IDs. Keep positional writes from older versions working.
- Test billing errors with a short stderr label alongside structured stdout and with short credentials embedded in prose.
- Header continuations can survive line-based credential filters. Use fixed errors and keep raw Cursor diagnostics private.
- A keychain file named login.keychain-db is special on macOS: its password is checked against the person's real login, even in another folder. Use another name for any keychain spar or a test makes.
- `security` reads the default keychain from $HOME/Library/Preferences/com.apple.security.plist. DefaultKeychain there is an array with one entry, not a dictionary. In a sandbox, keychain writes also need the security.mac.sandbox.sentinel sysctl.
- On macOS, a localhost deny beside a broad port 443 allow still let connections through. Allow one proxy port and test loopback, interface and outside addresses for permission errors.
- Cursor keeps HTTP/1 connections open and resets established tunnels during successful turns. Track connection setup separately and check the turn outcome before reporting a network failure.
- A process killed with SIGKILL cannot run cleanup. Persist withdrawal before the first probe check and test it from a surviving process.
- Test bounded SQLite reads with statement iteration hidden and optional indexes absent. A supported hub may have neither.
- Count delivery witnesses before whole-chat fallback. One per imported path can exhaust the lock budget even when only a few paths decide the answer.
- A message can contribute only to a count. Test its withdrawal separately from the messages that prove dates and paths.
