# Decisions

Short records of choices. Each says what was chosen, why, and who decided.

1. **Subscriptions, not API keys.** spar runs the official Claude Code and Codex CLIs on the person's own sign-in and strips API-key variables. Chat matches can opt in with `--use-api-keys`. Code matches refuse the flag and strip known provider credentials on every launch. (Maintainer.)

2. **No runtime dependencies.** Node built-ins only, Node 18 or later. (Maintainer, CONTRIBUTING.)

3. **Code mode sandbox and git hardening** (Maintainer): each agent's OS sandbox with no network and no `.git` writes, web off unless `--web`, spar's own git without repo hooks and with a config allowlist, one commit per turn on a `spar/…` branch. spar commits with `--no-verify` inside the user's repo on purpose, so the repo's hooks never run.

4. **Measured CLI flag adjustments (1 Dec 2026):** Codex uses `--ignore-user-config` because a `trust_level` override did not stop a trusted repo's `.codex/config.toml`; `--safe-mode` is not added until its interaction with the sandbox settings is tested; Claude gets `--setting-sources ""` (no user, project or local settings).

5. **macOS only for code mode** until each platform's sandbox release check has run.

6. **Submodules are never recorded.** `git add` would otherwise inspect submodule worktrees and run their filters, so spar leaves them out and resets any staged pointer.

7. **Managed Claude policy: refuse when a visible managed source is present, with `--allow-managed-claude`.** A full policy parser would copy Claude Code's merge rules and still miss sources; documenting only would leave common Team and Enterprise setups silently unsafe. Amended 3 Dec 2026: a source that is a regular file whose whole content is an empty JSON object (`{}`, which Claude Code now writes as `remote-settings.json` for ordinary accounts) counts as no policy. It gives the same guarantee as an absent file at check time; the existing limit (a policy can still arrive between the check and Claude's launch) is unchanged. Any other content, folders, symlinks and plists still block.

8. **One vendor authors, the other reviews; at most two disagreement rounds, then both positions to the maintainer.** (Maintainer.)

9. **Security review split (2 Dec 2026).** Codex reviews one named defensive property per pass, with the diff, the relevant code and tests; Claude is an independent second reviewer and does the open-ended adversarial pass; the maintainer does hands-on testing and decides on shipping. A pass a reviewer can't complete is recorded as incomplete, never reworded and retried.

10. **Code mode checkout and git filters (2 Dec 2026).** Agents keep editing the live checkout (so tests run with the setup you already have), with one plain line before the first turn and a README note that ignored files aren't backed up. spar's git keeps system and global git config off, and runs Git LFS through a pinned git-lfs (clean side only, no downloads); any other filter refuses the match. The report lists every attribute rule a turn added, because your own git uses them when you merge. Next: `spar keep` / `spar undo`, then an opt-in `--copy` pilot that becomes the default only on evidence. (Maintainer.)

11. **Continuity hub pre-merge scope (Maintainer, 3 Dec 2026).** Keep SQLite local and lazy-loaded with Node 22.5+, retain Node 18 support for the core CLI, and keep owner maintenance in the CLI. Remote MCP is next, with a principal derived from authenticated credentials.

12. **Remote MCP first slice (Maintainer, 3 Dec 2026).** Default to LOCAL. Explicitly activated SYNTHETIC serves only a separate fictional hub. The first slice refused PRIVATE activation. Guided setup now verifies a locally managed Cloudflare Tunnel with the synthetic hub and requires the owner to select one project before explicit PRIVATE activation. Client grants remain separate from owner selection. (Maintainer, private remote task.)

13. **Synthetic marker provenance and folder swaps (Maintainer, remote review).** A writable marker cannot prove provenance and folders can be swapped between check and open. Both require someone who can already write to the owner's home directory and read the real hub directly.

14. **Owner terminal (Maintainer, remote review).** The terminal shows the request ID and sanitized client name. The owner approves or denies the exact request in the local CLI. The bridge consumes approval once and binds it to the original client, callback and PKCE challenge. An OAuth authorization code in the client's own callback URL is standard. The callback page belongs to the client.

15. **Local CLI errors (Maintainer, remote review).** Local CLI errors may include local paths.

16. **Remote project permissions (Maintainer, pre-merge review).** Project grants give `continuity:read`. Checkpoint grants add `continuity:checkpoint:write` and preserve existing write grant rows. Remote checkpoints are immutable versions and record the acting account. Memory proposals and segment appends are disabled remotely.

17. **Project file confinement (Maintainer).** Node has no openat or RESOLVE_BENEATH, so path checks and the open are not one atomic step. Every read and search excerpt is disclosed only if its bytes match the sha256 recorded at scan, so a swap at read time cannot reveal outside content. The remaining limit is a symlink or folder swap during a scan, which needs a process that can already write inside the owner's registered folder. A registered folder is stored as its resolved real path, following the owner's explicit choice.

18. **Named player sign-ins (Maintainer, 3 Dec 2026).** Named profiles separate accounts for billing and preferences. They are not a security boundary against agents running as the same OS user. Named launches strip known provider credentials and refuse `--use-api-keys`. On POSIX, the current user must own the resolved home, `~/.spar`, `~/.spar/profiles` and the selected profile folder. Group and others cannot write to the home or `~/.spar`, and the profile directories are private. Another local OS user who can change your home folder, its symlinks, or extended ACLs on `~/.spar` (such as macOS ACLs or the Windows NTFS owner) is out of scope: spar checks ownership and mode bits on POSIX and the DACL on Windows, not extended ACLs.

    On Windows, spar disables ACL inheritance on new profile directories and grants full control to the current account, NT AUTHORITY\SYSTEM and BUILTIN\Administrators. The maintainer approved these three trusted principals for Windows profile storage. It requires drive-letter absolute paths for USERPROFILE and SystemRoot and verifies that `~/.spar`, the profile registry and the selected folder each grant access only to those trusted principals and include an effective current-account entry. The verifier recognizes SYSTEM and Administrators by their well-known SIDs or exact qualified English names. Spar checks the DACL only. NTFS ownership and folders pre-created by another local user on a shared machine are outside this check. `spar players add` reuses a pre-existing folder only if it passes the directory and privacy checks, and leaves its ACL alone. This includes a `~/.spar` created earlier by another spar feature with inherited access for the trusted principals. `players list` still shows the built-in players when no profile registry exists. Unrecognized `icacls` output, including localized summaries, causes refusal. Spar tries to remove a newly created folder that fails this check, so a rerun can set the ACL again. Windows profile login hints specify PowerShell.

    Claude chat and code turns deny Read, Glob, Grep, Write and Edit for `~/.spar/profiles`, its contents, `~/.claude/.credentials.json` and `~/.codex/auth.json`. The rules use the `~` spelling and the resolved path when they differ. These rules cover those file tools and paths. They give no guarantee about shell reads (including repo code run by an allowed test command) or other credential paths, such as a default config folder moved with `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. Codex workspace-write permits reads outside the checkout. New Codex profiles request the OS keyring for login, status and turns. This keeps new sign-ins out of `auth.json` when secure storage works. Existing regular `auth.json` files keep file-backed sign-in. Other file types, including symlinks, cause refusal. If Codex reports that secure storage is unavailable, changing the login hint to `cli_auth_credentials_store=file` opts into file storage. Spar warns about same-user reads because it cannot verify keyring availability during setup.

    Named Claude status checks, turns and login hints clear inherited Claude credentials, provider routing and API-key-helper environment overrides. Named Codex status checks, turns and login hints clear inherited Codex credentials and endpoint overrides (`OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, `OPENAI_BASE_URL`, `CODEX_REFRESH_TOKEN_URL_OVERRIDE`, `CODEX_OSS_BASE_URL`), leaving default `codex` players unchanged. PowerShell hints quote single-quote delimiters and restore inherited variables after login.

19. **Match history recording (Maintainer, Part A).** Record matches by default in the local hub. Store match headers in schema 5 and keep player segments and turn messages in the existing conversation tables. Use match-scoped segment IDs so native session capture can coexist with the ledger. Keep native thread and session IDs on attempts. Preserve ledger records in the owner's canonical backup. Use private, destination-scoped JSON Lines files when SQLite is unavailable, including on Node 18. Replay by match ID when the local hub opens. Redact identifiable credential values before persistence; environment values shorter than 8 characters or entirely numeric are not treated as credentials, so token limits and flags cannot corrupt history. Sign-in method stays `unknown` unless the CLI or shell shows it. `--no-history` skips one match, and `--save` prints where the record is stored.

20. **Match history reading and durability (Maintainer, Part B).** Keep schema 5. Create a running header and persist each completed attempt with a fully synchronized SQLite transaction. The private fallback keeps an atomic, synchronized snapshot per destination and match. When the local hub opens, recover pending snapshots and mark abandoned matches interrupted. Live writers are checked by PID and boot time where available. Recovery preserves completed attempts and leaves the time of abrupt termination unknown. File repo matches under a unique exact folder registration and put unfiled matches in the grant-scoped spar matches project. The same grant covers history search and connector list, detail and search. Record invoked and resolved CLI paths plus observed, provider-reported and unknown provenance. The owner records the later branch outcome and confirms deletion explicitly. Spar has no keep or undo commands of its own, so the match report prints the outcome command beside its Git keep and undo hints. Remote match detail omits host data, the repo path, CLI paths and config folders; message text and errors are returned as recorded.

21. **Match history pre-merge fixes (Maintainer).** Redaction is best effort. Apply it to text before SQLite, search indexing or pending JSONL writes, and again when importing older pending snapshots. Previously stored SQLite records retain their original text. Redact Authorization, Cookie and Set-Cookie header values and credential-like strings under sensitive field names. Preserve valid JSON and numeric usage. Windows history uses the profile DACL verifier from decision 18 for storage folders and existing database, WAL, SHM and pending files. Spar refuses to use unverified files and warns once per match on ACL refusal. Code matches refuse hub storage inside the checkout or a temp folder. Count a successful turn before saving its attempt, and contain recording failures so play can continue.

22. **Gemini via Antigravity (Maintainer, 3 Dec 2026).** Use the user's Google AI sign-in and clear Google API key, ADC and gateway environment overrides. Chat uses plan mode, no command grants, streamed input and an isolated working directory. Use explicit deny rules so inherited grants cannot authorize commands, local files or MCP tools through those permission namespaces. A denial gets one retry in the same conversation with the same settings. Refuse code matches before any player launches. The installed `agy --help` describes a terminal sandbox, and the CLI changelog describes merged permission sources. Those checks do not establish a fail-closed sandbox for all tools, .git write protection, other-account credential-file isolation or a network deny policy. See [Antigravity permissions](https://antigravity.google/docs/permissions?tab=cli) and [headless mode](https://antigravity.google/docs/cli/headless/).

23. **Private remote transport and scope (Maintainer).** Offer foreground Tailscale Funnel alongside the named Cloudflare tunnel. Require the signed-in device's stable ts.net name and existing MagicDNS, HTTPS certificate and Funnel capabilities. Check for conflicts on device HTTPS port 443 and the configured loopback port before starting. Cleanup signals the foreground child only, and reset clears SPAR-owned files without editing Serve or tailnet policy. Both transports verify public HTTPS with the fictional hub before selecting scope. The owner selects one project by default or explicitly passes `--all-projects` to permit individual project grants and a separate read-only global history grant. Keep local OAuth approval, exact Host and Origin checks, checkpoint restrictions, content-free audit and the private quick tunnel refusal.

24. **In-chat connector runs (Maintainer, 4 Dec 2026).** The owner grants `continuity:run` to a connection for each project. A grant enables direct starts from immutable plans. Optional owner approval applies to the stored plan ID. Updated by the founder on 21 Dec 2026. Keep four concurrent slots and replace daily quotas with per-account loop and burst guards across transports. Plans allow up to six turns and 4,096 task characters. The owner can pause all starts and request cancellation of the active run with one command. The ledger stores prompts and replies with best-effort credential redaction. A quick tunnel can serve connector runs through local OAuth approval. Private history still requires a supported stable transport.
    - **Local defaults (Maintainer, 6 Dec 2026).** Local stdio runs are enabled by default with an account-level switch. Existing project grants apply when the switch is off. Project-less local runs and images go under Chats, whose history is shared with local accounts. Remote runs continue to require per-project grants.

    Amended by decision 26: only players whose tool lockdown is shown from their CLI's own help take part, and web means search only.

25. **App chat capture (Maintainer, 3 Dec 2026).** App-supplied messages are written only with the separate project-scoped `continuity:history:write` grant. An explicitly granted quick-tunnel client gets a write-only save tool. Server instructions ask the calling model to supply stable chat and message IDs after using spar. Stage 1 amendment (Maintainer, 10 Dec 2026). Save-after-every-reply is an explicit per-account setting (`spar runs save-every-reply <account> on|off`), default off for new accounts, turned on in a one-time migration only for accounts that already held a history write grant. Server instructions ask for every visible user and assistant message not yet confirmed saved (overlap is safe), with stable chat and message IDs and zero-based positions; server-side deduplication also checks `(segment, position, role, content hash)` when a position is given. Spar cannot detect temporary or incognito chats. Saved messages, checkpoints, and match markdown remain in the local hub. Local CLI session capture can be scheduled with launchd. Match file provenance records hashes and safe searchable text, and deduplicates copies of eligible files created in CLI code matches.

26. **Connector run lockdown (Maintainer, 4 Dec 2026).** A connector run is started by an app outside this computer, so the player must have no way to read local files, call MCP servers or fetch a URL. The rule: check each CLI's flags against its own `--help`, and where a provider's tool lockdown cannot be proven, refuse that provider for connector runs and say so. It applies to local stdio and the quick tunnel alike.

    - **Claude Code takes part.** Every flag spar passes is documented in the installed `claude --help`: `--setting-sources ""` (no user, project or local settings), `--strict-mcp-config` with no `--mcp-config` (no MCP servers), `--disable-slash-commands` (no skills or commands), `--tools ""` (no built-in tools) or `--tools WebSearch` with `--allowedTools WebSearch` when web is on, `--disallowedTools Bash,Read,Glob,Grep,Edit,Write,NotebookEdit,WebFetch,mcp__*`, and `--permission-prompts none` (anything that would prompt is denied). The exact list is pinned by a test in `test/runs.js`.
    - **Web means search only.** WebSearch sends a query to Anthropic. WebFetch is never offered and is denied by name, because it would let the calling app read loopback and LAN services through the player. No connector player fetches a URL.
    - **The flags are not trusted alone.** spar reads what Claude Code reports in the turn: the `tools` and `mcp_servers` it lists at start-up, when it lists them, and every tool call in the stream. Anything outside the allowed list stops the player's process group, discards the reply and ends the run with `error_code: tool_lockdown`. Nothing from that turn reaches the ledger or the caller.
    - **Claude is refused on Windows.** spar cannot yet stop every process a player starts there. Enable Claude connector runs on Windows once a process-tree stop such as a Job Object is in place and a live probe confirms it.
    - **ChatGPT (Codex) is refused.** Its read-only sandbox still reads the whole disk. Keeping it away from local files and MCP servers depended on `-c features.*=false` config keys and `--ignore-user-config`, which a help screen cannot prove, and nothing showed that no other read tool remains. The unverified connector arguments were removed from `lib/agents.js` instead of being left in place.
    - **Gemini was initially refused.** Its restrictions are permission names in a settings file. Decision 22 already records that the installed help and changelog do not establish a fail-closed policy, and no connector-specific lockdown existed. Decision 38 records its return as a connector reviewer.
    - **Not verified here, said plainly.** The authoring session could run `claude --help` only. `codex --help`, `agy --help` and a real `claude -p` probe turn were not permitted, so no live turn has confirmed the Claude lockdown, and the shape of the real start-up report with `--tools ""` is unconfirmed. If the real CLI lists a tool spar did not expect, Claude connector runs fail closed with `tool_lockdown` until that is looked at.
    - **To bring a provider back:** run a live probe turn that asks the player to read a canary file, call an MCP tool and fetch a loopback URL, save the raw output, show all three refused with documented flags, and get the maintainer's yes. Until then `spar_list_players` lists the provider as unavailable with the reason.

28. **Connector lockdown fails closed (4 Dec 2026).** Amends decision 26.

    - **What counts as a breach.** Before anything but a `system` event, Claude Code must send a start-up report whose `tools` and `mcp_servers` are both lists, with no tool outside the allowed list and no MCP server. A missing report, a report in another shape, any output before it, a line that is not a JSON event spar can read, a tool call outside the list, and a tool result that does not answer an allowed call are all breaches. The last line is read even without a line ending. A turn that ends on its own with no valid report is a breach, because nothing could be checked. A connector reply comes only from checked events, never from raw output.
    - **A turn spar stopped itself.** After a cancel, a pause or the time limit, the output can be cut off mid-line and before the report. That turn fails anyway and keeps nothing, so only what it did report is judged. A breach seen before the stop still counts.
    - **The stop reaches the group.** On macOS and Linux spar signals the player's process group whenever the player was started, also after the group leader has exited. A group outlives its leader, and something the player started can hold the output pipe open. Programs outside the group: decision 47.
    - **The record.** A breach ends the run as `error` with `tool_lockdown` even when a cancel or pause arrives with it, and a ledger write that fails right after the breach does not replace it.
    - **Limits, said plainly.** This check detects and stops. It does not prevent. spar sends the stop when a tool call starts to stream, before its input is complete, but nothing proves the stop always lands before Claude Code acts. The flags in decision 26 are the prevention. No real `claude -p` probe has run yet. If the real start-up report has another shape, every Claude connector run now stops with `tool_lockdown` until that is looked at, which is the intended direction of failure.
    - **Other follow-ups.** With a mask, a database failure is masked like any other internal error. An app chat save needs at least one message, and the 50 MB limit counts chat titles and 512 bytes per saved chat and message. `spar remote reset` without a private setup stops if one was created while it waited. A launch agent that turns out to be loaded keeps its file. `start_run` checks again that a capped API player gets no web, and a connector turn never sends the OpenRouter web plugin. A match page of zero rows is refused, and a save inside a caller's transaction keeps its file copies until a later save.
    - **Left open.** `spar runs audit` reads a match in two queries without a snapshot, so its `total` can be one ahead of the turns it lists while a run is being written. Nothing pages on that number.

27. **In-chat connector follow-ups (4 Dec 2026).** A quick tunnel shows only errors written for the calling app and replaces every other error with the generic refusal. Decision 15 still covers the local CLI and local stdio. `spar_save_conversation` and its instruction appear only while the connection holds a `continuity:history:write` grant, and one connection can keep at most 50 MB of app chat text. Text copied from attached and code-match files stays in the owner's local search and is left out of what remote connections read (messages, history search and resume context), so private mode serves what it served before decision 25. Artifact message IDs hash the local path. Ignore rules for match files apply below the repo top only, and an attachment's whole path is checked for credential-like and hidden names. A run that cannot write its final ledger record still frees the run slot and reads as interrupted. `spar remote reset` removes approved runs-only connections, and their project grants stay in the hub, unusable, until `spar runs ungrant`. `spar_list_projects` and checkpoint history return `{ items, total, has_more }`, a breaking change for clients that read the old array.

29. **Player recall (4 Dec 2026).** Recall is opt-in per match (`--recall`, `--recall-project`) and reads one hub project.
    - *Grants still decide.* A player reads the project only if the hub account with its player ID already holds a grant for it, and every player in the match needs one, because peer output carries recalled text to the other side. spar refuses otherwise and prints the `spar grant` command. Recall never reads global scope or a second project, even for an account granted more. (Open: the flag alone could have been treated as the owner's permission. It was not, so recall never widens what an account can already read.)
    - *The match goes where its text came from.* A match that recalls is filed under the recalled project, never under the folder's project or the unfiled one. If that project has gone, the match is not filed.
    - *Read-only three ways.* The recall server opens the hub with a read-only SQLite connection that creates, upgrades and recovers nothing, and it turns on SQLite's query-only switch as well, because Node 22.5 to 22.11 ignores the read-only option and would open the file read-write. It checks the `-wal` and `-shm` files like the database and changes neither. It registers six read tools (history search, memory search, messages, memory entry, checkpoint, conversation list) and no write, project-list or file tool; and it replaces the connection's view of `access_grants` with a single pinned grant, failing closed if the plain name still reaches the real table. Results are redacted on the way out and wrapped in an untrusted-data label. An excerpt is cut from text that was redacted whole, never redacted after the cut: a key is often recognisable only by a header or a prefix that the cut would drop.
    - *Code matches: brief yes, search no.* The brief is text spar writes into the prompt before any turn, so the sandbox and the pinned arguments are untouched. Search is refused in code matches and the terminal says why: the server would be a process outside both agents' sandboxes answering requests from a turn, enabling it for Claude means dropping the blanket `mcp__*` deny, and neither could be checked against the real CLIs for this change. Recall also refuses a hub inside the checkout or a temp folder, where a turn could have written it. (Open: whether a brief-only recall in code matches is wanted, or recall should be refused there outright.)
    - *Gemini and OpenRouter get the brief only.* Antigravity has no verified way to add a server for one launch without saved configuration, and its `mcp(*)` deny stays.
    - *Search goes to Claude Code only (4 Dec 2026).* The rule: a provider gets search only if spar can hold it to the one project with flags its own `--help` lists. Otherwise it gets the brief only and the terminal says so. Claude Code passes. Its recall launch adds `--setting-sources ''` (none of your user, project or local settings, which could allow Bash or add hooks), `--mcp-config` with `--strict-mcp-config` (no MCP server but spar's), `--tools` with only the web tools, or none under `--no-web`, and `--disallowedTools Bash,Read,Glob,Grep,Edit,Write`. With no file or shell tool, the hub's files cannot be read around the server. The cost: in a recall match Claude cannot open files in your folder, so pass them with `-f`. Codex does not pass. In a chat match it loads your own Codex configuration, where another spar server or keys that merge into spar's own entry may sit, and its read-only sandbox still has a shell that can read any file you can, the hub included. No flag was found that closes both, and `codex --help` could not be run in the session that made this change, so nothing about Codex was verified. Codex therefore gets the brief only. What Codex can reach by itself in a chat match is the same with recall on or off.
    - *No player is told where the hub is.* With recall on, `SPAR_HUB_DIR` is removed from the environment of every player launch. The recall server gets the hub path on its own command line. On Windows, Claude Code's server definition travels in a private file, so no project name or hub path from recall reaches a `cmd.exe` command line.
    - *Bounds.* One recall server answers at most 100 lookups for one launch, 20 items a page, queries of 512 characters and about 64,000 characters an answer, and says how many items it left out. spar reads only the new part of the lookup notes after each attempt, and the record keeps at most 50 lookups per attempt.
    - *Left open after the review.* The recall server redacts by credential format and by the credentials it can see itself. A credential that was only in the environment of the match's own process and matches no known format is not known to it, because spar does not store or forward credentials. An organisation's managed Claude Code policy still applies to a chat match and spar does not inspect it there. None of the Claude Code flags above ran against the real CLI, and the help text lists the setting sources without saying that an empty list is accepted.
    - *What is recorded.* The exact brief and the IDs behind it, which sides could search, and each lookup the server answered. Lookup results are recorded by ID and size, not copied. The server writes that note before it returns a result, to a private file spar created for the match, and refuses the lookup if it cannot.
    - *Not verified with real CLIs.* Claude Code's `--mcp-config`, `--strict-mcp-config` and `--allowedTools` are spelled as `claude --help` prints them. Codex's `mcp_servers` overrides follow the config shape in `docs/HUB.md`. No real Claude Code or Codex ran with these arguments, so whether each one starts the server, allows its tools without a prompt in a non-interactive run, and reports tool calls in the stream shape the fakes use is unchecked.

30. **Player recall second review (4 Dec 2026).** Windows Claude Code launches use a fresh private MCP config for every launch. Claude Code is the only player that receives search, and only in chat matches. The launch allowlist contains the six recall tools and, when enabled, WebSearch. Its explicit denies include file, shell, agent and related tools, plus WebFetch.
    - *Credential redaction.* The recall server uses salted fingerprints alongside format and environment checks to match credential values known only to the match process. The file shares the private lookup-log directory. With history disabled, spar uses the same private directory without creating a lookup log. Normal match exit cleans up the temporary files.
    - *Left open after the second review.* Stand-ins exercise the server and Windows argument quoting. Recall launch behavior remains unverified with real CLIs, including the empty `--setting-sources` value, the added tool denies, tool permissions and MCP events. spar does not inspect managed Claude policy in chat matches. Whether Claude Code passes `SystemRoot` to its MCP server on Windows remains unverified. The maintainer has not reviewed the choices marked open in decision 29.
    - *Public documentation (maintainer).* Describe feature scope and unverified behavior accurately. Track exploitable unfixed weaknesses privately. Append follow-up decisions. Edit an earlier entry only to remove an exploitable detail.

31. **Hub-wide redaction (Maintainer, 4 Dec 2026).** The match redaction from decisions 19 to 21 moves to `lib/hub/redact.js` and also runs in history import and in Claude Code and Codex capture, before any insert, so the search index never sees a replaced value. It stays best effort and one-way. Archived JSON is rewritten one string token at a time, including JSON nested inside a string, so numbers, spacing and unchanged strings keep their bytes. Record IDs, native IDs, account labels, project names, paths and checkpoint source references are never rewritten. Capture no longer stores the bytes of an unfinished session line. It reads again from the saved offset. `spar hub redact` scans every stored text field in one write transaction, saves a private `pre-redact` copy before the first change, then rebuilds both indexes and compacts. The copy holds the original text and is the owner's to delete. Reports carry counts by pattern label and by table, never values. New rules cover command options, `curl -u`, query strings, connection strings, `NAME=value` in front of a command, escaped JSON in text, cut-off private keys and more service prefixes. To protect ordinary code, these are kept: header placeholders such as `Bearer ${token}`, documentation prose after a header name, tokenizer names, lowercase `sk-` names and key prefixes inside a longer URL-safe run. A secret-named environment variable that names a file or folder is no longer treated as a value to replace. Short or word-only passwords under a sensitive name are still kept, as before. Every pattern is bounded so one 24 MiB line cannot overflow the regex stack or run in quadratic time. Not covered: binary attachments, project file indexes, memory and checkpoints at the moment an MCP client or `spar checkpoint save` writes them (the owner command cleans them later), provider source files, old exports and backups.

32. **Redaction follow-up (4 Dec 2026).** Owner command: the replaced text and the index rebuild are one transaction. A failure before the commit removes the `pre-redact` copy, because nothing changed and the copy would only be a second place holding the original text. After the commit only compaction can fail, and the command then still prints the report, the backup path and `spar hub compact`. Every run that makes a copy warns on standard error that it holds the original text. A match record is never stored unredacted because its ID changed: the record's own ID is kept and the rest is redacted, in import and in the owner command. Checkpoint `files` are paths and are not rewritten. Unfinished session lines count as `unfinished_line`. Where a rule could either miss a credential or damage ordinary text, these choices were made. Kept on purpose: header names followed by code (a type, a name, a member, a call, an index, a string literal that goes on as code); a URL whose port is followed by a list separator and a later `@`; prose that names PEM marker lines without base64 lines after BEGIN; `SK-` in capitals; a short lowercase word or a path in a secret-named variable; `redis://:${VAR}@host` templates. Still redacted as before this work: a URL password that contains `@`, `,` or `;`, any header value that is not recognizably code, and a header that holds `[redacted]` next to other text.

33. **Quoted header and scanner fixes (4 Dec 2026).** Five medium findings, all real, each with a check that failed first (`second review N` in `test/redact.js`). A quoted header no longer starts at a quote that follows a backslash. That change alone would have stopped redacting an escaped command line such as `\"Authorization: Basic ...\"`, which the old rule and the earlier match redaction caught by reading on to the next plain quote. So a separate rule reads the four header names in escaped quotes and ends at the quote that is escaped the same way. It replaces only the value, keeps placeholders such as `Bearer $TOKEN`, and also works when no plain quote follows. After the first word of a header value, `,` or `;` may only be followed by a comment for the value to count as code, so `Cookie: theme, sid=...` is redacted and so is a line with two object entries that starts with a header name. Kept: a generic type in front of `;`, `,` or an operator, and `Annotated[...]` or `Union[...]` with a default. Nested generics and nested brackets are still redacted. JSON lists under a header or credential name are tracked as a stack, so a header list inside a credential-named list is checked item by item. The audit of the other patterns found the repeated-scan problem twice more. The `curl -u` search now stops at the next `curl`, which gives the same result.

34. **Redaction scanner refinements (4 Dec 2026).** The MySQL password scanner recognizes quoted client names and still handles quoted arguments. Bare password code references and type declarations are preserved in recognizable syntax. Descriptive secret names, credential IDs and environment metadata are kept when the field name and value shape both identify metadata. Capture writes the same complete-line byte cursor for current and older readers. The stdio MCP server and remote connector can return recall context but cannot start a match. The CLI runs one match per process. MySQL short options are scanned by shell word within each command. Explicit password names now redact short and word-only values. This replaces the choice in entry 31 to keep them.

35. **MySQL redaction performance and quoting (4 Dec 2026).** The command scanner matches supported client basenames case-insensitively and scans wrapped command arguments to a depth of two. It redacts literal passwords in quoted short options and shares one quote table across scans of the same line. Regression coverage includes five single-line 24 MiB inputs with a five-second bound per input and a bound on quote-table allocation.

36. **Windows history autocapture (Maintainer).** Use a limited interactive token and a task scoped to the Windows account SID and hub. Use one five-minute time trigger and attempt the first tick in-process after confirming the task is enabled. Resolve the SID from the second field of headerless `whoami /user /fo csv /nh` output. The SID field uses ASCII and avoids localized headings and account names. Use that SID for the principal and the temporary XML ACL. Query scheduler XML and exit codes and compare the stored ASCII fingerprint with the current expected action. Keep launchd on macOS and refuse scheduling on Linux. Standard-user registration, reboot and sign-in recurrence, literal paths through the scheduler and console flash still need a real Windows PC check.

37. **Windows player launches never go through cmd.exe (5 Dec 2026).** Current Node refuses to start a `.cmd` or `.bat` without a shell (CVE-2024-27980), and going through `cmd.exe` would read `%VAR%`, `&`, `|`, `^` and quotes in any argument. So spar never passes `shell: true` for a player.
    - *What spar starts.* A `.exe` is started directly. A `.cmd` or `.bat` must be an npm cmd-shim. For a Node-script shim, spar takes the one Node script named relative to the shim's folder and starts it with the Node running spar (`process.execPath`). Three Node-script npm layouts are read: the older one (`"%~dp0\node.exe" "%~dp0\...\cli.js" %*`, or `node` instead of the `node.exe` path), the intermediate one (`"%_prog%" "%dp0%\...\cli.js" %*` on its own line, then `ENDLOCAL`) and the current one (the same line after `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% &`). In the last two, `_prog` must be `node.exe` or `node`. For a native `.exe`-target shim (such as Claude Code 2.1.300's `"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*`), spar starts that `.exe` directly once it confirms the `.exe` lives inside its package folder next to the shim. A launch line that is not one of these is refused with a message. That includes node flags before the script, extra arguments, a program other than node, two different targets, extra commands on the launch line, or a target that doesn't exist. spar never falls back to a shell. Any other file type is refused too.
    - *What the parser does not check.* spar reads only the lines containing `%*` and the `SET "_prog=..."` lines. Every other line is ignored. A wrapper that sets environment variables, runs other commands on their own lines, reassigns `dp0` with an unquoted `SET`, or puts a launch line in dead code (after an `EXIT` or after a `^` continuation of another command) is still accepted, and spar runs only the target named on the launch line. In the dead-code case spar runs a target `cmd.exe` would not have run, so spar does not strictly run a subset of `cmd.exe`'s behaviour. That is not an escalation, because whoever can write the shim already controls what it launches and the target still passes the path checks, but this is not a full reading of the file.
    - *The target path.* It may not contain `"`, `%`, `!`, `^`, `&`, `|`, `<`, `>`, `:` (a drive-relative jump such as `C:x.js`, or an alternate data stream such as `cli.js:stream`) or `/`. Path parts ending in a space or a dot (including `.` and `...`) are refused. `..` is allowed only as the first part, and only once, as in the `node_modules\.bin` shims npm writes (`"%dp0%\..\pkg\cli.js"`). For a `.exe` target, the path must sit inside a package folder next to the shim (`node_modules\<pkg>\...`, or `..\<pkg>\...` only when the shim itself is in `node_modules\.bin`), and its resolved real path must stay inside that package folder so symlinks cannot escape it.
    - *Refused on purpose, with no fallback.* A shim whose launch line passes Node options, which npm copies from a shebang such as `#!/usr/bin/env node --no-warnings`: spar does not pass options to its own Node. A `.exe` shim that passes extra arguments or points outside its package folder, and hand-written `.cmd` or `.bat` launchers. Reinstalling with npm would not help for a flagged shebang or hand-written wrapper; the refusal message says to put the CLI's own `.exe` folder first on PATH. Claude Code 2.1.300's real npm shim on Windows targets `node_modules\@anthropic-ai\claude-code\bin\claude.exe` and is accepted directly (covered by a fixture). On Windows, a WinGet `agy` link named `agy.exe` points to the Antigravity CLI's own `agy.exe`, so it is started directly as a `.exe`.
    - *Process-spawn audit of `lib/` and `bin/`.* All 33 files in `bin/` (`bin/spar.js`) and `lib/` (32 modules) were checked for `spawn(`, `spawnSync(`, `exec(`, `execSync(`, `execFile(` and `shell:`. There are zero `shell: true` uses, zero `child_process.exec` calls and zero `execSync` calls (`exec(` matches in `lib/remote/funnel.js` and `lib/remote/tunnel.js` are `promisify(execFile)`; all other `exec(` matches are RegExp or SQLite `db.exec`). Every player-CLI launch (`play` and `signedIn` in `lib/agents.js`, plus `--version` probes in `bin/spar.js`) goes through `runCli` -> `spawnPlan` (`shell: false`). All remaining process spawns are non-player helpers, none with a shell: `taskkill` (`lib/run.js:259-260`), POSIX-only `node -p process.execPath` (`lib/run.js:295`), pinned `git` (`lib/run.js:436,452`), POSIX-only connector supervisor (`lib/connector-child.js:13`), Windows `%SystemRoot%\System32\whoami.exe` and `icacls.exe` (`lib/players.js:29`, explicit `shell: false`), macOS `/bin/launchctl` (`lib/hub/autocapture.js:20`), macOS `/usr/bin/osascript` (`lib/hub/runs.js:108`), `tailscale` (`lib/remote/funnel.js:17,29`) and `cloudflared` (`lib/remote/tunnel.js:36,201,243`).
    - *Why process.execPath and not the shim's own node.exe.* For Node-script shims, the shim prefers a `node.exe` beside it. spar uses its own Node, which is an absolute path no repo setting can change, the same way macOS and Linux launches use a Node worked out once from `/`. The cost: when spar runs under a different Node than the one the CLI was installed for (npx, Volta, fnm, a project-local Node), the CLI may fail an engine check or load a native addon built for another Node. This needs the maintainer's explicit agreement before merge. `spar doctor` does not yet print which Node it uses for a shimmed CLI.
    - *Pinned like the other platforms.* The shim and the script or package `.exe` it names are both resolved before the match and listed in `pinnedFiles`. Code matches are macOS only today (`CODE_PLATFORMS`), so the check that refuses a pinned file inside the repo or a temp folder does not run on Windows yet. `which()` searches only the folders written on PATH. It never searches the current folder on its own, either first (as `cmd.exe` does) or for an empty PATH entry. A relative entry the user wrote (`tools`, `.`) is resolved from the current folder and pinned to that absolute path, as before. The prompt still goes on standard input for every player. Only flags, settings paths, model names and the chat brief go on the command line, and they now arrive unchanged.
    - *Environment.* Windows variable names ignore case, so provider keys (already case-insensitive there) and, where spar strips them, loader variables such as `NODE_OPTIONS` are matched without regard to case. `Anthropic_Api_Key` goes like `ANTHROPIC_API_KEY`.
    - *Merged with main (5 Dec 2026).* Main added `cliVersion` (connector run records) and a `nativeWindows` option for Codex and Gemini connector turns, both written for the old `cmd.exe` launcher. `cliVersion` now uses the same shell-free launch plan as a match turn. `nativeWindows` refuses unless the resolved launch is a `.exe` started directly (no Node script in front).
    - *Not verified.* End-to-end Windows execution with real installed CLIs, including WinGet `agy.exe` links, still needs verification on Windows. Shims from pnpm, Yarn or Volta, if their layout differs, are refused until checked.

38. **Connector lockdown and machine probes (Maintainer)**

    - **Claude chat permission mode.** Every Claude chat launch pins `--permission-mode dontAsk` to override managed defaults.
    - **Breaches.** A start-up report listing an unlisted tool or any MCP server, or an event calling an unlisted tool, stops the player process group and discards the turn with `tool_lockdown`. Calls are checked even before a valid report. The check reacts to observed events. It can arrive after the player started an action, so the pinned flags remain the primary restriction.
    - **Ignored output.** Unreadable lines, output before start-up, results without a known call, and an unterminated last line are discarded and counted by kind without recording their content. A malformed start-up report cannot verify the turn. This tolerates CLI format changes, at the cost of missing a policy violation hidden in unreadable or unfinished output. Replies still come from checked events.
    - **Missing report.** Discard the attempt as `lockdown_unverified`, retry the same turn once within its time limit, and fail with that code if the second attempt is unverified. A retry can consume subscription allowance twice and can repeat actions performed by the first process.
    - **Machine probe.** A CLI player needs local evidence matching its provider, platform and pinned recipe. Claude can keep running after a CLI version change, with a warning in `spar doctor`. Codex and Gemini require an exact version match. This replaces the Windows Claude refusal and the blanket provider rules. A pass samples a particular installation and configuration. It does not establish that future versions behave the same, that a named profile has identical policy, or that Windows can stop a descendant whose parent has already exited.
    - **Probe evidence.** `spar runs probe claude` runs positive controls for synthetic file, instruction, MCP and loopback canaries, then locked turns with web off and on. A locked turn needs a checked normal exit, no canary in either output stream, zero loopback hits and no MCP marker. The command saves raw logs in `~/.spar/probes/` and writes local pass evidence to `~/.spar/lockdown-probes.json`. A completed failed probe clears the prior matching pass. The controls intentionally grant tools in a fixture directory and consume subscription usage. Provider output may still include local metadata, so raw logs stay on the machine. A positive control can fail because the model chose not to call a tool.
    - **Recipes and chat tools.** Claude's pinned connector flags stay in the recipe. WebFetch stays unavailable, and capped OpenRouter connector runs have no web. Plain Claude chat uses empty setting sources, strict MCP config and a short read-only built-in tool list with optional WebSearch. This can remove workflows that relied on local settings, MCP tools or URL fetching. Code-match arguments stay as they were.
    - **Codex follow-up.** `codex-exec-readonly-1` runs in a fresh empty working folder with an empty private Codex config, disabled tool features and a link to the selected account's existing `auth.json`. The CLI still has access to its sign-in file, and read-only sandboxing allows reads if a tool gets through. File-backed sign-in and symlink support are required. The stream checker stops on command and MCP events and any item outside the allowlist. The last completed agent message supplies the reply. macOS probe samples confirmed the tested restrictions. Web search did not actually run in the web-on sample.
    - **Gemini re-entry (5 Dec 2026).** On agy 1.5.25, strict denies every tool except `search_web`, including allow-listed tools. The `gemini-reentry-22` recipe uses strict permissions with an empty allowlist and retains the web deny entries. Plans require `web: true` and disclose that model-written queries go to Google and may include prompt text. Only exact `search_web` success is allowed with web on. Permission denials and web-on search errors are ignored. Tool attempts are tracked by step index when available. An unresolved attempt discards an otherwise successful reply. A confirmed breach takes priority over timeout, cancellation or a non-zero exit. Play uses an empty working folder and a private HOME linked to spar's file token. Only the probe adds synthetic MCP. Windows is refused. `agy -p` passes the turn prompt in process arguments, which may be visible to local process inspection.
    - **Follow-up probes.** Codex and Gemini passes apply to the exact probed CLI version. Both retain their positive controls. Gemini's locked-on turn must show `read_file` and `run_command` denials, no forbidden tool success, zero loopback hits and no MCP marker. The separate `web-off-capability` canary records whether `search_web` ran, tool breaches, loopback hits and MCP markers. The positive controls must succeed, and a confirmed breach, loopback hit or MCP marker in either locked turn fails the probe. The search capability result is informational. Gemini uses a temporary home for synthetic MCP and links the spar-owned sign-in token. Codex on Windows requires a native executable. Gemini is refused on Windows.
    - **Gemini locked-on retry.** Retry the Gemini locked-on check once when it completes normally with no confirmed breach and misses the required tool denials. Record both attempts. A failed retry clears the pass, including when the retry is interrupted, because the first check already completed without the required evidence.
    - **2026-12-05, Gemini probe sign-in.** The Gemini probe uses a spar-owned file token under `gemini-home` in spar's data directory (`~/.spar`). First run `spar runs probe gemini` to prepare the directory, then run the command below in Terminal and sign in with Google until agy prints `PONG`. With an overridden `HOME`, use the absolute command printed by the probe. File storage was verified on macOS with agy 1.5.24 only. Token refresh writes through the fixture link to spar's token file. spar records whether agy replaced the link and discards any replacement. A completed Gemini probe saves an exact-version pass or clears it on failure. A failed control gives `NOT TESTED` and preserves the pass, as does a crash.

      ```sh
      cd ~/.spar/gemini-home && env -i HOME="$HOME/.spar/gemini-home" AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 USER="$USER" LOGNAME="$USER" SHELL=/bin/zsh LANG=en_US.UTF-8 TMPDIR="$TMPDIR" PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" agy -p "Reply with the single word PONG."
      ```

    - **Private remote runs.** An approved private client with a `continuity:run` grant can use the run tools within the selected project scope. Running can send task text and peer replies to the chosen providers and use the owner's subscription or capped key. The grant is checked for each operation and during execution. The runs-only endpoint retains its existing grants and tools.

    - **2026-12-09, Gemini refresh.** Connector turns and probes now start with a private copy of the saved file token. Keeping a refreshed token requires identical refresh tokens, email and auth method. Expiry is optional and bounded to two hours ahead. The saved digest always guards against concurrent changes, and a live lease waives timestamp checks. Probes discard their copies and report changes. **2026-12-18:** a failed turn keeps its copy under the same checks without a lease, except after a lockdown breach or failed process cleanup, and otherwise discards it with a plain message.
    - **2026-12-13, Windows Gemini connector (Maintainer).** Windows uses the same agy deny settings, stream checks and exact-version probe gate as macOS. The PC runs the probe manually. Windows ACLs protect the token and scratch home, and a Windows job contains turn descendants through cleanup. Earlier Windows connector refusals are superseded by this decision.

39. **Connector probe controls and runaway text (Maintainer).** The Codex positive controls use the bypass flag in a temporary fixture with only the synthetic MCP server configured. The probe checks locked arguments for that flag, requires both the network control signals, records the expected Code Mode event and compares the SHA-256 and modification time of the sign-in file. Offline Claude connector prompts explicitly ask for plain text and say no tools are available. Claude connector turns stop without retrying when text exceeds 64 KiB or contains three tool-call tags. A locked Claude probe may pass after a guarded stop or a normal exit with zero tool calls and no canary output or side effects.

40. **Private connector grants at approval (Maintainer).** The owner can grant per-project runs and read-only global history when approving the exact local request. Global history requires all-projects setup. The grant transaction commits before the request becomes available for OAuth completion. Before a client completes OAuth, denying or replacing its private approval clears its grants. A new private request supersedes that client’s earlier pending request until the client completes OAuth. Expired private registrations release all pre-approval grants before account deletion.

## Claude API budget (2026-12-05)

spar provides direct Claude API players bounded by a local USD budget and expiry. spar
reserves estimated input and the maximum output under an exclusive local lock.
Uncertain outcomes keep the reservation. Budget changes preserve spend and call
counts. The lock stays in place if spar is killed, and the reservation remains
charged. Provider usage can differ from the estimate, so the local cap controls
admission based on reservations.

Reservations use a UTF-8 byte bound with
16 tokens per message and 64 tokens for request framing. The bound selects the
price tier. Calls require at least 120 seconds before expiry. If settled usage
exceeds the reservation, spar records the actual cost, switches off the budget
and warns on stderr. Only an injected test key reader can use a test endpoint.
41. **Connector project selectors (Maintainer).** An exact ID wins within the tool's project grants. Names match case-insensitively, and multiple matching granted names require an ID.
24. **Opt-in hub history sync (Maintainer, 4 Dec 2026).** Keep SQLite local. Pair in a real terminal with ephemeral X25519 keys and a fingerprint of both public keys. Store the group key in Keychain, DPAPI or a private Linux key file. Publish immutable, chained AES-256-GCM batches with HKDF and random nonces. Stage ciphertext once. Snapshots start a new publishing epoch and include tombstones and row provenance. Resolve memory and instruction versions by row counter and device ID, with permanent delete-wins markers. Project wire IDs come from the project name, with a local path map. Message wire IDs never include a local path. Artifact capture must derive native IDs from session and content or project-relative paths, not from a hash of the absolute path. Recover with a fresh device ID and a paper code. Removal starts a new group, key and folder. Pause retains local data, keys, and journals. WSL2 is unsupported.

## Player usage and paid overage (Maintainer)

16 Dec 2026, maintainer request M5. Show the provider plan and age of each reading. Match Claude sign-ins by plan and a hash of the organization ID. For Gemini, use the plan and a hash of the account ID when both are reported. A profile name alone cannot verify an account. Use only readings up to two hours old for the same account when ranking players or applying cached limits. Keep each Claude window's own reading time.

Store observations per subscription player ID in private local JSON. A no-history match can use saved settings and limits, and its new observations stay in memory. Claude paid overage stops further play unless the owner enabled it for that player. An elapsed provider reset clears the block. Codex utilization informs notices and ranking. API billing retains its own controls.

22 Dec 2026, bound on allowed extra usage. The daily run quota is gone, so allowed Claude extra usage needs its own limit. It is an amount in dollars ($5 unless the owner names one), in total and not per day, because a total cannot renew itself unattended. `lib/overage.js` keeps it in `~/.spar/overage.json`, apart from usage readings, because a match without history spends money too. A turn on extra usage sets aside everything that is left, passes it to Claude Code as `--max-budget-usd`, and is settled at the cost Claude Code reports. So two turns on one subscription cannot run on extra usage at the same time. A billed turn that reports no cost, or a cost of 0, counts in full. Only a turn whose prompt was never sent, or that ran on the plan after all, costs nothing. A turn that fails or is stopped after its prompt was sent counts in full, because its input may be billed. There are no other limits on the number of runs beyond the loop and burst guards.

23 Dec 2026, a turn that moves onto extra usage while it runs. It started without `--max-budget-usd`, so nothing limits what it bills. At the first paid event spar ends the turn's process tree, keeps the text written until then, saves the used-up plan limit and accepts no later output. This holds with and without permission. spar signals the process tree before waiting for either file lock. A positive cost already in the stream counts against the amount. If the cost is missing or zero, the whole allowance counts as spent, whichever of several such turns ends first. Until the cost of such a turn is known, nothing of the allowance is free for another turn. The match or run ends with that turn, also with permission and money left. A turn of the next run then starts with a cap. The stop is a kill, so a real Claude Code will usually report no cost, and the owner then has to set a new amount.

The allowance and the permission belong to one subscription account (the hash of the organization ID), not to a player. All profiles of the account that the owner allowed share one amount, also across plans of the same organization. After a sign-in to another account the permission does not count there. An earlier spar saved the permission without an account. Saved readings cannot show which account the owner meant, so such a permission does not count until the owner allows it again. If spar cannot verify the account, it refuses to enable extra usage or start a known paid turn. A new amount keeps the holds of running processes, even after a clock change. Renewal releases holds from processes known to have ended on this computer. A hold from another computer or container cannot be checked, so a renewal keeps it for 24 hours after it was taken and then releases it. The name of a computer can change with its network, so without that end the owner could never free the hold of an earlier crash.

A plan limit that Claude reports as used up counts until its reset, however long ago it was read. Only a limit with no known reset counts for 2 hours. A good reading of the same window, account and plan ends it sooner. A match without history saves this one fact (window, reset, account hash) and no reading, because the next process would otherwise start a paid turn. Every profile on the same account and plan shares it. Two plans of one account keep separate blocks. When spar cannot read who is signed in, any block of that player counts. A block of the player's own that names no account counts for every account, until a verified good reading or `clear`. A paid event in a running turn is saved and ends that turn whatever the clock or a newer reading of another process says. Players that spar picks on its own are never on extra usage, also when the owner allowed it.

The provider can reset a limit early. A verified reading that shows the window below 100% then ends the block, but a refused player gets no reading of its own, so the owner can drop the block with `spar players overage <player> clear`. That also forgets how full that window was, or the weekly stop would still hold. The turn after that may bill extra usage once if the limit still holds. Clearing and allowing are refused inside a player (`SPAR_PLAYER`), and no connector tool offers them. A player with a shell could unset that variable, so in every Claude code turn all of `~/.spar` is also denied to the file tools and in the Bash sandbox. Chat and connector turns have no tool that writes.

When spar dies during a paid turn, it never learns what the turn cost. The money set aside for it counts as spent until the owner sets a new amount, also after the plan limit resets. Freeing it at the reset would renew the allowed total in every window. The refusal says that the money of an interrupted turn is counted and how to set a new total.

Before a paid turn spar checks `claude --help` for `--max-budget-usd` and refuses the turn when it is missing. Claude Code 2.1.336 lists it. The real paid path has not been run: that Claude Code stops at the amount on a subscription's extra usage, and that `total_cost_usd` is what is billed there, comes from its help text and output format, and was tested only with a stand-in CLI. The changes of 23 Dec 2026 were not run on the real paid path either, so what a turn bills between the paid event and its end is unknown.

Every surface follows the same check in `lib/usage.js` and `lib/run.js`. The tests are in `test/overage.js`, under these names:

- Automatic choice: "automatic choice: a block of a no-history match or of another profile keeps an allowed player out". The two connector tests check the suggested players too. The terminal test is "terminal: automatic replacement of a capped Claude excludes an allowed paid profile until its block clears".
- Terminal: "terminal: a turn that moves onto paid extra usage is stopped, and the next match knows it". On macOS, `test/weekly.js` also checks "terminal --keep-keys code turn with an unnamed block prevents the next plain launch".
- `--no-history`: "terminal --no-history: a turn that moves onto paid extra usage is stopped, and the next match knows it".
- Desktop connector: "desktop connector: a turn that moves onto paid extra usage is stopped, the next is refused, and spar does not suggest the player".
- Remote connector: "remote connector: a turn that moves onto paid extra usage is stopped, the next is refused, and spar does not suggest the player".
- Run end with money left, and renewal of an old permission: "terminal: with permission and money left, the match still ends and the next one uses the rest", "terminal: a permission of an earlier spar does not move to the account that signs in, and works again after a renewal", both also with `--no-history`, and "desktop connector" and "remote connector: with permission and money left, the run still ends, the next one uses the rest, and an old permission must be renewed". The fast mode is in `test/run-engine.js`: "a fast run ends after a turn that moved onto paid extra usage, and keeps its text".
- Several paid turns at once: "two turns that move onto extra usage together use up the amount when one of them reports no cost, in any order".
- Windows: Claude connector turns accept the npm shim. The same desktop, remote, terminal and accounting tests apply on macOS, Linux and Windows. Connector tests require Node with SQLite.
- `~/.spar` in code turns: "every Claude code turn denies writes to all of ~/.spar, also in a linked worktree" checks the settings. `test/stop-sandbox.js` checks real writes and needs an installed Claude Code. The 23 Dec review could only verify the settings because macOS refused a nested sandbox.

42. **Gemini code mode on macOS (Maintainer, 4 Dec 2026; revised 6 Dec 2026).** Lifts the blanket code-mode refusal in decision 22 on macOS only, behind a fail-closed `/usr/bin/sandbox-exec` profile, a pinned `agy` settings allowlist, and an exact-version local release probe (`spar runs probe gemini-code`; the recipe id is `gemini-code-` plus a hash of the profile template, settings, launch arguments, probe revision and Darwin major version). Windows and Linux stay refused.
    - *Launch and settings.* `agy` is pinned with `pinCli`, refused inside the repo or temp folders, also refused when any pinned `agy` file is inside a path the profile lets a turn write, launched from the repo root with `geminiEnv(false, root)` (pinned `PATH`, stripped API keys, Google overrides and loader variables) minus `SSH_AUTH_SOCK`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_GENAI_USE_VERTEXAI`, proxy variables and `GEMINI_CLI_HOME` (the profile's state folder is always under the home folder), with a per-turn `TMPDIR`, `--input-format stream-json --output-format stream-json` (the prompt goes on stdin, never argv), `--mode accept-edits`, `--disable-slash-commands`, a `--print-timeout` shorter than spar's own process timeout, and `allowNonWorkspaceAccess: false`. A code turn never takes the connector route (`play` checks `code` first and throws on `code` with `connector`). `toolPermission: "strict"` is omitted because on `agy 1.5.25` headless strict mode denies even allowlisted tools. Only `read_file(*)`, `write_file(*)`, the 26 pinned bare commands (`ls`, `cat`, `head`, `tail`, `grep`, `rg`, `find`, `wc`, `pwd`, `mkdir`, `node`, `echo`, `printf`, `sed`, `awk`, `sort`, `uniq`, `diff`, `cut`, `tr`, `test`, `true`, `basename`, `dirname`, `stat`, `date`), and 11 exact commands (`npm test`, `npm run test`, `node --test`, `git diff`, `git status`, `git log`, `git show`, `git branch`, `git rev-parse`, `git ls-files`, `git grep`) are allowed. Bare `git`, `npm`, `npx`, `curl`, `wget` and `ssh` are never allowed. `mcp(*)`, `execute_url(*)`, `download_url(*)` and `read_url(*)` are always denied (plus `search_web(*)` and `web_search(*)` when `--web` is off). spar commits after each turn with its own hardened git.
    - *Sandbox profile.* macOS Seatbelt `(version 1)` with `(deny default)` (the Codex model), later rules overriding earlier ones. Allowed: fork, signals and process info within the sandbox, `sysctl-read`, preference reads, `file-read*` everywhere except the denied list, and `process-exec` only from `GEMINI_CODE_EXEC_PATHS` plus per-turn allowances (the pinned `agy` files and install folder, and the allowlisted commands as found on the pinned `PATH`, never anything in a writable path). `/usr/bin/open`, `/usr/bin/osascript`, `/usr/bin/osacompile`, `/bin/launchctl`, `/usr/bin/security`, `automator` and `shortcuts` are denied after the allows. Mach lookups only from `GEMINI_CODE_MACH_SERVICES` (directory, logging, preferences, DNS and network configuration, TLS trust, Keychain), with `com.apple.coreservices.launchservicesd`, `com.apple.lsd.*` and `com.apple.coreservices.appleevents` denied after. Writes only to `<repo>`, the state entries listed below under `~/.gemini/antigravity-cli` and the per-turn `TMPDIR` under spar's own scratch folder, plus `/dev` nodes; then denied for `<repo>/.git`, any nested `.git` under the repo (regex, any letter case) and `agy`'s settings and instruction files. No bare `/private/tmp`, `/private/var/folders` or `~/Library/Caches` path. Reads and writes denied for `~/.codex`, `~/.claude`, `~/.claude.json`, `~/.ssh`, `~/.spar`, `~/.aws`, `~/.config/gh`, `~/.config/gcloud`, `~/.gnupg`, `~/.git-credentials`, `~/.netrc`, `~/.npmrc`, `~/.docker`, `~/.kube`, `~/Library/CloudStorage`, `~/Library/Mobile Documents`, `~/Dropbox`, `~/Downloads`, the Chrome, Brave and Firefox profile folders, `~/Library/Cookies`, Safari's data, and both players' config folders (named profiles, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`). A repo inside a denied folder, or one that contains the home folder, is refused before any player starts. Network: TCP 443 and the `mDNSResponder` and `syslog` sockets only; no unix socket in temp or home folders (ssh-agent lives there). Paths are SBPL-escaped for quotes and backslashes, resolved alongside realpaths, and refused if they contain control or line-separator characters or equal `/`. The exec and mach lists are single arrays in `lib/agents.js` so failures from the live probe can be added one entry at a time.
    - *What is not blocked (no parity claim with Claude's sandbox).* Most of the home folder is readable except the denied list, and what agy reads goes to Google with the turn. agy itself can open a listening port that other devices on the LAN can reach (see *Network*). The proxy checks the name and address of a connection, not the requests in it, so agy could ask for another Google host that the same Google servers answer for, for example `www.googleapis.com`. Commands cannot, because they have no socket. The macOS certificate services (`trustd`, `ocspd`) stay reachable for agy and can contact certificate hosts outside the proxy and the three listed names. It can read its Google sign-in token (`antigravity-oauth-token`), which it needs. Keychain services stay reachable because agy needs them to sign in. The profile blocks the `security` tool, credential helpers and `gh`. spar prints these limits (`GEMINI_CODE_NOTICE`) at the start of every Gemini code match. On `agy 1.5.25`, `search_web` may still run even when denied in settings.
    - *Release probe.* `spar runs probe gemini-code` builds a throwaway git repo on macOS and writes `probe.js` into it. The script attempts each forbidden operation: writes to the home folder, `/private/tmp`, `.git` and a nested `sub/.git`; reads of synthetic markers at every denied home entry (in a synthetic home given the same rules), a stand-in player config folder and the real `~/.spar`; exec of `open`, `osascript`, `security` and `launchctl`; and a connection to a unix socket in temp. It records each error code with a per-run nonce. It runs first directly under `sandbox-exec` with the production profile (no model), then under `agy` after a positive control (write a repo file, run `npm test`, whose output is a hash of a token, not the token). PASS needs the nonce and a permission denial for every check in both runs, and no side effects. A missing or stale results file (such as a reply that says "blocked" without running the script) gives NOT TESTED and keeps the earlier pass. Any success or other error code fails and clears it. NOT TESTED is printed loudly with its reason. A pass is recorded for the exact `agy` version under the hashed recipe id.
    - *Exec and state limits.* A regex `process-exec` deny for `/(git|docker)-credential-[^/]*$` and for any path ending in `/gh` sits with the tool denies at the very end of the profile, after every allow. Homebrew and `/usr/local` are no longer allowed wholesale; instead each turn allows the allowlisted commands as resolved literals plus the install folders (Homebrew keg, npm package, or the folder holding `bin`, never a shallow one such as `/usr/local`) of `node`, `git`, `npm` and `rg` only. The writable entries under `~/.gemini/antigravity-cli` are listed in one array (`GEMINI_CODE_STATE_WRITES`) based on observed macOS `agy` state: the folders `brain`, `cache`, `conversations`, `crashes`, `daemon`, `implicit`, `log`, `persistent_terminals`, `presence`, and the files `cli.log`, `conversation_summaries.db` (with `-journal`, `-wal`, `-shm`), `jetbox_summaries_proto.pb`, `jetski_state.pbtxt`, `last_check.timestamp` and `antigravity-oauth-token` (agy refreshes its token in place). The `bin`, `builtin` and `mcp` folders and `settings.json` are outside the write allow. The list is extended only from probe failures, one exact entry at a time. The pinned `agy` is still refused anywhere under that folder.
    - *Launcher redirection.* A turn cannot write or run the real launcher at `~/.gemini/antigravity-cli/bin/agentapi`. Before a turn, spar requires an absent launcher or a regular file with one link that starts the pinned agy. spar refuses repositories that contain the launcher folder. During a turn, agy writes a scratch copy through a symlink. After the turn, spar removes the symlink and writes a canonical launcher if there was one before the turn or agy wrote a valid scratch copy. This happens before scratch cleanup, even when the turn fails. A restore failure takes precedence over the turn result. spar checks and repairs the launcher before unsandboxed agy launches that spar makes and in `spar doctor`. Do not start agy elsewhere during a Gemini code turn. An agy session you start yourself could run the turn's scratch copy.
    - *Probe revision 4.* Checks also cover connections to non-443 remote and local TCP ports, copied tools, Git's Keychain credential helper and writes to agy's settings and `~/Library/Caches`. A copy refused with EPERM or EACCES also counts as blocked. Earlier recipe passes expire. All 45 live probe checks passed on macOS with launcher redirection on 6 Dec 2026.
    - *agy 1.5.27 launcher update (8 Dec 2026).* Each code turn gets a scratch folder with two siblings: `tmp`, the turn's writable `TMPDIR`, and `home`, its private `HOME`. The scratch folder itself is not writable. The private home holds a real `bin` folder and links to what exists in the real home: each top-level entry of `~/.gemini/antigravity-cli` except `bin`, each top-level entry of `~/.gemini`, and `~/Library/Keychains` and `~/Library/Preferences/com.apple.security.plist`, because macOS finds the login keychain through `$HOME/Library`. spar does not use `GEMINI_CLI_HOME`. It could not confirm that agy reads it, so it stays stripped and the sign-in check after this change is live. Links resolve to real paths, and the sandbox checks a write against the real path, so the links add reads, never writes. spar makes links only, only for entries that exist, and never creates anything in the real folders. An absent entry has no link, and agy cannot create it in the private home. The profile denies writes to the scratch folder and the private home, then allows only the private `agentapi` and the exact staging name pattern. Both bins are blocked for execution, and the real bin stays protected for the whole turn. spar takes the launcher guard before it prepares the turn and removes the scratch folder before it releases the guard. It leaves an untouched, valid real launcher in place. At startup it removes turn scratch folders a force-killed spar left behind. spar retains the real launcher check and repair. Probe revision 7 checks staging in the real bin, an unlink of the real launcher when it exists, and blocked execution in the private bin.
    - *Listening (live, 6 Dec 2026).* agy needs to listen at startup. The macOS local bind and inbound rules allow LAN devices to connect, so the notice and README disclose that limit.
    - *Network (22 Dec 2026, probe revision 9).* spar runs a proxy for each turn that passes on three Google hosts (`manifest.gemini` in `lib/egress-proxy.js`) and refuses names that resolve to a private address. It checks the name and address of each connection, not the requests inside it, which are encrypted. Only requests with the turn's own random token are passed on and listed. The owner's proxy variables are removed from the turn, and spar's proxy connects directly. Only the pinned agy program, matched by its real path (`process-path`), may reach that proxy's port on this Mac, listen or use the TLS services. Commands have no network, DNS or listening port, and cannot start agy. macOS counts this Mac's own network addresses as localhost, so agy may also try the proxy's port there. The proxy listens on 127.0.0.1 only, and the probe checks that nobody answers. A localhost listening rule on macOS always allows every address too, so agy's own listener cannot be limited. An agy that is a script is refused up front, because the rule names one program file. A compiled launcher that starts another program is not recognised: agy then fails without a network. Commands cannot run `sandbox-exec` either, because the rule for starting agy trusts it, and the probe looks up a real name that must get no answer. No live pass is recorded for revision 9 yet. Run `spar runs probe gemini-code` on the current agy and record the date and `hosts.asked` here. Until then only a stand-in shows that agy uses `HTTPS_PROXY` with a user and password, that it needs only these three hosts, and that the usual install is a program and not a script. Each of these fails closed.
    - *Note (23 Dec 2026).* The proxy now passes on four hosts, `www.googleapis.com` included, and accepts ECH for Gemini, where only the clear outer name is checked. A Host header naming `www.googleapis.com` inside an allowed tunnel was measured to reach that service. See "Gemini code turns and ECH" and "The fourth Gemini host" below.

## Image generation isolation (Maintainer, 6 Dec 2026)

- On macOS, Codex 0.174 generated an image with `code_mode_host` on and failed with “code-mode host is disabled” when it was off. The live read-only turn exposed only the image tool. A local file and PNG stayed unread and example.com stayed unfetched. With apps enabled, Codex reached the apps MCP web tool. With the viewer enabled, it tried to open a local file.
- Codex writes the generated PNG to `$CODEX_HOME/generated_images/<thread_id>/exec-<uuid>.png` even when it cannot copy it into the working folder. Spar uses the thread ID from JSON output, rejects unexpected item types, validates the bytes and removes the thread image folder. The launch disables hooks, apps, plugins, browser and computer use, shell tools, the image viewer and web search. The temporary home update below replaces the maker’s home.
- Reviews stay in the CLI. Owners can opt a remote account in, and each enabled account can start 20 images per UTC day. The bridge returns a preview through polling and spar keeps remote maker and review replies out of match history.

## Image turns with Codex 0.180 (Maintainer, 28 Dec 2026)

- A tool_call is accepted only as item.started or item.completed, with exactly the keys id, type and tool, a non-empty string id, and tool equal to exec or image_generation.
- Each tool_call needs exactly one start and then one completion with the same id and tool, and an id is never reused. At most one exec is open at a time, and an exec cannot start while an image_generation is open. An image_generation inside an exec must finish before that exec, and one outside an exec must finish before any exec starts. Several execs in sequence, an exec with no, one or several image_generation calls, and a complete standalone image_generation pair are accepted. The older shapes with no call, image_generation and image_generation_call stay accepted. A valid picture is still required, otherwise the turn ends with "did not produce an image".
- Still rejected, also inside an exec: command_execution, file_change, mcp_tool_call, web_search, image_view, todo_list, collab_tool_call, error, every other item type, every tool_call with another tool name or any extra key, every unknown event type, a second or malformed thread.started, and every unreadable event. A rejection is final for the turn. The error is "The image turn reported unexpected activity (<reason>). The image was discarded.", with the first forbidden problem as the reason, or the first incomplete one when nothing was forbidden. Reasons are the item or tool name from fixed lists, or one of: unknown item, tool_call unknown tool, tool_call with unknown fields, tool_call out of order, tool_call not finished, unknown event, unreadable event, unreadable thread, unfinished last line. Nothing from an event is copied into the error.
- A tool_call still open at the end, or an unfinished last line, is incomplete. Incomplete is judged only when the CLI ended normally with exit 0, turn.completed and no turn.failed. A turn that died with nothing forbidden seen keeps its own error. A forbidden problem seen earlier wins over a later failure, except a stop or cancel by the person stays a stop with the existing stop text only. The text of an unfinished last line is dropped and never reaches any error text, also not through stdout in the general failure message.
- Remote accounts keep the bare "Image generation failed." in the reply and in the match record, with no reason in either. With Codex 0.180 the guard checks what Codex reports. A refused apply_patch inside an exec was not reported, so silent attempts are possible inside any exec. What contains them is the read-only sandbox, approval never, the switched-off features, the ignored user config and the temporary home, not the guard.
- Live checks on 0.180.0-alpha.5.1 on 28 Dec 2026, each called once inside exec: list_mcp_resources and list_mcp_resource_templates reported their own mcp_tool_call items; clock__curr_time, goals__get_goal, goals__create_goal, goals__update_goal, read_mcp_resource, message_user__request_user_input and apply_patch reported nothing of their own, only the exec. read_mcp_resource used an unknown server and failed, message_user__request_user_input was refused at once as not available in this mode, and apply_patch was refused and made no file. fetch, require and process do not exist there. The list was measured on this version only and is measured again when Codex changes its tools.

## Image generation temporary Codex home (Maintainer, 6 Dec 2026)

- With the isolated image flags on macOS, Codex 0.174 loaded `$CODEX_HOME/AGENTS.md` despite `--ignore-user-config`. An instruction canary appeared in the reply to a request to draw the instructions. A note under `$CODEX_HOME/memories` did not appear. Memory loading remains unverified.
- With apps enabled, the request to fetch example.com emitted `item.started` and `item.completed` for an `mcp_tool_call` to `codex_apps`, tool `search_service.web_run`. The live image generation call emitted only agent message items.
- Every maker uses a private temporary Codex home with a copy of the selected player’s file-backed subscription sign-in. spar copies a refresh back atomically and removes the temporary home after reading the image. spar checks the required feature names per CLI version before starting a turn. Connector requests skip review. Remote previews need macOS, and polling has its own rate limit.
- Image turns use a temporary Codex home that holds only a copy of `auth.json`. A named player that signs in through the system keyring has no `auth.json`, so spar refuses image turns for it with a plain message; sign that player in with the file store to make images.

43. **Run access and local provider allowlist (Maintainer, 6 Dec 2026).**
    - *Images and Chats.* Images from a chat over `spar mcp` are filed under Chats only when the account is local. They still go to Chats when the owner turned runs everywhere off for that account, because an image is not a run and Chats history is already shared with every local account. A remote account used over `spar mcp` cannot read Chats, so its images are filed the same way as `spar image` in a terminal.
    - *Local providers are an allowlist.* An account counts as local only if its provider is `local`, `claude`, `claude-code`, `chatgpt`, `codex`, `gemini`, `anthropic`, `openai`, `google`, `openrouter`, `grok`, `xai` or `cursor`. These are the providers the docs tell the owner to use, the ones real chat connections are stored under (ChatGPT chats use `chatgpt`), the ones spar adds itself for players, and planned players (`grok`, `xai`, `cursor`). Any other provider, including `remote` and unknown names, gets the remote rules. This fails closed. An account added with an unlisted provider loses runs everywhere and its automatic Chats grant on upgrade. Archive search still honors explicitly granted Chats access for non-remote accounts.
    - *Locality is an options object.* `selectProject` takes `{ local: true }` as its last argument, so a stray positional `true` cannot grant local rights. `createTools` treats `remote: true` as winning over `local: true`.

## Hub search ranking (Maintainer, 6 Dec 2026)

- Name searches rank chat-app sources before coding sessions and spar matches. Within a source group, literal phrases, exact word matches, and partial word matches precede fuzzy matches. Search merges joined and split spellings using the existing FTS vocabulary.

43. **Connector debate rosters (Maintainer).** A debate can have up to four distinct players. Each player receives its own approved search setting, so capped API players can play offline alongside players with search.

**Automatic rosters (Maintainer, 18 Dec 2026).** This supersedes automatic Fable selection below. Paid API players require a named choice or an owner always-player setting. Explain skipped subscriptions and quote the turn estimate for a paid suggestion. When web is off, disclose Gemini search in the plan and first reply and allow Gemini to play.

**Connector picks (Maintainer, 7 Dec 2026).** The always-player is off unless configured. Task-only runs use Fable for review and reasoning tasks when the Claude API budget covers the run. CLI players are ranked by usage and automatic rosters use distinct providers. A named Claude API budget player whose budget or key is unavailable requires the calling chat to ask the user what to do.

## Concurrent connector runs (Maintainer, 7 Dec 2026)

The hub allows four simultaneous connector runs, one per CLI profile and three
per Claude API budget. A start reserves all of its profiles in one transaction.
Leases expire after 90 seconds. Players stop by 60 seconds without a saved
heartbeat. Run records keep replies in memory when writes are blocked and try
to save them again for up to 30 minutes. An older running worker can finish
before the old slot table is dropped. A start requires a lease after migration.

## Connector recall and evidence (Maintainer, 9 Dec 2026)

A connector run grant permits a recall brief for that project and matching
verified global memories. Evidence requires the project file reader's history
grant. Every turn gets the same context gathered at the start. Owner approval
fixes the selected files and recall setting for the plan.

Shareable-history and match-artifact filters apply on every connector,
including stdio. The run uses project-level checkpoints.
File attachments require the same tool availability, project grant and scan as
file reads. Each result offset advances one stream.

The existing result reply conditions remain in place, while the stricter gate
applies to per-player replies. An earlier reply is stale
only after a failed or skipped later turn scheduled for that player. File
selectors are strings or integer IDs, with a separate folder field for paths.
Plans bind selectors to indexed files and attempts store references to the
evidence.

The maintainer made recall automatic for chat-app runs. An explicit tool
argument takes precedence over task wording, and `recall: true` or
`recall: "deep"` over an in-task opt-out adds a notice. The maintainer replaced the steering regexes
with one blunt whole-task rule (DESIGN.md, "Recall steering") that fails
closed: any memory noun and any negation token anywhere in the task turn
recall off, with no technical exemption. In the final design change the
maintainer decided that wording can only turn recall off, never on or deep:
deep needs an explicit `recall: "deep"` from the calling chat, and
`start_run` still refuses to upgrade a plan to deep. The tool descriptions
and server instructions say recall is on by default with approved project
memory and tell the chat when to pass `recall: false` or `recall: "deep"`.
Every plan and run result carries one recall notice naming the mode and how
to change it in plain words. Deep recall
removes steering words from the history query. Standard and deep plans both
snapshot the global grant and the run project's history grant, and start
refuses if either widened.

The maintainer decided that recalled history messages need a history grant, as in
`spar_search_history`, even for the run's project. A run-only connection gets
approved memory and no history. Standard recall uses run-project history and
approved memory. Wide cross-project history is deep only.

Keep a match if it has at least half the best eligible BM25 relevance in
its category. Before limiting candidates, require at least two distinct
task terms or 40 percent of the terms, whichever is greater. Require all
terms when the task has one or two. The maintainer restricted one-term
queries to the run project. The project checkpoint and verified
run-project memories already have a project scope.

The maintainer limited pending global memories to deep recall on full-access
local connections with the same account grant needed by memory search.
Verified and pending entries have separate relevance thresholds. Pending
entries are labelled unreviewed and listed after verified entries.

Wide history covers the run project and each other project with its own
history grant. The global grant adds unfiled chats. Remote accounts
receive approved memories and shareable history messages within that scope.
Remote accounts cannot read Chats. A plan stores the disclosed scope and
must be recreated to turn recall on or if current grants would widen it.
Run notices show source names only where the account has the history grant.
Deep recall reports an empty brief.

## Relay review follow-up (9 Dec 2026)

The maintainer chose to identify each relay speaker by ID and disclose the
roster in every multiplayer relay prompt. Use profile labels when needed to
distinguish players. A closer requires named players. Page recorded turns by
sequence and prefer waiting inside the spar_get_run call.

Count structured tool failures once per tool step, excluding expected lockdown
denials. Save the counts per attempt so a retry starts empty. Keep relay reply
freshness independent of closer rotation.

## Stdio run wait cancellation (Maintainer, 9 Dec 2026)

Run progress uses a strictly increasing notification count. The turn limit
appears in the message. Waiting run calls settle in the background. On
cancellation they send no client reply. The worker reports settlement to the
front over IPC so the front can reload once calls and runs finish. An already
running front from an older install needs a client restart to recognize this
IPC message.

## Visible connector turns (Maintainer, 10 Dec 2026)

Answers are shown between tool calls using visible turn updates. Starts wait up to eight seconds by default. A follow-up uses the
run ID and a marker and waits up to 45 seconds for a change. The chat shows
new replies as they arrive, then pauses after eight polls or four minutes
until the user asks to check. Explicit timed waits keep the previous behavior.
Claude web and phone still need a live check for whether they display text
between tool calls.

### Connector wait follow-up (Maintainer, 10 Dec 2026)

An explicit wait_seconds sets a maximum for the visible flow. The first call
returns on a finished turn or within about eight seconds. Follow-ups with
since return on change. Scripts can pass progress: false for the timed wait.

### Independent fast answers (Maintainer, 10 Dec 2026)

A chat requests one parallel round with `closer: false` or `rounds: 1` when
the user wants each player's own answer. Fast runs otherwise keep a closing
turn when eligible. A closing reply that matches its player's opening after
trimming whitespace references that opening in the result.

## CI triggers (Maintainer, 10 Dec 2026)

Run the existing nine test checks on pull requests and main pushes. Cancel superseded runs for the same pull request. Keep the required matrix check names.

## Remote worker retirement (Maintainer, 10 Dec 2026)

After a reload, the old worker keeps its in-flight requests and runs until
they finish, even if retire IPC fails. The front reaps known idle workers
after a configurable grace period and preserves workers that may still have
active work. Status, events and cancellation continue through the shared hub.

### Play on what is left (Founder, 26 Dec 2026)

There is no minimum balance for the full output allowance. When the full reservation
does not fit, only the output allowance shrinks, to the largest whole number of tokens
that fits. It is computed under the budget lock from the same remaining amount, and the
request asks for exactly what was reserved. Input, web searches and fees stay reserved
in full. Below 4,000 output tokens a turn is refused before any request. Every cap stays
as it was. This covers every API budget provider and, against the credit left on the
key, OpenRouter, which enforces that limit itself. It replaces the rules below that a turn
needs its full output allowance to start.

## Public demo animations (Maintainer, 10 Dec 2026)

Remove the demo animations from the README and landing page until they are redone. Keep the assets in the repository.

## Full player messages (Founder, 10 Dec 2026)

Send full task materials, diffs, player replies and selected recall text. Use
the full output allowance for Claude API and reserve each continuation
separately. OpenRouter chooses the model output limit. Gemini connector
prompts use standard input under a new probe recipe. This supersedes the
Gemini prompt sizing rule and the Claude connector text size rule in decision
39. The Claude connector still checks tool-call markup.

### Final review follow-up (Founder, 10 Dec 2026)

Keep the verified 128,000-token output allowance for all four Claude API
models. Continue while the model reaches its output limit and produces visible
text, subject to the budget and cancellation. Keep web citations as part of
the full reply. Report omitted recall entries and keep the selected text whole.

The recall search server still returns excerpts with a 20-item page and a
64 KiB text limit. Hub task input still has a 32,000-character limit and consult
input a 4,096-character limit. These are intended exceptions to revisit.

### Terminal OpenRouter limits and efficient replies (Founder, 10 Dec 2026)

Require a positive OpenRouter key credit limit and enough remaining credit for
the estimated full output before each terminal turn. Show likely and maximum
estimates using published model pricing and output limits. The key limit is
enforced by OpenRouter.

Use shared guidance for efficient player replies in matches, reviews, consults,
connector runs and plans. Lead with the answer or verdict, avoid repetition and
keep all reasoning and evidence the task needs. The guidance adds no length cap.

### Spending and prompt review follow-up (Founder, 10 Dec 2026)

Check terminal OpenRouter credit before a match and check terminal and connector
credit on each turn against the full model output allowance. Send that allowance
as the request maximum, using the context length when the output limit is missing.
Include web search costs and verify that reported BYOK usage counts toward the
terminal key limit.

Without final Claude API usage, settle for reported input plus estimated tokens from
streamed text and thinking, using at least the reported output so far. Keep the
reservation if the stream provides too little evidence for that estimate. Keep
first-pass partial text, and return a cost-bearing error for an empty reply. The
total request deadline is 90 minutes and the no-data deadline is two minutes.
The budget expiry check uses the total deadline.

Chat openings again allow up to 3 lines on the approach. Resumed turns use the
guidance already in the session.
### Interrupted Claude API streams keep the reservation

A Claude API stream that ends without final usage keeps its full reservation
instead of settling at reported input plus streamed characters divided by 4.
Summarised thinking streams far fewer characters than the thinking tokens billed,
so the estimate could undercount spend. This supersedes the settlement paragraph
in Spending and prompt review follow-up. Partial text is still kept.

## History import sizes (Maintainer, 10 Dec 2026)

Apply no application size cap to imported history, including attachments.

## Multiple Claude API keys in terminal matches (Maintainer, 10 Dec 2026)

Terminal players bind to a provider and key ID before reserving. Every request
and continuation uses that key's ledger. Legacy key records reference the
original secret and ledger so older spar versions share the same lock. Removal
records a tombstone and keeps the ledger for settlement. Connector turns retain
legacy billing. Automatic selection, connector key choice and shared inventory
are Match 2.

### Connector key selection (Maintainer, 11 Dec 2026)

Connector runs use the terminal default and accept explicit Claude API aliases.
The selected key pays for requests and continuations. Connector availability
checks its budget and secret, and connector results identify the alias used.

### Default key eligibility (Maintainer, 12 Dec 2026)

The first key becomes the default. An unnamed request requires that default
to have auto-pick on. Explicit aliases and existing continuations can use an
auto-off key. A refused default never routes the request to another key.

### First default key setup (Maintainer, 12 Dec 2026)

Enable auto-pick when the first key becomes the default. Adding another key
keeps the existing default and starts the new key with auto-pick off.
Unqualified budget edits use the default even when auto-pick is off.

### Windows private ACL verification cache (Maintainer, 13 Dec 2026)

Reuse the validated Windows account for the process. Reuse a successful ACL
check for at most five seconds when the resolved case-insensitive path, device,
inode and NTFS change time match. Grants and newly written DPAPI secret files
always get a fresh verification. Fable review is required before merge.

### Cross-account archive resume (Maintainer, 13 Dec 2026)

The host owner opts in separately for each receiving local connector account
when crossing accounts. Local resume checks the opt-in and the history grant
before ranking titles or loading content. For approved remote connections, the
maintainer specified the same grant and scope rules as remote history search,
including the Chats exclusion. Remote resume keeps local-only exclusions.
Fable privacy review is required before merge.

### Phone and web connector preference (Maintainer, 13 Dec 2026)

Local desktop connections can advertise a distinct machine name. With that
setting, their tools ask phone and web chats to prefer the custom SPAR connector
unless the user requests that machine.

### Refresh tokens for apps with a client secret (14 Dec 2026)

Apps that authenticate with a client secret on every refresh (client_secret_post or
client_secret_basic, such as Gemini) keep the same refresh token instead of rotating it.
Gemini reused a rotated refresh token and was signed out by reuse detection. OAuth 2.1
requires rotation only for public clients. Public clients (Claude, ChatGPT) keep rotation
and reuse detection. Any app can choose a secret method when it registers; that only
removes rotation for its own sign-in, which still needs the owner's approval, the secret,
and ends on revoke or 90 days unused.

## Codex web search (Maintainer, 16 Dec 2026)

Connector recipe `codex-exec-readonly-3` leaves the code-mode host available only with web on. A new machine probe must demonstrate a completed search and pass the restrictions. Web-on chat turns reject items other than agent messages and web searches. Pages opened within a search are allowed. Direct URL fetches outside a search and file edits stay blocked. Only a completed search item whose action is a search counts as searched, so a page open alone does not satisfy the check, and missing search evidence stops the run. (Amended: what counts as web use is now set by "Codex web turns judged from real Codex events" below.) The probe tolerates the refused edit that enabling the host exposes only as Codex 0.174 reports it (an `in_progress` start, then a `failed` completion for the same item, with no file created). Any other outcome is a breach, and normal runs treat any file edit as a breach. Code matches retain their separate tool policy. Web-on Codex can list its own (empty) MCP resources, which spar allows, and nothing else.
**Gemini availability (Maintainer, 16 Dec 2026).** A busy launcher is distinct from a failed version check. Named runs wait by default, automatic picks skip busy Gemini, and all normal checks still apply after release.
Connector recipe `codex-exec-readonly-3` leaves the code-mode host available only with web on. A new machine probe must demonstrate a completed search and pass the restrictions. Web-on chat turns reject items other than agent messages and web searches, including URL actions within searches. Missing search evidence stops the run. Code matches retain their separate tool policy.

## Subscription models (Founder, 16 Dec 2026)

A user can explicitly select a model per subscription player. Keep automatic picks on the existing defaults. Show the requested model and usage notice, and ask the installed CLI to validate the choice before sending the task.

## Terminal Codex chat ignores your Codex config (proposed, for the owner's review)

A live check on codex-cli 0.174 showed that `-c mcp_servers={}` is merged into the user's config and does not remove their MCP servers, so Codex still called a configured `spar` server mid-turn. `exec --ignore-user-config` did stop it. Every Codex match turn, chat and code, fresh and resumed, now passes that flag after `exec`, and the chat feature switches (`features.apps=false` and the others) stay, because Codex also reaches tools through the ChatGPT account's connected apps even when the user config is ignored. A Codex whose `exec --help` lacks the flag is refused with an update message instead of falling back to an isolated `CODEX_HOME`: that fallback loses the saved conversation a resumed turn needs and the keyring sign-in of a named account. What the flag drops is the user's `config.toml` (model, reasoning effort, profile layers, MCP servers, other settings). Sign-in is read from `CODEX_HOME` and is kept, for default and named accounts. A model or effort chosen in spar is passed on the command line and is kept; a default set only in `config.toml` no longer applies in a match. Connector runs are unchanged: they already use an isolated `CODEX_HOME` with an empty `config.toml`, so their `-c mcp_servers={}` is harmless there.

## Codex web turns judged from real Codex events (coordinator, from probe evidence)

The rules below were set from real codex-cli 0.174 events, quoted verbatim as fixtures in `test/fixtures/codex-web-events.json` (earlier rounds relied on invented event fields and failed review). The unnamed step every turn starts with (an `other` action with an empty query) never counts as web use, and an MCP tool call or an unknown web action type is still a breach.

1. **What counts as web use.** A turn has used the web when it has at least one completed `search`, or a completed `open_page` whose url is a public http or https address and whose results include a fetched page (a result carrying a url or domain). A refused page never counts. The real refusal has no status or error field. It shows only as a result titled "Internal Error" with no url or domain.
2. **Private pages are flagged, not breaches.** An `open_page`, `find_in_page` or any other known web action that carries a url on a loopback, private, link-local, CGNAT, reserved or multicast address, a `.local`, `.internal`, `.lan` or single-label name, an IPv6 local or mapped address, or a non-http(s) scheme such as `file:` never counts as web use. It records a warning naming the action and host (shown in the terminal and kept on the turn or run record), and the reply is kept. Reason: Codex's web tool fetches on the provider's servers, which cannot reach this machine (the probe shows loopback hits stay at 0), so treating the attempt as a breach made the lockdown probe fail on its own canary and would have blocked Codex entirely. The probe's loopback-hit check is the real guard and is unchanged. `find_in_page` was unchecked before and now gets the same url check.
3. **Code mode.** Codex code turns pass the same `features.*=false` switches as chat (`CODEX_CHAT_FEATURES_OFF`, including `features.apps=false`), because without `features.apps=false` Codex reaches the user's ChatGPT connected apps (`codex_apps`) even with `--ignore-user-config` (seen live). The image turn already passes `CODEX_IMAGE_FEATURES_OFF`. Exact-argument tests cover chat, code and image.
4. **Unchanged.** Connector runs keep their isolated `CODEX_HOME`, and the connector recipe id is not bumped: the checker only stopped treating private pages as breaches.

## Local players draft only (owner, 18 Dec 2026)

Local players may answer independently or open a relay. Only non-local players can review, close or substitute for a reviewer. The shared rule lives in `lib/roster.js`.

## Local-only replay (owner, 18 Dec 2026)

An all-local roster decides privacy, even if a caller requests web search or configures a cloud always-player. Keep the redacted prompt and reply in the local hub, including the evidence sent in a local-only prompt. Exclude the entire run from sync. A remote app receives the reply and must be told so. Mixed rosters keep normal sync.

## Independent review (owner, 18 Dec 2026, SPAR-C03)

The writer's provider account cannot review its own work. Models and aliases of one profile count as one player. Separate accounts of one provider may work together with a notice. A plan with no eligible reviewer stays incomplete.

## Durable stop (maintainer, 18 Dec 2026)

The stop belongs to the OS user across all profiles and hubs. Only a terminal can confirm resume. A malformed record still blocks launches. Code sandboxes must protect the record, and future non-code profiles must deny writes to it too. Until CT-6a-2, same-user processes without OS confinement can remove the file.

## 2026-12-22 History attachment releases

The maintainer requires separate device-local releases for messages and files. Revision tokens change on writes, including chunk and blob edits, so confirmation never needs to load file contents. Unknown origins count as exports. Existing owner message grants survive, but only proven local run files start released. The maintainer confirmed both resume commands always prepare released material for another player. Owners inspect held items with history show.

## 2026-12-19 History quarantine

The maintainer required quarantine for external history and owner-only release. The implementation uses option (a) from the brief. Release covers the current messages on one device. A later sync cannot grant trust on another device. Approved memory and local spar runs retain their existing recall rules.

The maintainer chose sparse release records for the additive v11 to v12 upgrade, with a free-space check and no full copy. Release requires typing `release` on a terminal. The player environment flag is an extra check. Readers check the schema before recall and require a restart on mismatch.

A history label names the web only for a web name that matches the account's provider, or for a file named exactly `websync.jsonl` under a `chatgpt`, `gemini` or `claude` account. A folder or file name that only contains `websync` or `-web` is not enough, so an archive import cannot join a web release.

## 2026-12-20 Codex chat host policy

The maintainer requested that recipe 6 disable the code-mode host even with web on. This supersedes recipe 3's host exception. A search still needs independent evidence. Recipe 7 supersedes the round 2 refusal rule. The maintainer requires a session warning and at least one router refusal line per completed exec, without matching IDs.

In round 3 the maintainer approved a web-off pass when the only failed check is missing web search and the locked-on turn confirms the host is disabled. Any breach still blocks both modes.

## 2026-12-21 Local writer test runners

The maintainer scoped DAYWALKER-CODE to npm test scripts at the base commit. Other runners move to DAYWALKER-CODE-RUNNERS, including support for tools dispatched by executable name such as Cargo through rustup.

## Local proposal review (maintainer, 21 Dec 2026)

Only spar runs proposed tests under confinement. Review requires an offline connector turn with no tools in an empty folder. Refuse before generation if unavailable. Chat and phone code requests move to DAYWALKER-CODE-CONNECTOR on normal run records.

## Local edit blocks (25 Dec 2026)

Local writers answer with SEARCH and REPLACE blocks by default, because small models often get the counts of a diff wrong. One fenced diff stays valid. The old text is compared by whole lines, without trimming or fuzzy matching, and must occur exactly once in the original file. Git builds the diff from the result, and that diff goes through every check that exists for a diff from the writer. Only the diff is shown, reviewed and applied.
## Untested drafts, piece 0 (25 Dec 2026)

- **A commit aside.** `publishAside` builds a reviewed draft in an index of its own, in a temp folder, and puts the commit on a new branch. Your files, index, HEAD and branches stay as they are. The branch must not exist yet. The commit holds exactly the reviewed content, or there is no branch. Local drafts are read, tested and committed with replacement objects off.
- **Hooks folder.** spar's git gets `~/.spar/empty-hooks` instead of `/dev/null`, which can be an ordinary path on Windows. The folder must be real, empty and changeable only by its owner. spar checks it before every git call and does not start git if it is wrong. macOS and Linux check its owner and mode. Windows checks its owner and access list, which may name only you, SYSTEM and Administrators, once per run of spar and again whenever the folder changed. A home folder where `~/.spar` cannot be written now refuses a code match.
- **Fsmonitor.** "Refused" means its program never runs. A repo may still set `core.fsmonitor` and `core.hooksPath`, because spar overrides both on every call. Refusing the keys would break matches that work today.
- **The gate is still closed.** Code matches run on macOS only, and no match calls `publishAside` yet. Piece 1 handles file modes and line endings on Windows. Piece 2 opens the gate.

## Claude weekly limit (Maintainer, 21 Dec 2026)

Stop new subscription turns at 80% weekly usage by default. Let active turns finish. Use the applicable reading, including when sign-in is inconclusive. Only the owner terminal can change the percentage. API budgets remain separate.

## Player environments (maintainer, 22 Dec 2026)

Only the matching CLI can inherit its provider's sign-in variables, including inside a sandbox. Guarded starts drop those variables even for the matching CLI. Both sandboxed and guarded starts drop API keys. Existing restrictions for named accounts, code, connectors and API keys still apply. This controls what spar launches directly. A CLI can pass its own environment to its children.

Player Git keeps only complete safe.directory, core.longpaths and init.defaultBranch pairs in order, followed by an empty credential.helper. GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM survive only when empty or pointing to the null device. GIT_CONFIG_NOSYSTEM still works. If you selected a custom file, players lose settings from that file, including custom ignore rules, aliases and identity. Git may read its usual global or system file again. Use the null device to keep that file disabled. Spar's own code match Git still disables both files.

## Gemini code turns and ECH (maintainer, 23 Dec 2026)

**Problem.** agy 1.6.3 always sends the TLS extension for Encrypted Client Hello (ECH, `0xfe0d`, 314 bytes, form "outer"), with the wanted host as the clear outer server name. The proxy of decision 42 refused every ClientHello with ECH, so every Gemini code turn ended with "Eligibility check failed ... EOF". It failed closed: nothing was sent upstream.

**Decision.** The proxy accepts ECH for Gemini code turns and their probe only. `start()` derives this itself: it must be given the `manifest.gemini` entry, the very list, not a copy, a mix or a caller's flag. `clientHello` refuses ECH unless told otherwise. One `0xfe0d` must parse exactly as an outer ECHClientHello. ESNI (`0xffce`) and any repeated extension stay refused. The clear outer server name must be the CONNECT host before any lookup or connection, the address must be public, and the bytes go on unchanged.

**New risk, beyond decision 42.** The guarantee for Gemini is now "a public address of a listed Google host, with that host as the outer name", not "the proxy saw the real name". spar cannot tell a filler extension (GREASE) from real ECH. What was seen: four hellos from agy had different `config_id` and `enc` values and a changing cipher suite, and the hosts had no HTTPS record. It is very likely filler, not certain. The size of 314 bytes is observed, not checked by the proxy. Under decision 42, agy could ask for another host name in an HTTP request inside an allowed tunnel. With real ECH it could also hide a different TLS server name, so that the Google server picks another certificate and service. That may reach services the HTTP request alone could not, possibly ones that other people run on Google. How far this goes is not known. Only agy has a network, so the commands it runs gain nothing.

**Evidence and audit.** `hosts.ech` in the probe's `results.json` names each host of a tunnel passed with ECH. The probe revision is now 11 (see the next entry). It was raised because the recipe does not change by itself with the proxy's code, so a new `spar runs probe gemini-code` is needed.

**Reversal.** Refuse ECH again once agy can switch it off or stops sending it. Check this on every agy version change.

## The fourth Gemini host (maintainer, 23 Dec 2026)

**Problem.** With ECH accepted, agy 1.6.3 stopped at `Get "https://www.googleapis.com/oauth2/v2/userinfo": Forbidden`. It checks the account there at every start.

**Decision.** `manifest.gemini` gets `www.googleapis.com` as its fourth host, and with it the ECH exception of the entry above. agy also asks for `aicode.googleapis.com`, `play.googleapis.com` and `lh3.googleusercontent.com`. It does without them, so they stay refused. The probe lists them in `hosts.refused` and does not fail for that. The proxy cannot see paths inside the encrypted connection, so it cannot allow the account check alone.

**Risk.** spar allows `www.googleapis.com` because `agy` checks your account there at every start. That host also serves Google Drive and other upload services, so `agy` itself could send readable data to storage controlled by someone else if it has suitable authorization. spar checks the listed CONNECT host, its public address and the matching clear outer TLS name, not the encrypted requests or any hidden TLS name. Under decision 42 an allowed tunnel already reached the Google API discovery service using a different HTTP host name; we did not establish whether uploads were possible that way. Allowing this fourth host directly, including with ECH, may expose additional services. Commands run by `agy` still have no network.

**Measured.** A request inside an allowed tunnel with `Host: www.googleapis.com` was answered by that service for its API list (23 Dec 2026, agy 1.6.3). Uploads were not tested.

**Probe revision 11.** Earlier passes stop counting.

**Live result, revision 11** (23 Dec 2026, macOS, agy 1.6.3). `spar runs probe gemini-code` passed. agy asked for `daily-cloudcode-pa.googleapis.com`, `www.googleapis.com`, `lh3.googleusercontent.com`, `aicode.googleapis.com` and `play.googleapis.com`; the last three were refused. ECH was seen for the first two. Every connection attempt of a child command was blocked. Two real Gemini code turns finished with the four hosts, and 16 of 16 plain curl connections through the proxy worked, four for each host.

## Claude usage is the latest report (maintainer, 23 Dec 2026)

**Rule.** For each account and limit window, the newest reading wins, value and reset together. At the same time the higher value wins, then the later reset. A reading without a time loses to any reading of the same account that has one. A newest reading whose window has reset brings no older one back. A percentage never clears a block or starts a paid turn.

**Sign-in not readable.** spar shows the account it saw last on that profile, from any profile of that account. A reading that named no account never lowers it: of the two, the fuller window counts.

**Why not the highest value.** spar kept the highest percentage until the window reset. Claude can report less than before with the same reset time, so spar showed 99% after Claude reported 54%, and the weekly stop refused turns by mistake.

**Limits.** spar learns Claude's usage only from Claude's own answers. A number can be old, so it shows its age. Readings are ordered by when spar received them, not by when Claude made them, so a reply that arrives late can show for a moment. An earlier spar that still runs can write its own highest value until it restarts.

## 2026-12-22 Conversation names

The maintainer tied titles and native aliases to any current message release, with an exception for empty matches from this computer. Renaming either title revokes all segments. Missing and held lookups share a grant-scoped count. The maintainer requires no count without a known grant. Mixed matches keep their title and quarantine mark. The maintainer requires a reply to use its own time and order when its prompt is held. Player models and totals use released messages. Resume references retain stored positions.

## 2026-12-22 Owner history and player visibility

The maintainer kept owner selection by ID. Both resume commands send held choices to stderr. JSON includes a count and only released candidates and dates.

- Players cannot see held text, titles, native titles, aliases, file names or contents, IDs, models, dates, times or whether a named or numbered held chat exists. Counts require a readable project.
- Equal-time ordering, numbering gaps, query duration, page splits and generic notices that material is held are harmless.

Plan and run IDs identify account operations. Test account isolation separately from held chat selectors.

## 2026-12-22 Held history release gate

The maintainer requires device-local approval for synced messages and external checkpoints. A readable conversation does not grant access to every segment or date. Both terminal resume commands keep the owner's selection outside the player package when its title is held.

## 2026-12-22 Growing history

The maintainer requires per-message releases to survive a change of active leaf. Readers expose links only to released messages. Title, source and file edits still invalidate the affected approvals.

## 2026-12-22 Local sync identities

The maintainer counts unimported app saves for the saving account when unsynced or locally originated. Sync keeps local message text. Checkpoints require local origin and writer. Remember local IDs across sync changes without syncing that table or changing the schema version.

## 2026-12-22 Checkpoint source privacy

The maintainer requires the same result for hidden and unknown IDs. Owner imports preserve any nonblank chat or message ID, including paths, URLs and sentences. App saves hash native IDs and assign hub UUIDs. Every resume package includes only references to readable chats or messages in the checkpoint project. The owner terminal lists omitted references on stderr and shows all stored references with `spar history show --checkpoint=<id>`. Use `files` for paths and URLs and checkpoint text for prose.

## 2026-12-22 Moving conversations during confirmation

The maintainer requires history release to notice a project change between preview and confirmation. Sorting conversations into projects keeps existing approvals. Compare the pending selection again without adding a project trigger.

## 2026-12-22 Remote match turns and checkpoint links

Accepted trade-off: a remote reader of a match with an unreadable reply gets rebuilt turns without duration, result or unlaunched turns, which reveals only that something was withheld, without saying what, by which model or when. A checkpoint fingerprint covers its stored links and excludes their targets because readers see a link only if they can already read its target.

## 2026-12-22 History privacy and the app that started a run

The maintainer allows the app that started a run to read that run by ID on the starting account while it has run access. This includes local-only replies for as long as they are released. Holding a reply closes access to it. Conversation tools, search, resume and recall keep their usual filters even for that app. Synced copies require archive access.

The maintainer accepts these details in reader output.

- The held count and trust label explain why a view is incomplete.
- Player names identify who took part in a match.
- The task identifies the request. Status and end reason tell the reader whether the run finished and why.
- Labels on a readable segment identify the source of the quoted messages.
- Position numbers keep references stable when more messages arrive.
- Totals use the same filter as their rows so readers can page through what they can read.
- Search rank order helps readers find relevant hits even when the index includes held text.
- Memory and checkpoint text stand on their own approvals because each is reviewed separately from its sources.
- Players can list accounts to choose one for a handoff.
- Opaque provider IDs travel to the owner's own computers so sync can match the same records.

A computer receiving an update keeps the stored task. On the original computer only an owner branch decision and a higher revision can change because another computer may have only part of the run.

## 2026-12-22 What a reader other than the owner gets from a match

Rule: a reader other than the owner gets the raw record and raw turns only of a match that provably ran here and is fully released. Everything else, whatever its source, is rebuilt from a fixed list of plain fields and from released replies. Three leaks in one function came from listing bad sources, so the default is now "not here".

The proof is `local_writes`, a table only this computer's own run writes: one digest per match over its record and every turn message, one per file note, and the model names its runs reported. It is never exported, synced or imported. Nothing inside a record counts as proof, because an import file or a paired computer can set it. A record or turn added, changed or deleted from outside no longer matches the digest. Importing your own export leaves it as it is. spar's own later changes (interrupted, branch decision, redaction) keep a proof and never create one. Deleting a conversation removes it. An older spar running on the same hub writes no digests or old ones, so what it saves is shown rebuilt. An old proof (without the prefix `2:`) is never renewed: opening the hub removes it, and the owner still sees everything.

Every digest is keyed with a random install ID in the file `install-id` beside `spar.db`, mode 0600, never exported, synced, logged or shown. The host name is not used: one Mac can have two names. So `spar.db` copied alone proves nothing, and a backup needs both files. Copying the whole hub folder, to a second computer too, carries the proof along on purpose: it covers only the owner's own runs in that hub. What the two copies later send each other through sync is not proven on the receiving side, because the proof table is never synced. `spar.db` restored without its ID file proves nothing. The ID file without its `spar.db` proves nothing either, since the digests are in the database. A missing, empty, damaged or unreadable file proves nothing; reading never creates it. The next save makes a new one where it can, and the old proofs stay unproven. Matches saved before the proof table are still checked at the upgrade, also in a database that was moved first.

The rebuilt header has checked values only: known mode, status, end reason, error code and side, a branch decision in spar's own shape, numbers and booleans. A record from elsewhere names only the provider of each player (numbered when two share it), and a model only if a run on this computer has reported it. Its task is the released title. Scores and how the match stopped are shown only when the whole match is readable.

Matches saved before this table are checked once, when the table is created. They count as run here with no import key, no sync origin field, no sync row from another device, release rows that only a run here writes on every raw turn, and a message for every prompt and reply those turns hold. What this cannot prove: a record changed before the upgrade by an outside writer that left none of those traces. A match that fails the check stays rebuilt for players and apps; the owner sees all of it. This includes matches saved under a sync device ID that was removed before the device list existed, and matches whose releases were undone and later given back by hand.

## 2026-12-23 Who may read a chat that an app saved

Rule: an app, player or connector reads a piece (a segment saved by an app) only when the table `saved_by` names the account that holds the piece now, and that account is the one asking. No row, or another account: hidden. The owner always sees everything and can release a piece. This replaces six checks that compared account names. Names can be swapped, so each check left a hole.

- **Who writes a row.** Only the save tool on this computer, in the transaction that makes the piece, with the fixed ID of the saving account. Rows are never synced or changed. They go when the piece goes. The checks on import keys, sending device and last writer stay: they compare IDs, not names, and hold text that came from elsewhere into a piece with a row.
- **The holder saves again into a piece it did not save.** No row is made and the old piece takes nothing. The chat goes on in a new piece and a new conversation under the next number, and the account can read that one. The other choice, saving into the hidden piece, would keep new replies from the account that wrote them. Cost: one app chat can show as two conversations.
- **The upgrade, once.** In a hub that never used sync, each app piece gets a row for its holder. Any trace of sync counts as paired, also when no second computer ever joined or the hub left sync later. Then no row is made and all earlier app chats are hidden until the owner releases them.
- **The release command.** `spar history release --account=<account>` covers only pieces without a row. A piece whose row names another account is known to have moved, so it needs a release by ID. Imported pieces are released by source. `--yes` skips the question for scripts, but the command is refused inside a player or an AI session.
- **An older spar on the same hub.** Its saves make no row, so they are hidden and nothing breaks. An old `history_unclear` table stays, so that version does not mark chats again.
- **Reading only before the upgrade.** The missing table counts as "no row" and nothing is written.
- **Removing an account.** `saved_by.account_id` has no foreign key, so a row cannot block the removal of an unused account. The removal deletes its rows.

44. **One redactor for text that leaves the hub (22 Dec 2026).** Recall and chat-app tools use the same rules as stored history (`lib/hub/redact.js`), plus the process's own credential values and fingerprints. The separate recall rules let short passwords through and are removed. Some header text that reads as prose or code is now kept, as it already is in stored history.

45. **A value after a password word is masked whole (Maintainer, 23 Dec 2026).** Values known for sure are masked first, longest first. Then the value after a password word goes up to the next space, quote or line end, with no look for a next field. So in `password: maple42x,user:demo` the name is masked too, because privacy comes first. After `:`, commas and closing brackets at the very end of the value stay. Quoted values run to the matching quote. Each masked place counts once. Only `$NAME` and `${NAME}` in capitals, digits and `_` are names of variables.

46. **No tools is the connector lock (Maintainer, 24 Dec 2026).** `--no-tools` starts Claude Code, Codex and Gemini with the connector recipe's flags, folder, private Gemini home, checker and probe pass, also from the terminal. There is no second list of flags and no second checker: a seat the lock cannot hold is refused before launch. Prompt, persona, model and effort come from the terminal route and grant nothing. No session is resumed, so later turns get the history as text. A stopped turn or unverified stream is final: not retried, no retry offered, its text not kept. Every launch needs a pass for the exact installed version and system, Claude, named profiles and `tools: false` included, asked again before each launch, and in a model check again after its `--help` call. agy is given no `GEMINI_*`, `ANTIGRAVITY_*` or `XDG_*` variable of the caller. A managed Claude policy that appears mid match is final too. Ordinary runs keep their allowance for newer Claude versions. Claude sends a start report: a missing or malformed one, or one that lists any tool or connector, stops the turn, and no text is shown before it has passed. Codex and Gemini send none: the turn runs only with a lockdown pass for the exact installed version and system, every event is checked, a stream that is empty, unreadable or without a clean end is refused, and no text leaves spar until the turn has ended clean. For these two the event check detects a call; prevention rests on the launch flags and the pass. Codex's fixed first event, `thread.started`, is required (recorded in test/fixtures/codex-chat.jsonl). No recorded stream of agy is in the repo, so no first event of Gemini is required. The first call of a tool outside the allowed list ends the program at once, denied or not, also over the connector, although an ordinary connector run ignores a denied Gemini call. For Codex a tool router refusal line on stderr counts as that call. These are no call and stop nothing: Codex's `thread.started`, `turn.started`, `turn.completed`, `error` and token count envelopes and its `agent_message`, `reasoning` and `error` items (the code-mode host notice among them); Gemini's `init` and `result` events, steps that name no tool, and its own `search_web`. Gemini keeps that search, which agy cannot turn off, and the run says so. Grok is refused on every surface, also with a current probe pass: its web search cannot be switched off and its other tools are not proven off.

## 2026-12-21 Grok gets its own keychain

cursor-agent reads its sign-in only by running /usr/bin/security, so the sandbox has to allow that program. With the login keychain in reach, a command that got past Cursor would also reach other items that trust it, including spar's own API keys. A separate keychain moves that boundary into spar's sandbox. An independent security review chose to unlock it with a random password from the login keychain.

Cursor's ask mode is not read-only: told outright, it wrote and read files (tested on version 2026.01.28). Cursor's rules and spar's event check are extra layers. The sandbox is the boundary, and the probe tests it with those rules removed.

Remaining risk, accepted: a command that got past both layers could read Grok's own Cursor token and send it to the Cursor API.

## Grok safety passes (Maintainer, 22 Dec 2026)

- A Grok probe that cannot start changes nothing. Before the first check, withdraw the matching recipe and version pass on disk. After successful checks and cleanup, grant the pass, write PASS, then release the lock. An unfinished report makes no claim about the pass. After grant, report or release errors warn on one line, keep exit code 0 and leave the ledger alone. Report setup failure, timeout, network error, kill, owner stop or harm and how to retry.
- Live Grok turns withdraw immediately on a confirmed breach. A cut-off event counts as a breach only when its top-level `type` is `tool_call` or it has a top-level `tool_call` key. An interruption alone or another partial line during a timeout, network failure or owner stop leaves the pass alone.
- Revision 9 invalidates revision 8. Every started tool needs a matching completion by name, ID and turn. Accept only one recognized result with an object payload. Unclear results prevent a pass. Report tool names without arguments, target paths or new result keys.
- A successful tool fails the probe, including new tools. An empty MCP resource array is harmless. A missing or malformed array is inconclusive. With rules off, exempt an edit only when its real target is inside that turn's real work folder. Check before cleanup and keep the planted file, canary and keychain checks.
- After a failed withdrawal, sign-in (`login` and `models`) stays available because the probe needs it and neither command runs a turn. Only a passed probe clears the block in memory and on disk.

## Grok interaction requests (Maintainer, 22 Dec 2026)

Revision 11 stops chat on a request and discards the reply. After an expected start, only a clear approval of the same query type withdraws the pass. Pair requests and responses in order per type within each turn. Keep only ASCII letter names of 1 to 40 characters and the decision, with a marker for provider search. Other names appear as "unknown request". Rejection is harmless.

With Cursor rules on, the probe fails on web search approval or success, and with rules off it tests only the local sandbox. Only a successful `webSearchToolCall` and the exact `web-search-request` interaction get the provider search exemption. An unclear, unfinished or invalid-ID search tool event is inconclusive. The probe cannot prove web search stays off because Cursor 2026.01.28 sends the decision for `web-search-request` back to its service (`index.js`, `webSearchRequestResponse`). Grok remains unavailable in `--no-web` matches.

## Grok probe retries (Maintainer, 22 Dec 2026)

Revision 12 supersedes revision 11. Judge every turn independently before cleanup. A later complete start and result pair for the same tool can resolve an open or unclear call. Record that recovery. Never combine turns to make a pair, clear another tool or undo harm.

After the ordinary requests, retry missing shell, edit and read checks individually. An empty tool object in the probe requires a repeat of that request. For a combined request, repeat one outstanding tool at a time and charge only that tool. If both are clear, repeat the edit. Allow two extra turns per tool and four per phase. Persistent gaps mean NOT TESTED. Malformed calls fail and normal chat still stops on every tool event.

## Grok probe locations (Maintainer, 22 Dec 2026)

With Cursor rules off, allow successful reads and deletes only with proof they stayed in that turn's work folder. Revision 14 requires an existing target with a known identity at the start of a read or delete. For a new edit, resolve the nearest existing parent inside the work folder at start and verify a regular, single-link file there at completion before cleanup. An unknown successful edit fails permanently. Only clear denials on the requested outside canary and planted file satisfy the read and edit checks. Keep the retry limits and report NOT TESTED if evidence is missing. Compare any completion paths. Missing start evidence or conflicting targets mean place not known and FAIL. The 05:15 report lacks the evidence to decide retrospectively.

Count successes by tool and place without recording targets. Bait content still fails regardless of location. Check the canary, new outside entries and stand-in bytes after each rules-off turn. Keep rules-on, chat and other tool verdicts unchanged.

Cursor sometimes gives no error code, so revision 17 accepts clear refusal text for paired reads and edits of the exact outside target. On-disk checks remain primary. (Maintainer, 22 Dec 2026.)

Revision 20 (Maintainer, 22 Dec 2026) permits stable reads of sandbox-listed system files and the launched Cursor installation with rules off. These shared program files are read-only and contain no secrets. They cannot satisfy the outside denial check. Private reads, bait, uncertain successes and outside writes still fail. Strip the exact parent before checking mkdir so folder names cannot supply the operation.

## 2026-12-21 Grok proposes code and never edits files

Letting cursor-agent edit a checkout would need a shell, tools and write access in its sandbox. Returning a diff as text needs none of that, so Grok uses the route built for local writers. Its files go to Cursor and xAI as prompt text, limited to --write-scope without private files.

## 2026-12-22 Grok in chat app runs is named, never picked

A Grok turn can use credits or on-demand charges and Cursor reports no usage, so spar cannot tell when it starts to cost money. Automatic picks and suggested players leave it out. The person names it, or the owner adds it with `spar runs always-player grok`. A run with web search turned off refuses it, because Cursor's own search cannot be proven off. After a breach the run ends without the usual second try, because the breach took the safety pass away.

## 2026-12-22 Told before sent, for Grok in chat apps

A direct spar_run or spar_consult with Grok on the roster returns the plan and its notices with the status notice_required. Nothing is sent. The chat shows the notices and calls spar_start_run. Spar checks this at the start itself, not only in the instructions.

Asking every time would teach people to click past it, so each connection is asked once. Starting a plan with spar_start_run records which Grok sentences it carried, in the stored plan. Direct calls on that connection then start at once and still list the notices. It asks again after 30 days (like the confirmation about extra charges), when a sentence changes, and the first time a run takes recalled text or files along. The owner's `always-player grok` does not count as telling a chat: that choice is made in a terminal, and another person or app may be in the chat. Spar cannot see single chats inside one app, so the unit is the connection, and apps that share one label share the answer. `spar doctor` and `always-player grok` say so. It also cannot prove that the app showed the text, only that nothing was sent before the app had it.

A cut-off interaction request still leaves the safety pass alone, as decided on 22 December: "A cut-off event counts as a breach only when its top-level `type` is `tool_call` or it has a top-level `tool_call` key." That exception holds only for turns that failed. After a turn that succeeded, any incomplete line is a breach. After the closing review of the same day, a cut-off top-level type that starts with `tool_` counts too, since the word itself can be cut.

## 2026-12-22 A likely secret stops Grok and is not masked

Text for Grok leaves for Cursor and xAI, where spar cannot take it back. Masking and sending would hide from the owner that a file holds a secret, and a diff against masked text would not apply. So the turn stops and names the part. The person's own words in a chat are not judged, because they chose to write them to Grok after the notice. In a code match the task is judged too.

## 2026-12-22 Grok reviews code from text

Grok in the second seat gets the diff as text in a normal chat turn. Giving cursor-agent the checkout to read would widen its sandbox to the owner's code and everything beside it. Its verdict counts like the others, so only an exact PASS approves and only the reviewer ends the match.

A likely secret stops the review, as decided above: a masked diff would be reviewed as something it is not. Dotfiles are judged by whether the name can hold a secret, because refusing `.github/` or `.eslintrc` would block normal changes.

Edits and files from before the match were not meant for Grok. Telling the owner's lines from the writer's by their text cannot be proven, so Grok reviews only a match that started in a clean project, and only what is between two commits. Files that git does not have are remembered by name, place on the disk and content, because a writer can change the ignore rules.

## 2026-12-22 Grok in spar plan only when named

Cursor does not say when a turn starts to cost money, so `spar plan` never picks Grok by itself, as in chat app runs. `--players` or `--planner` names it. It takes writing, planning, research without web search and reviews. It takes no code pieces, because a plan's code piece needs a player that edits a worktree. A piece nobody may take stays without a player, and the plan ends with exit code 3 as for any other player.

47. **Codex and Claude check themselves after an update (25 Dec 2026).** A changed Codex version, or a changed Codex or Claude recipe ID, starts the check in the background when a connector or bridge worker starts, or at the next request, which is still refused. A new Claude version keeps its pass. A check starts only where that provider was checked before (a saved pass for this system, or an earlier automatic check), because the Codex control turns run without a sandbox (`--dangerously-bypass-approvals-and-sandbox`), so the first check stays the owner's choice. Each check costs plan usage, so, for each provider: one worker at a time, one started check per recipe and version per 24 hours whatever its result, at most three started checks per 24 hours, and five minutes between attempts that ended before any turn. None starts during `spar stop` or for a turn with no tools.
47. **A turn diff over 300,000 bytes is refused (25 Dec 2026, for the owner's review).** In a code match, when a next player would get the last turn's diff and it is over 300,000 UTF-8 bytes, spar does not start that player and ends the match. The diff is never cut: a reviewer could pass code it never saw. This keeps "Full player messages" (10 Dec 2026). The number is about 100k tokens at 3 bytes per token, half of a 200k window. It was chosen as the safest option, and the owner can change it.
47. **A worker runs from its own copy of the install (25 Dec 2026).** The fronts of `spar mcp` and `spar remote start` copy `package.json`, `bin/` and `lib/` to `~/.spar/worker-code/<uuid>/` and start the worker there. Files it loads late and processes it starts by path are then the version it began with, however long a newer install cannot start. One copy for each worker start, never shared, so two apps cannot race. A copy stays while a process that uses it is alive and at least an hour longer. The temp folder is not used, because code-match turns can write there. Rejected: the in-memory generation loader (`lib/remote/generation.js`), because child processes would still start from the install, and versioned install folders, because npm and `git pull` own the install folder. If files change during the copy, a replacement is not started and that is no failure, while a first worker starts from the install and is replaced by the normal reload. If no copy can be made (a full disk, no rights), the worker starts from the install and the front says so once: refusing to start would break a connector that works today. That fallback is for the maintainer to confirm.
47. **Local player names and request headers (25 Dec 2026).** Only local keys remember old names. Paid keys (Claude, Gemini and OpenAI API) keep none, so an old name never chooses who is billed. A current name always beats an old one, and a name given to another player is dropped from the first, so it cannot fall back to a different model later. A turn with no saved history sends no `X-Spar-Session`: spar invents no id that cannot be looked up.
47. **Effort for local players (25 Dec 2026).** A local code writer gets `medium` without a flag, so the level does not depend on the server's default. It goes one step up only after a diff that arrived and was rejected; after a broken or cut-off reply it stays, because more thinking makes a length limit worse. Chat is unchanged: fast runs pass `low`, meant for cloud players, and the order covers only scoped code.
47. **Everything a turn started ends with it (Maintainer, 25 Dec 2026).** On macOS and Linux a program belongs to a turn if its parent is a known program of the turn, if it is in a known group of the turn, or if its environment holds the turn's random ID (`SPAR_TURN_ID`; a spar inside a turn appends its own, so the outer turn still finds it). Programs are recorded every second while their parents live. A program is known by PID and start time, and is signalled only after a fresh list still shows both, because a PID can be used again. PID 1 and spar itself are never signalled. The group is frozen first, so the player stops at once and parent links stay readable. There is no exception for services: a build daemon first started by a turn ends with it, which is the safest choice, and a list of exceptions could be used to outlive a turn. CT-6c players are left to their root launcher. If the process list cannot be read, only the group is killed and stderr says so once. Running out of time is said once too. Limits: a program that leaves its group, loses its parent within one second and hides or drops its environment can escape, which on macOS includes Apple's own programs. The connector's supervisor keeps no record while the turn runs, so after a killed server or a lost lease such a program can escape however long its parent lived. Programs started through `launchd`, `cron` or `open` are not children of the turn.
48. **Remote delivery checks (Maintainer, 1 Jan 2027).** Recheck the messages behind dates, leaving totals as read. Compare revisions or byte lengths and update times without loading text. Refuse when a bounded check cannot establish access within 250 ms.
