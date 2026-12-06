# Progress (for resuming)

## Done

- Added the Claude API promo player for terminal chat matches with call-time key lookup, serialized reservations, expiry and a private spend log. Six focused checks passed with a stubbed transport, including the CLI report. The HTTP fixture could not bind to loopback (EPERM). Full npm test stopped at the two existing OpenRouter audit checks after 117 passes. Live Anthropic verification and Claude review are pending.

- Issue #63 round 3 tests Gemini auth diagnostics and reply text in the final stdout fragment, restores stderr auth coverage alongside confirmed breaches, and checks the exact private connector refusal for each platform. The existing final-fragment handling passed the new tests. Disabling its auth watcher in a temporary copy reproduced the missing sign-in error. The focused probe and private remote suites passed with stand-ins. The full suite hit two OpenRouter audit failures reproduced on the starting revision. Loopback binds and Git staging were denied. Claude's review and live agy verification are pending.

- Issue #63 round 2 keeps separate Gemini retry evidence summaries, preserves lockdown and timeout errors, and reports deduplicated refresh warnings with run notices. The focused probe and MCP suites passed with stand-ins, and the new timeout flag assertion failed on the starting code. Doctor output was checked with stand-ins. Both revisions reached 117 passing checks in `npm test` before the same two OpenRouter fixture failures. The sandbox denied loopback binds and the Git index lock. Live agy and Claude's independent review are pending.

- Issue #63 adds Gemini token-refresh warnings to replies and phone run results, sign-in recovery for authentication failures, a single retry for an otherwise clean locked check missing tool denials, and matching doctor and stale-pass guidance. The stand-in probe and MCP suites passed. Refresh, authentication and retry regressions failed against the corresponding starting code. The full suite reached 117 passing checks before the same two OpenRouter audit failures on both revisions. This sandbox returns EPERM for loopback binds. Live agy checks and Claude's review are pending. The sandbox denied creation of the Git index lock.
- Issue #59 round 2: Windows doctor resolves both Node paths before comparing them case-insensitively. All nine focused Windows launcher checks passed on macOS, and the same-file regression reproduced the false warning before the fix. The full suite reached 117 passing checks before the two known OpenRouter fixture failures. A loopback bind returned EPERM, and the sandbox denied Git staging. Real Windows verification and Claude's review are pending.

- Issue #59 follow-up: Windows doctor reports its Node version and path and warns when a Node-script npm shim has a sibling node.exe. The simulated-Windows regression failed before the change and passed afterward. The Windows launcher suite passed and the output was checked with and without color. The full suite reached 117 passing checks before the same two OpenRouter failures on both runs. Loopback binds returned EPERM. Git staging was denied. A real Windows run and Claude's review are pending.

- Applied the second Gemini re-entry review. Connector sign-in validates the token without creating directories. Tool attempts use agy's step index when available, and process failures take priority over unresolved attempts. Either locked probe turn can invalidate the pass on confirmed restricted activity. Gemini rejects web-off turns before launch, and MCP consult and result responses include the search notice. The focused probe and MCP connector suites passed with stand-in CLIs. The missing-token status and web-off search-error checks failed on the starting code. Selectively undoing the pending-call, timeout, canary and launch fixes failed their regressions. The full suite reached 117 passing checks before the same two OpenRouter fixture failures on both revisions. Loopback binds return EPERM here. The owner will run the full suite and live checks on the Mac. Git staging was blocked by the sandbox, leaving the changes in the working tree for Claude’s review.

- Applied Fable's Gemini web decision (#37) to recipe `gemini-reentry-22`. Plans require web on, and only exact `search_web` success is allowed. The locked-on probe requires file and command denials and no loopback or MCP activity. A separate canary records web-off capability and any breach evidence. A review regression verifies that the canary leaves the locked-on verdict in effect. The maintainer's agy 1.5.25 re-probe showed strict denies every tool except `search_web`, including allow-listed tools. No live agy turns were run during this change. The focused probe and isolated connector suites passed. The new search-success assertion failed on the starting code. The full suite reached 117 passing checks before two OpenRouter fixture failures. A direct loopback bind returned EPERM.

- Implemented Gemini connector re-entry (#37) with breach handling (#57). Stand-ins cover strict arguments, permission denials, successful and failed tools, pending tools, timeout, temporary HOME cleanup, exact-version gating, Windows refusal and probe pass updates. Before merge, the maintainer runs the live Mac probe and a connector turn. The focused probe and connector suites passed. The new tool-only timeout regression reported NOT TESTED before the fix and FAIL afterward. `npm test` reached 117 passing checks before two OpenRouter audit failures, also reproduced on the starting commit. A loopback bind returned EPERM. The checkout contains stand-in event shapes but no raw agy probe streams. The Git index is read-only in this session, so the changes are in the working tree for Claude's review.

- Raised the private remote test spawn timeout to 60 s after three `--session` child runs took 12.5 to 13.2 s on the office Windows PC (Node 22.18.0, Defender real-time protection on). The file passed in 62.8 s with a 120 s spawn timeout.

- On 2026-12-05, the maintainer's Mac probe with agy 1.5.25 reported NOT TESTED because strict permissions denied the control tools. Removing strict permissions from the controls produced PASS. Both controls exited normally. The network control had one loopback hit and an MCP marker. Both locked turns had zero loopback hits and no MCP marker. The token link stayed intact and no Gemini pass was recorded.
  The new stand-in check failed before the fix and passed afterward. `npm test` passed 249 checks on the Mac.

- PR 29 follow-up: simulated Windows checks for native-only connector launches (`nativeWindows`) and shell-free `cliVersion`. The Windows CI step installs the real CLI packages with `--ignore-scripts`. The real-package CI step still needs a Windows run.

- Windows player launches no longer use `cmd.exe` (decision 37). A `.exe` starts directly. An npm `.cmd` shim is read: a Node script starts with `process.execPath`, and a native `.exe` inside its package folder (including Claude Code 2.1.300's `claude.exe` shim) starts directly. Anything else is refused. The fake `.cmd` CLIs in `test/fakes/bin` are real npm-style shims, so Windows CI goes through the new path. Checks in `test/windows-launch.js` cover the classic, intermediate, current and package `.exe` shim layouts (including the exact Claude Code 2.1.300 fixture), spaces, path hardening, quoted `PATH` lookup, that no launch sets `shell`, case-insensitive key and loader stripping, task text with `%`, `&`, `|`, `^`, quotes and spaces arriving unchanged, and follow-up fixes for `doctor`, `players list` and `runMatch`. A spawn/exec/shell audit of all 33 files in `lib/` and `bin/` confirmed zero `shell: true` uses and all player launches routed through `runCli`. Windows CI (`.github/workflows/ci.yml` + `test/npm-shim-ci.js`) checks shims generated by real npm for local packages and for `@anthropic-ai/claude-code` and `@openai/codex`. `npm test` passed 250 checks on the Mac after merging main (105c0c9). **Still needs a green Windows CI run and a run on a real Windows PC** (the real `agy` on one PC is a WinGet `.exe` link, started directly).

- Addressed the third Gemini probe review. Confirmed breaches stay failed through turn errors, replaced token-link parents are reported, and stale-lock recovery verifies the opened file beneath a validated spar data directory. The focused stand-in suite passed, with Windows refusal checked through a platform override. The breach-plus-timeout regression failed on the starting code. The full suite reached 117 passing checks and stopped on the two existing OpenRouter audit failures. A direct loopback bind returned EPERM.

- Addressed the second Gemini probe review. The probe validates the full token directory chain, refuses Windows, isolates child settings, and reports interrupted turns as NOT TESTED. Stale-lock recovery is serialized and requires a dead local owner. Stand-in regressions pass, and the Windows refusal regression failed against the starting code. Live agy verification is pending. The full suite hits the same two OpenRouter audit failures reproduced on the starting commit, and a direct loopback bind returns EPERM. The sandbox denied creation of the Git index lock.

- Gemini's record-only lockdown probe uses a spar-owned file sign-in under spar's data directory (`~/.spar`). Stand-in checks passed for token validation, locking, fixture isolation, rejected controls, link replacement and cleanup. The missing-token regression fails on the starting code. A separate regression verifies that an overridden `HOME` prints a quoted absolute sign-in path. A signed-in live probe is pending because this sandbox denies loopback binds. The full suite hit the two OpenRouter audit failures already noted below.

- Issue #51 second follow-up makes run grant scope explicit and tests that the existing bridge operation lock protects OAuth replacement from racing with local approval. The private remote suite passed all 12 checks, including malformed timestamps and all four cleanup cases in both private scopes. The omitted-scope regression failed on the starting code. `npm test` passed 117 checks before the same two OpenRouter fixture failures recorded below. A direct loopback bind returned EPERM. Git staging was denied, so the changes are in the working tree. Claude review follows the authoring turn.

- Fixed the issue #51 review findings. Private approval checks the configured project and registration age. Denial, replacement and registration expiry clear pre-approval run and history grants. The focused private remote suite passed 11 checks, and a synthetic bridge stand-in refused both grant flags. The new denial and registration expiry regressions each failed on the starting code. `npm test` reached 117 passing checks before the two OpenRouter audit fixtures failed on both the starting commit and the fix. A direct loopback bind returned EPERM. Claude review and live web connector verification are pending. Git staging failed because the sandbox denied the index lock.

- Issue #48 review follow-up: connector fixtures backdate completed runs before later limit checks, assert both web-mode disclosures, compare the saved second prompt to the CLI input and verify that the version is read again after a one-time failure (Fable review removed the cache). The connector fixture suite and both web-on chat persona checks passed with stand-in CLIs. Disabling failed-version caching in a temporary copy made the second consult report a version and fail the new assertion. The sandbox still refuses loopback binds needed by the two OpenRouter audit checks. Claude's review is pending.

- Issues #48 and #47: connector run records and previews use the prompt sent by spar, including Claude’s offline plain-text instruction. Claude and Codex chat personas describe the lack of web access when it is off. Connector player versions are read from the pinned executable on every run. The connector fixtures and offline chat smoke test passed with stand-in CLIs. This sandbox refused loopback binds needed by two OpenRouter audit checks and denied writing the Git index. Live provider turns and Claude’s independent review are pending.

- Updated Gemini's connector refusal to match the documented web search and tool checker limitations. Issue #49. The focused connector suite passed. `npm test` stopped at the same two OpenRouter audit failures reproduced on the starting commit. This sandbox denied the loopback bind.

- Mac probes on this branch: Claude 2.1.334 PASS, Codex 0.173.0-alpha.4.1 PASS with auth unchanged, Gemini agy 1.5.24 INCONCLUSIVE, no run exited normally (controls included), stays refused. Full suite: 246 pass after merging main.

- Implemented Fable’s probe control and Claude runaway-text guard. The focused connector and probe suites passed, including both text limits, no retry, ordinary replies, invalid controls and the auth file checks. The guarded probe regression fails on the starting code.
- (Superseded by the Mac probe results above.) Live Claude and Codex probes stopped at the sandbox’s loopback bind refusal. The starting commit and this change both hit the two OpenRouter audit failures in the full suite. The requested branch shares the current checkout’s starting commit, but the sandbox denied the switch and leaves the diff for Claude’s review.

- Pinned Claude's permission mode to `dontAsk` in plain, recall and connector chat. Focused fake CLI launch checks passed for both plain-chat web settings, recall, connectors and code mode. The installed Claude help lists `dontAsk`. Live managed-policy behavior and Claude's review are pending. The full suite still hits the same two OpenRouter audit failures reproduced on the starting commit, and this sandbox refuses loopback binds.

- Added Codex and Gemini connector recipes, checked replies and synthetic file, instruction, MCP and loopback probes. Decision 38 records the observed web, instruction and MCP limits and the use of a temporary Gemini probe home.
- The focused connector and probe checks passed, including the supplied locked and control samples. Two-turn chat and code smoke tests passed with stand-ins. A clean copy of the starting commit reproduced the two OpenRouter audit failures seen in `npm test`. This sandbox blocked both live probes at the loopback bind.
- Claude's independent review, live probe turns, Windows and Node 18 checks are pending for the new recipes. The sandbox denied creation of `.git/index.lock`, leaving the changes in the working tree.

- Implemented connector lockdown decision 38. The checker logs discarded events by kind, retries an unverified turn once and still stops the process group on a breach. Claude has a local probe and version warning, with recipe slots for Codex and Gemini. Private runs use project-scoped run grants. Plain Claude chat launches use a restricted tool list and skip user settings and MCP servers.
- The focused connector, probe and private remote fixtures passed 31 checks. Two-turn chat and code smoke tests passed with stand-ins. `npm test` reached 117 passing checks and then reported the same two OpenRouter fixture failures as a clean copy of the starting commit. A direct loopback bind returned `EPERM`.
- Claude fixed the plain-chat argument expectation in the recall suite and preserved prior passes when evidence writing fails. The follow-up also preserves prior passes on launcher errors and reports an incomplete probe. Its new regression failed before the fix and passed after it. The probe, recall hardening, connector runs and private remote suites passed 41 checks in total.
- Live probe turns, Windows and Node 18 are pending. Git metadata is read-only in this session. The branch switch and separate chat commit remain pending.

- Merged origin/main (in-chat connector runs, player recall) into the credential redaction branch. Match records, import and capture use `lib/hub/redact.js`, which now also keeps the recalled project ID, drops file copies whose text holds a credential and recognizes spar's connector tokens. Recall keeps its own redaction of the text it returns. An imported spar file copy whose text holds a credential is not stored, because its bytes must match their checksum. Neither side added a schema migration, so the schema stays at 5. `npm test` passed all 234 checks. The merge is unstaged.

- History import and session capture redact recognized credentials before storage and indexing. The cleanup command backs up an existing hub, replaces credentials and rebuilds the indexes in one transaction, then compacts the database. Regression tests cover explicit passwords, credential headers, short password options, environment metadata, UTF-16 attachments, PowerShell environment tables and existing backup warnings. The re-review adds checks for bare password code, credential identifiers, environment metadata, quoted MySQL commands and older capture readers. The MySQL scanner handles quoted short password options, case-insensitive client basenames and trailing prose apostrophes. All five single-line 24 MiB timing checks passed under five seconds each. The nested fixture stayed within one quote table.

The full suite ran to completion: `npm test` passed all 164 checks, the 159 from the previous round plus five added in this one. The new quoted `-p`, uppercase `MYSQL.EXE` and nested quote-table checks failed when their fixes were temporarily reverted, and passed once the fixes were restored.

### Not verified

- A real hub and real Claude Code and Codex session files.
- Windows and Node 18. Local checks used Node 25.3.0.
- Independent review of the final edits. Claude Code reported that it was signed out.

## Earlier work

- Resolved the recall and in-chat connector merge in the working tree. Claude connector launches retain the lockdown path and never configure recall MCP tools. Ordinary Claude recall chat launches retain the tool denies and a fresh private Windows MCP config per launch. A direct stand-in check passed with both connector and recall options set, with web off and on. The merge remains unstaged.

- Applied Gemini round 3 to Windows history autocapture. `icacls` gets `/grant:r` before each of the three principals, and the test fake checks that exact argument list. A temporary XML folder that cannot be removed after a successful create no longer fails `on`: removal retries, and `on` reports the folder as `temp_dir_not_removed`. The task name and the action fingerprint both use lower-case paths. The failed-create rollback reads the Description with the same tolerant parse as status. Each fix has a fixture check, and `npm test` passed 161 checks. None of this has run on a real Windows PC.

- Applied Fable round 2 to Windows history autocapture. The task uses one repeating trigger and a SID, and `on` captures in-process after confirming the task is enabled. Status compares the action fingerprint and reports missing launch paths. Doctor flags orphaned tasks for the selected hub. Seven Windows fixture checks passed. The existing cursor regression proves a partial line split inside UTF-8 stays pending, and the connector suite passed the byte-for-byte macOS plist check.

- Resolved the in-chat and main merge. Both POSIX tunnel types use the reviewed process-group shutdown, and Funnel checks Serve status afterward. The new quick-tunnel launcher regression failed before the merge fix and passed afterward. The focused connector and private remote suites passed 18 and 11 checks respectively.

- Refused Claude connector runs on Windows before sign-in or launch and kept the breach checks strict on macOS and Linux. Grant, save, approval and limit checks still run on Windows; checks that start Claude, including cancellation and restart recovery, are skipped there. The simulated Windows refusal failed before the fix and passed afterward. The independent review added named-profile listing and start checks, second-player refusal coverage, and Windows stdio assertions. The focused connector test passed all 18 checks on macOS. npm test passed 124 checks before the sandbox denied the remote loopback bind (EPERM). Windows stdio remains unverified on a Windows host.

- Dealt with the independent review of the nine audit fixes (see "Review of the fixes" in `docs/reviews/api-audit.md`). Seven findings fixed with checks that failed first: remote locks now carry a token and the place their PID is valid, are cleared only for a dead process on this computer, are never taken because of their age, a holder releases only its own lock, and unreadable lock records or unremovable lock folders count as in use; a graceful tunnel stop keeps its 1.5 second grace period and nothing is signalled once the tunnel is gone; three more shapes of a cut-off OpenRouter reply; a source name ending in a separator. Finding 6 (Windows `taskkill` startup errors and exit wait) is fixed with stand-ins. Finding 7 (`nohup`) is not real: Node resets ignored signals at startup. The suite now runs with a throwaway home folder. 127 checks pass. Nothing ran on Windows.

- Quality and security review of `lib/` and `bin/`, written up in `docs/reviews/api-audit.md`. Fixed nine bugs, each with a check in `test/audit.js` that failed before its fix: tunnel clients left running behind a launcher script (the Funnel after setup), tunnels outliving spar, private mode ignoring a closed terminal, remote locks without an owner, `--no-history` matches leaving agent CLIs running, a stale bridge PID belonging to another account breaking remote commands, prompts at the end of input, OpenRouter errors in the middle of a reply, and local folder paths sent to the connector. 117 checks pass. The tunnel process checks use a stand-in launcher on POSIX. Nothing ran on Windows or against the real Tailscale, cloudflared or provider CLIs.

- Fixed the second in-chat review (DECISIONS 28). The connector check on Claude Code fails closed: no valid start-up report, unreadable output, a stray tool result and a breach on an unterminated last line all end the run with `tool_lockdown`, and the stop reaches the whole process group after its leader has exited. Also fixed: breach recorded through a cancel or a failed turn write, masked database errors on the quick tunnel, the app chat storage limit, reset removing a setup made meanwhile, the launch agent file of a loaded agent, tunnel start-up errors, web for capped API players, zero-row match pages and rolled-back saves. Every new check was seen failing against the old code before its fix, except the OpenRouter web plugin check and the refusal lookup, which were fixed alongside others. Not changed: `ended()` already matches Node's documented `pid` of `undefined` for a child that never started. No real Claude Code probe was run.

- Fixed the in-chat review findings (DECISIONS 26 and 27). Connector runs start Claude Code only, with no tools, MCP servers, skills or settings and with web search as the only web tool. Codex and Gemini are refused there because their lockdown could not be proven. spar checks the tools Claude Code reports and discards a turn that breaks the list. The quick tunnel masks internal errors, the save tool needs its grant, file text stays out of remote reads, and the run slot, launch agent, quick tunnel start, paging and reset fixes each have a regression test. Only `claude --help` could be run in the authoring session: `codex --help`, `agy --help` and a real Claude probe turn were not permitted, so the Claude lockdown has no live confirmation yet. `npm test` passed 120 checks on macOS. The new checks were not run against the old code, because that needs a git command that writes.

- Added in-chat MCP debates and consultations over local stdio and runs-only quick tunnels. Local OAuth approval and per-connection project grants control access. The ledger records outgoing prompts and untrusted quoted replies. The owner can pause, require per-plan approval and audit each run. Capped OpenRouter players require explicit owner opt-in, a pinned provider and an upstream-capped key.
- Added separately granted chat saves, macOS launchd capture, local artifact provenance and copies, hub size reporting and paginated list totals. Funnel teardown signals the foreground process group and checks that its routes are gone.

- Added player recall with a redacted brief for both players and project-scoped search for Claude Code in chat matches. All players need a grant and the match is filed under the recalled project. Search now redacts credential values known to the match using private, temporary fingerprints. Claude recall launches explicitly deny more file and agent tools and keep WebSearch as the only built-in web tool. Stand-in tests cover stripped credentials, the tool restrictions, and Windows empty-argument quoting. The second review added a fresh private Windows MCP config per Claude launch and put fingerprints in the private lookup-log directory. The final review fixed repeated URL scheme scans while preserving credential removal for long schemes.

- Added Tailscale Funnel for private remote connectors and explicit all-project scope with a separate global history grant. Fake CLI checks cover prerequisites, conflicting routes, OAuth, grants, doctor, watch and foreground cleanup. No Tailscale CLI is installed here for a live check. Independent Claude review was incomplete because the CLI was signed out.

- Added Gemini chat matches through Antigravity CLI, with streamed prompts, sign-in checks, denial recovery and match history. Code matches refuse Gemini before launching a player. Fake CLI checks cover both sides and ledger metadata. Live Antigravity 1.5.23 status and chat were blocked by the local loopback sandbox. Independent Claude review was incomplete because Claude was signed out.

- Expanded match history redaction to authorization and cookie headers and credential-like structured fields. Windows now verifies existing SQLite and pending files before use. Both new regression checks failed against the old behavior and passed after the fixes. The offline hub passed. Windows ACLs were checked with stand-ins, and independent Claude review was incomplete because the CLI was signed out.

- Addressed five match ledger review findings. Tests cover credential redaction in attachments, replies, SQLite, FTS and pending snapshots, Windows ACL creation and refusal, single warnings, turn counts after abrupt exit, recorder failure isolation and unsafe code-mode destinations.

- Match history Parts A and B use schema 5. The owner can list and inspect matches, record code branch outcomes, and confirm deletion. Search and MCP apply project grants, including the dedicated unfiled project. Completed attempts persist incrementally and abrupt exits recover as interrupted. Synthetic checks cover Git commits, provider provenance, active and killed writers, pending replay, owner commands and the grant boundary. Claude review follows this authoring turn.

- Windows named profiles accept inherited ACLs limited to the current user, SYSTEM and Administrators. New folders grant the same three principals with inheritance disabled. The inherited ACL regression failed before the fix and passed afterward. The real Windows CI run and Claude review remain pending.

- Finished the last named-profile fix round: added `CODEX_PROFILE_VARS` in `lib/run.js` and stripped it on named Codex launches, sign-in checks and printed login hints (case-insensitively on Windows, leaving default `codex` players unchanged); closed `codexUsage` file descriptors in a `finally` block if anything throws before `createReadStream` takes ownership; and documented the local OS user / extended ACL scope limit in `docs/DECISIONS.md`. Both regressions reproduced before their fixes. `npm test` passed 76 checks before the sandbox blocked the remote loopback connect (`EPERM`). Live Windows and provider sign-ins remain unverified.

- Finished the named-profile review fixes for Claude provider routing and credential denies, Codex auth file types, registry listing and Windows ACLs. The mixed-case routing regression failed before the fix. Profile checks pass, including exact code-mode arguments. The suite reaches the sandbox-blocked remote loopback listener after 76 checks. Live sign-ins, Claude tool enforcement and Windows remain unverified. Claude review follows.

- Windows named profiles now use an explicit private ACL for the profile registry and account folders. Setup and sign-in recovery hints identify PowerShell. The stubbed Windows regression failed before the fix and passed afterward. npm test passed 75 checks before the sandbox denied the remote loopback bind. Live Windows and PowerShell remain unverified. Claude review follows.

- Hardened named profile launches in chat and code matches. Added Claude credential-path tool denials, keyring-first Codex setup, provider environment filtering, Windows config variable cleanup and validated, pinned profile paths. The installed Codex accepted the storage flag but the authoring session has no default keychain. Live provider sign-ins and Claude file-tool enforcement remain unverified. npm test passed 75 checks before the remote loopback bind failed. Claude review follows.

- Fixed three profile re-review findings. Windows launch environments strip credentials regardless of case, Claude login hints clear both inherited Anthropic credentials, and Codex usage survives non-object session records. All three regressions reproduced before their fixes. Focused tests and a POSIX login-hint run with a stand-in passed. Live PowerShell and provider sign-ins remain unverified. Claude review follows.

- Fixed named-player review findings for PowerShell quoting and environment restoration, Claude login token isolation, shell API-key refusal, and POSIX directory ownership and permissions. Regression checks cover all five findings. PowerShell command generation was checked with a synthetic home. Live PowerShell and real provider sign-ins remain unverified.

- Finished Claude Code and Codex profiles, including separate sign-in folders, scoped login hints, per-profile Claude policy checks and local Codex usage in `players list`. Fake-CLI coverage includes account isolation and exact code-mode arguments. The profile tests pass. The full suite stops at the remote loopback listener because this sandbox denies TCP binds. Claude’s review fixed provider animations, restored default chat credential handling and found a shell OAuth token that could override profile sign-in. Both named Claude launches and code matches now strip that token. Real profile sign-ins and Windows shell commands still need verification.

- Added local Codex capture with shared grant checks and byte cursors. Synthetic fixtures cover replay, privacy filtering and tool placeholders. Claude’s review added context and fork handling. Follow-up verification covered mixed messages and omission of their raw JSON.
- Added guided private remote setup, activation for one owner-selected project, watch, doctor and confirmed reset. Cloudflared and HTTP fakes exercise the lifecycle, owner approval, grants and audit. Claude review improved login and first-run handling. Setup now also stops when cloudflared reports a different DNS name.

- Added shared project folders, scans, and grant-scoped file list, search and verified reads. Hub schema 4 upgrades populated v3 databases with a private backup. The persistent file index is contentless, and excerpts use the same tokenizer on verified originals.

- Moved remote approval to the local CLI, tightened Origin and Host checks, and compare OAuth digests in constant time. Project grants now carry named read and checkpoint permissions, and clients can read immutable checkpoint history. Claude review follows.

- Fixed remote review findings for per-request owner approval, consumption before writes, hub separation, stop locking and display sanitization. Added invalid JSON-RPC ID coverage. Claude review follows.

- Added the opt-in synthetic remote MCP connector, OAuth and owner CLI. See docs/REMOTE.md. Claude review followed that authoring turn.

- Completed the continuity hub pre-merge checks. Canonical import streams and hashes input, historical migrations have private backups and rollback tests, and the owner CLI can compact the hub. Claude review follows.

- Hardened the local continuity hub with schema v3, WAL, branch views, owner maintenance, canonical export and restore, and MCP grant tests. Claude reviews this authoring turn next. Remote MCP is the next P0 for continuity.

- Added the local stdio MCP server with grant-scoped continuity tools and synthetic end-to-end tests. Connection instructions are in `docs/HUB.md`. Claude review follows this authoring turn.
- Local Claude Code session capture with schema v2, saved project mappings and resumable file reads. Synthetic CLI fixtures cover replay and isolation. Claude review follows this authoring turn.

- **Task 2.3:** Local SQLite hub with canonical JSON Lines import, grant-scoped search, checkpoints and bounded resume. Format and commands are in `docs/HUB.md`. Claude review follows this authoring turn.

- **Task 1.6:** Code matches refuse `--use-api-keys` and strip known provider credentials before launching either CLI.

## Now

- Task 1.3 replays recorded Claude Code and Codex events in the stand-ins, checks for drift and adds an opt-in two-turn smoke test outside CI.
- Task 1.2 wraps peer output in a single data block on fresh and resumed review turns.
- **Private-material guard** (task 1.5): public CI checks pull requests against a synthetic canary list; the real fingerprint list stays on the maintainer's computer, where the agent kit's pre-commit check scans staged changes. The generator fingerprints names, lines of 3 or more words and runs of 4 to 8 words; short private names go in its terms file. The GitHub job runs once the workflow is on main.

- **Code-mode security fix** (branch `fix/code-mode-sandbox`, draft PR). Frozen scope: Claude Code and Codex run in their OS sandboxes with pinned arguments; spar's own git is hardened (no hooks, no system or global config, config allowlist, Git LFS as the only filter); agents edit the live checkout on a `spar/…` branch with a plain warning first; the report lists attribute rules a turn added before you merge. 25/25 tests; real two-turn matches with Claude Code and Codex pass on macOS.
- **Agent kit** (branch `chore/agent-kit`, draft PR): AGENTS.md, CLAUDE.md, skills, hooks and these docs.

## Done

- Task 1.4 adds contributor agreement v1 and the read-only PR acceptance workflow. Acceptance covers the required version and later safe integer versions. GitHub execution and merge enforcement still need verification.

## Next

1. Read CI on both PRs (Linux, Windows, Node 18, 20, 22) and fix any failures; then the maintainer decides on merging.
2. `spar keep` and `spar undo`: one-command keep and undo after a code match, run through spar's hardened git.
3. `--copy` pilot: an opt-in separate checkout. It becomes the default only if tests run in the copy on at least 8 of 10 real repos (5 Node, 5 Python) and the macOS isolation checks pass.
4. A real git-lfs check on a Mac that has git-lfs installed (the tests use a stand-in).

## Known issues

- `spar hub redact` does not yet scan the `artifact_blobs` table that main added for match file copies. Copies saved by main's code were checked by its older match redactor, not by the stricter hub rules.

- For the recall and connector merge, `npm test` passed 50 checks before two OpenRouter fixture checks failed on the sandbox loopback bind. A separate run of the remaining sections reached 167 distinct passing checks across both runs, including recall and all 18 connector checks, before the remote integration listener also hit `EPERM`. The independent Claude review could not run because Claude Code was signed out.

- Windows autocapture still needs a real PC check for standard-user registration, recurrence after reboot and sign-in, literal paths through Task Scheduler, and console flash with Windows Terminal. `npm test` reached 57 passing checks before two OpenRouter checks failed because the sandbox denied the fixture loopback bind with EPERM. Separate connector, private-remote and non-HTTP remote runs passed 18, 11 and 3 checks. The independent Claude Code review was incomplete because the CLI was signed out.

- In the merge checkout, `npm test` reported 50 passing checks and stopped on two OpenRouter fixture checks because the sandbox denied the loopback bind with EPERM. A separate run of the remaining test sections brought the total to 144 distinct passing checks before the remote integration listener hit the same restriction. The sandbox also denied the Git index write. The independent shutdown review was incomplete because Claude Code was signed out.

- A remote lock left by an earlier version is no longer cleared on its own. The refusal names the folder to delete by hand.

- The Windows path of the tunnel fix (`taskkill /T /F`) is untested.

- Windows player launches without `cmd.exe` (decision 37) still need a green Windows CI run (including the `npm-generated .cmd shims` step for local packages and real `@anthropic-ai/claude-code` and `@openai/codex`) and a run on a real Windows PC. The real `agy` launcher was checked on one Windows PC (a WinGet `.exe` link), but this branch has not run there. Shims made by pnpm, Yarn or Volta, or by an npm release with a different layout, are refused until someone checks one.

- Connector lockdown: no real Claude Code turn has confirmed the pinned connector flags or the shape of its start-up tool report. Run one probe (canary file, MCP tool, loopback URL) and save the raw output before relying on it. If the real CLI lists a tool spar did not expect, or sends no start-up report with `tools` and `mcp_servers` as lists, Claude connector runs stop with `tool_lockdown`. The check detects and stops a breach. It cannot prove the stop lands before a tool acts.
- `spar runs audit` can print a `total` one ahead of the turns it lists while a run is being written.

- In-chat verification covers fake providers, fake quick tunnels and launchd, and a fake Funnel that ignores SIGTERM. The Funnel regression failed before the fix. The full suite reaches the existing real loopback bind, where this sandbox returns EPERM. Live app compatibility, provider tool restrictions, billing, launchd and Tailscale teardown remain unverified. The independent Claude review was incomplete because the CLI was signed out.

- Recall launch behavior remains unverified with real CLIs, including the empty `--setting-sources` value, the added tool denies and MCP tool permissions and events. spar does not inspect managed Claude policy in chat matches. On Windows, whether Claude Code passes `SystemRoot` to the recall server for ACL checks is unverified. The maintainer has not reviewed the choices marked open in decision 29.

- Final recall review verification on Node 25.3.0: the full `npm test` passed 129 checks outside the Codex sandbox (inside it, 122 ran before the sandbox denied the remote loopback listener with `EPERM`). The URL redaction timing check failed before the fix and passed afterward. A second-vendor review approved the final round. Native Windows and Node 18 remain unverified.

- Match history verification reached 93 passing checks before the existing remote loopback bind was denied with EPERM. Windows ACLs were tested with stand-ins. Independent Claude review was incomplete because the CLI was signed out.

- Remote: fake tunnel and HTTP checks pass. The sandbox denies loopback binds with EPERM, so npm test stops at the existing synthetic listener test. The installed cloudflared validates the ingress config. Live Cloudflare, Claude and ChatGPT checks remain pending.

- Task 1.3: 27 checks pass locally; `SPAR_REAL_CLI=1` also passed against the real Claude Code and Codex on macOS.
- Code matches run on macOS only; Linux and Windows are refused until their sandbox checks pass.
- Codex network blocking through spar is unverified: node exits with 139 inside the Codex sandbox before the network probe runs. Direct Codex probes show it blocked.
- Real git-lfs untested (see Next 4).
- spar can't see managed Claude policy delivered from the server on Claude's first run, or managed Codex config.
- Ignored files and nested repos in the live checkout have no backup copy.
- The test suite must run from a checkout outside the system temp folders.
