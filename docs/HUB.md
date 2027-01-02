# Local continuity hub

The hub keeps conversation history, project instructions, memory and checkpoints in SQLite on this computer. It needs Node 22.24 or later in the 22 line, or Node 24 or later, because the hub needs SQLite with full-text search (FTS5), which Node 22.13.0 lacks, and registers its own SQL functions. spar checks for FTS5 itself, so an older release that has it also works. Without it, hub commands stop with "The hub needs SQLite with full-text search (FTS5), which Node <version> here does not have. Install Node 22.24 or later in the 22 line, or Node 24 or later, from https://nodejs.org." Use the current Node LTS. The core CLI still supports Node 18 for now, although Node 18 has reached end of life. The desktop app uses Electron’s bundled Node, so Electron must ship Node 22.24 or later in the 22 line, or Node 24 or later, for the same reason. Run `spar hub status` to see the running Node version and whether the hub can use it (`sqlite_available`). When it cannot, `problem` says why.

The default database is `~/.spar/hub/spar.db`. Set `SPAR_HUB_DIR` to use a separate database for a different trust boundary. On systems with POSIX permissions, spar creates the folder with mode 0700 and the file with mode 0600. Keep the database and its enclosing directory private. Each hub command opens and closes its own connection. A stdio MCP process keeps one connection for its lifetime. There is no daemon. SQLite uses WAL, synchronous NORMAL, foreign keys and a five-second busy timeout for hub commands. Connector connections use a 250 ms busy timeout, and run saves retry between requests. On macOS, search reads the database through a memory map only when the hub is in the default folder, the folder and the database file are reached without symlinks, and sync is off, because a mapped file that a cloud or network folder truncates would crash the process. Keep the database and its WAL and SHM files together while the hub is open. The hub makes no network requests.

A provider account is a label for an AI account and its provider. The acting principal is the identity whose grants a request uses. For local stdio, the person who runs `spar mcp --as <label>` chooses that identity and is trusted because it is the owner’s machine. A future remote server must derive the acting principal from authenticated credentials. Model-supplied account IDs do not establish identity. Grants let a principal access one project or the global scope, which covers project-less history and global memory. Account labels carry no provider credentials. Import and capture replace the credentials they recognize with `[redacted]` before storing anything. That check is best effort, so still keep passwords, API keys and other credentials out of import content, including raw exports and attachments, where you can. See [Removing passwords and keys](#removing-passwords-and-keys).

## Commands

```sh
spar hub init
spar hub status
spar account add codex Work
spar account list
spar account remove Unused
spar account attachments-missing Work [--limit N] [--after ID] --json
spar project add Garden
spar grant Work Garden
spar grant Work global
spar history import garden.jsonl --as Work
spar history search '"lunar orchard"' --as Work --project Garden
spar checkpoint save --as Work --project Garden --objective "Finish the draft" --next-actions "Review notes"
spar resume --as Work --project Garden
spar mcp --as Work
```

`spar account list` opens the existing hub read-only as the local owner. It prints one JSON object with an `accounts` array sorted by label. Each account contains `id`, `label`, `provider`, `created_at` and `latest_conversation_updated_at`. The last field is the newest stored `updated_at` among conversations where the account owns a segment, or `null` if there are none. A shared conversation counts for every account that owns a segment in it. An initialized hub with no accounts prints `{"accounts":[]}`.

`spar account remove <label>` deletes an unused label, its access grants and its cross-account resume switch on this device. If any hub data or connector settings reference the account, spar lists the tables and row counts and leaves everything in place. For remote chat accounts, use `spar remote revoke <client>`.

The JSON result includes the account ID, label, number of grants removed and `synced`. If `synced` is true, run the same command on each paired device. Hub sync does not propagate account deletions.

`spar account attachments-missing <label> [--limit N] [--after ID] --json` reads the existing hub as the local owner. It lists only segments owned by that account with files still marked `missing`. Each entry in `conversations` gives the segment’s `native_id`, the conversation’s `updated_at` and the number `missing`. Files marked `inaccessible` are excluded. Results are sorted by native ID, with 50 per page by default and a limit of 1 to 500. Pass `next_after` as `--after` to continue after that ID. A null cursor means you reached the end. An unknown label is an error.

### History quarantine

Synced chats, imports and session captures stay searchable, with a source and a trust marker. Players cannot recall quarantined messages, even with deep recall. Local spar runs and approved memory remain available. Restart running connectors and runners when upgrading. Older processes cannot pick up new recall rules until restarted. The version 11 to 12 upgrade checks for 32 MiB of free space and records only local spar runs, without copying the database. Messages without a release record stay quarantined. Resume excludes held messages and their files.

Imported messages keep the segment source `chatgpt-web`, `claude-web` or `gemini-web`. All other imports count as `export`, including those labelled as captures or `spar-app`.

Review the conversation first. Releasing text makes it eligible for player prompts under existing grants. The owner can run `spar history release <conversation-id>` or release all current messages from one source with `spar history release --source chatgpt-web`. Use `spar history show --checkpoint=<id>` and `spar history release --checkpoint=<id>` to inspect and release only the checkpoint, even when a conversation has the same ID. Type `release` at the terminal prompt to confirm. Piped input is refused. Use `spar doctor` for source names and message counts. Messages synced from other computers have the source `sync`. Release applies on this device only. Later messages and edits need fresh review. A conversation stays marked quarantined while any message is held.

Add `--messages-only` to share the current held messages while keeping held files and checkpoints private.

```sh
spar history release <conversation-id> --messages-only
spar history release --source chatgpt-web --messages-only
spar history release --account=<account> --messages-only
```

The preview counts messages and held attachments without listing file names. Every player and app with access to those chats can read the released messages. There is no undo command. Type `release` to confirm. Only the account form accepts `--yes`. You cannot combine this option with `--checkpoint`. Messages that arrive or change during confirmation stay held. Release on arrival settings stay the same. Repeat without `--messages-only` to review and release the files later.

For both normal and messages-only releases, the owner must approve synced messages separately on each computer. Use `spar history release --source sync --messages-only` on that computer to release the synced messages and keep files held.

Use `spar history standing on <source>` or `spar history standing off <source>` to release new and edited messages from that source on arrival. Every source is off by default. For ChatGPT, Claude and Gemini, only messages added or edited in the web sync's own import transaction qualify, even if the chat is labelled as an export. The sync reads a regular file named `websync.jsonl` in its private run folder (`~/.spar/websync/.run-*`). The open file must match the folder entry. Symbolic links, hard links and replaced entries do not qualify. On Windows, a zero file ID prevents release on arrival because spar cannot verify the file. This does not protect against a program running under your own login. A chat rename restores a release only when the recorded source still matches and is enabled. Withdrawn releases and older queued releases without proof of a rename stay held. Attachments, older held messages, separate exports and messages from another computer stay held. Only the owner can switch it, by hand in a terminal.

A chat saved by an app is readable for that app's account only if the same account saved it on this computer and still holds it. App chats saved before this rule in a hub that ever used sync are hidden from players and apps, and so are chats saved by an older spar. `spar history release --account=<account>` shows how many such chats the account has, asks, and releases them all. Add `--yes` to skip the question in a script. The command is refused inside a player or an AI session.

Use `spar runs audit` to see release times, targets and counts. Chat connections and players have no release tool.

### Search history and memory

Use `spar history search "<query>" --as Work` or `spar memory search "<query>" --as Work`. The same search runs in `spar_search_history` and `spar_search_memory` over MCP. Results include an excerpt, source references, and a `match` label.

- `phrase` means the query words occur together in order.
- `exact` means every query word occurs in the result.
- `partial` means some query words occur in the result.
- `fuzzy` means a prefix, joined or split word, one-letter spelling change, or verified alias helped find it.

Results rank in tiers: the literal phrase, then neighbouring query words found together (corrected spellings count), then all query words anywhere, then the rest by how many query words they hold. SQLite BM25 breaks ties. Where the results came from only breaks ties inside a tier, with one exception for names. A query is a name when it has a verified alias, two neighbouring capitalized words that are not common English words (`Blue Lake`, but not `Where is Paris`, `Did I` or `Should I`), or one typed word that splits into two halves of at least four letters (`bluelake` and `blue lake`). A split form makes a name only when the account's results hold it at least as often as the typed word, so `filename` in a hub full of coding sessions stays an ordinary word. spar counts both forms in full, up to 100,000 results, so two common forms never tie at a cap, and a typed word past 100,000 results is an ordinary word. Joining two typed words never makes a name: `front end` next to a more common `frontend` is an ordinary search, and a lowercase `blue lake` needs capitals or an alias to count as a name. For a name, chat-app results that hold it come before coding sessions and match transcripts that hold it. For a name of several words, holding it means the literal name, a verified alias, or neighbouring words (corrected, joined and split spellings count) covering all of its words but one, with at least two words that are not common English words. So for `The Blue Lake`, a chat saying `the blue part` does not hold the name, and for `Blue Lake`, a chat saying `bluelake` does. For a one-word name such as `bluelake`, it means the word in any spelling. Chats with the words scattered, or with only one word of a longer name, never jump ahead of a phrase. Searching for `Blue Lake Developments` can find messages that say `Blue Lake Granite Supply`, and `bluelake` can also find `blue lake`.

spar first runs the literal search: every query word for ordinary queries, or the whole name in chats for names. Only when that returns fewer results than the page limit does it try prefixes, joined and split words, and spelling changes, for queries of up to 16 distinct words. Vocabulary expansion is capped at 64 candidates, including up to eight prefix completions per word. Completions come from the first 512 terms after the prefix in alphabetical order, most common first, and spar keeps checking them until it has eight that the account can see. One search checks at most 1,024 completions in total across all its words. Split halves have at least three letters. Spelling changes apply to words of 3 to 32 letters. Words in the Latin alphabet used by English get the fullest correction. Common English words such as `the`, `what` and `about` still count in phrases, in neighbouring pairs and in all-words matches, but never find a result on their own and get no corrections. Every candidate spelling is checked against the results the acting account can see, with the same filters, so corrections and completions never depend on projects, local-only messages or memory that the account cannot read.

A colon is FTS5 syntax only after the column name `content`, and a caret only at the start of a word, so `Re: Blue Lake`, `10:30 meeting` and links search as plain words. Use explicit FTS5 syntax, such as a quoted phrase or `concrete AND paint`, for strict matching. If an explicit query does not parse, spar searches its words instead. Only a query with no words left reports "Invalid FTS5 search query."

Both commands accept `--project`, `--provider`, `--account` (source account label), `--since`, `--until`, and `--limit` (default 10, maximum 100). Over MCP, the page also reports `total` and `has_more`. A short page gives the total directly, and a full page counts the same expanded search without working out spellings again. Dates and timestamps are inclusive UTC. A date without a time means midnight UTC. All matching uses the acting account's existing read grants. Remote memory search still requires verified memory.

### Search aliases

From the owner's terminal, link two names for the same person or company.

```sh
spar alias add "Blue Lake Developments" "Blue Lake Granite Supply"
spar alias list
spar alias verify <id>
spar alias remove <id>
```

The local MCP tool `spar_propose_alias` takes `name` and `other_name` and submits a pending link. Remote connections do not get this tool. One account can have at most 100 proposals waiting. Further proposals are refused until the owner verifies or removes some. The owner can find their IDs with `spar alias list`. Links added at the terminal are verified immediately. Only verified links expand searches. You can add more links to form a group, and a search for any name in the group searches the others. Aliases apply across the local hub and stay in its database. Canonical export and hub sync omit them. Project grants still govern which results can appear.

Checkpoints may use `--conversation <canonical-id>`. Repeat `--completed`, `--decisions`, `--facts`, `--open-issues`, `--next-actions`, `--files` and `--source-refs` to add items. Resume accepts the same conversation selector and defaults to the project's most recently updated conversation. It uses the latest checkpoint for that conversation or the project, plus verified project memory and permitted global memory. Archived messages and memories appear as reference material. `--budget-chars` limits the compact JSON package in JavaScript string characters (default 12,000). If space runs out, resume shortens instructions or the objective and includes only items that fit. It returns an error if the metadata alone exceeds the budget.

Run `spar doctor --brief` in a terminal for the owner's report, including other computers, held counts over the past two weeks and the earliest held date in that period. Connected apps can call `spar_health` for scoped sync checks, the latest readable message date and missing file counts. The separate `held_back` field is true when a newer saved message is more than an hour ahead of what the app can read, false when the comparison shows no such delay and null when the comparison is unknown. Apps receive no held dates or counts. Another account's private saves are excluded, as are local-only messages for remote readers. `spar_enterprise_context` summarizes verified notes, projects, recent chats and coverage within a token budget. Check `partial` for incomplete results.

For both tools, `as_of` is when the app read its snapshot. Totals, including zero, and held flags, including false, describe that moment. Only messages readable then count toward missing files. A held flag can reveal the existence of a single newer message. Hiding, changing trust in or deleting an unnamed message later can leave its contribution in the reply.

Before remote delivery, spar checks the connection, permissions, projects, accounts and sources, including those with zero missing files. It also checks each named item and the evidence for its visibility and ownership. A timeout returns no data.

Source states and dates, like totals, are facts as of `as_of`; the final check must return “Access changed” if the account changes or any recorded evidence is withdrawn, edited, becomes unreadable or falls out of scope, but later arrivals and newly readable, released or relinked items may wait until the next call, even if they would change a source’s state.

Spar reads web sync status separately from the database snapshot. If only that status changes, spar retries once within the original 25 seconds. A second change returns `Access changed`.

Existing projects require an explicit grant to read or import into them. Importing a new project grants it to the importing account. The `global` grant covers global memory and history stored without a project. Agent memory also requires the matching owner account. Ask a connected chat to “continue my Blue Lantern chat” or run `spar history resume "Blue Lantern"` as the host owner. The connector calls `spar_resume_context` with `chat` set to the title or part of it. Exact titles take precedence, and tied matches return a choice of conversation IDs. Use `conversation` in the tool or `spar history resume --conversation <id>` in the terminal to pick one. Resume fills the budget with project instructions, the checkpoint, recent messages, verified memory and available archived file text, in that order. Named resume puts linked memories before project memories. File entries report missing copies and explain when the budget cuts file text short or size and redaction limits prevent including it.

The receiving connector needs a history grant for the project, or `spar grant "Fixture Claude B" global` on the host for unfiled chats. A private remote bridge must be configured for all-project scope before granting global history. For cross-account resume through a local Claude connector, run `spar history cross-account-resume "Fixture Claude B" on` on the host. This is off by default and is checked on each resume. Use the same command with `off` to revoke it. Approved remote connections on claude.ai and phones use the same grant and project scope as remote history search. They can resume granted chats with cross-account resume off. Remote resume excludes the Chats project and local-only material.

## Project files

Register folders you own and scan them from the local CLI. Use an existing project name.

```sh
spar project folder add Garden ~/garden-notes
spar project folder list Garden
spar project files scan Garden
spar project folder remove Garden ~/garden-notes
```

Spar records the resolved folder path. Keep shared folders outside system folders, `~/.spar` and the hub. A folder with a `.git` entry anywhere under it is refused, as are paths within `.git`. You can share a subfolder of a working tree that meets these rules. The scan skips hidden entries, `node_modules`, links and files larger than 5 MiB. It records relative path, size, modification time, SHA-256 and whether the file is UTF-8 text or binary. The hub keeps metadata and a search index of filenames and text files up to 1 MiB. The index holds search terms only, not a copy of the text. Search excerpts and file reads use the originals. Share only folders whose filenames and indexed text you want granted clients to see.

Run the scan again to refresh changed files and mark removed files missing. Missing files drop out of list and search results. Removing a folder unregisters it and removes its metadata and search entries. Your source files stay in place. Folder registrations and file indexes are local hub data and are outside canonical export and restore.

- `spar_list_project_files` takes `project`, an optional `path_prefix`, `limit` and `offset`.
- `spar_search_project_files` searches filenames and indexed text for a literal phrase in `query`. Use `project` to narrow the search, with `limit` and `offset` for pages. Results include a line excerpt from the original file when it still matches the scan, or the relative path otherwise.
- `spar_read_project_file` takes `project` and `relative_path`. If the path is shared from multiple folders, pass the `folder_id` from list or search. Use `start_line` and `end_line` for an inclusive, one-based line range. Each page returns up to 64 KiB of text locally. Pass `next_offset` as `offset` with the same arguments to get the next page. The offset counts UTF-8 bytes within the selected range.

All three tools require project grants and include the project ID, folder ID, relative path, SHA-256 and scan time for indexed files. Reads check the live path and content hash. If the file is missing or unsafe to open, the read reports `missing`. If the contents changed, run the scan again. Binary files can appear in list and search, and reads return their status without content.

## Owner maintenance and portability

```sh
spar grant revoke Work Garden
spar grant revoke Work global
spar grant revoke Work --project-id <id>
spar history delete --conversation <id>
spar memory verify <id>
spar memory reject <id>
spar memory correct <id> "Updated fact"
spar memory delete <id>
spar hub rebuild-index
spar hub compact
spar hub redact --dry-run
spar hub redact
spar hub export exports/hub.jsonl
SPAR_HUB_DIR=/path/to/empty-hub spar history import exports/hub.jsonl
```

Every command that takes a project also takes `--project-id <id>` in its place, or in place of `--project` and `--recall-project`. For `spar history capture`, use one `--map <folder>` with `--project-id <id>`. A plain value that is the name of one project and the ID of another is refused, and both projects are listed.

These commands act as the local owner. Use `--as` for account-scoped imports and omit it when restoring a full export. Export takes a consistent snapshot of accounts, projects, history, attachments, memory, checkpoints and grants. It creates a new file with mode 0600 on POSIX. Create its parent folder first and keep the export private. Capture cursors, local folder mappings, import reports and source-ID mappings are local database metadata. They are outside the canonical export.

History deletion removes the conversation, its segments, messages and attachments from the hub and clears references from memory to deleted messages. Memory and checkpoints survive with their conversation links cleared. The original provider files stay in place. Reimporting the original archive can restore deleted history. Verify and reject apply to pending memory. Correct creates a new verified entry linked to the old one, which becomes rejected. Delete removes the memory and clears links that superseded it. Rebuild refreshes the history and memory indexes from the stored records. Rescan a project to refresh its file index.

MCP clients can propose pending memory, save checkpoints and link segments. Owner maintenance is available through the local CLI.

Before upgrades that can change existing hub data, spar saves a consistent copy next to the database. The version 7 to 8 and 8 to 9 upgrades only add schema objects and indexes and skip the copy and search index rebuild. Read-only opens, such as recall, never upgrade. On an older hub they stop with "The hub needs an upgrade before it can be read. Run: spar hub status". Any later upgrade makes the copy again unless that step is marked as leaving data alone. The name includes the old schema version and a UTC timestamp, for example `spar.db.pre-v2-2026-12-03T12-30-00.000Z.bak`. The backup and the WAL and SHM files use mode 0600 on POSIX systems.

### Removing passwords and keys

History import and Claude Code and Codex capture replace recognized credentials with `[redacted]` before storage and indexing. This covers message text, the archived original event (`raw_json`), UTF-8 and byte-order-marked UTF-16 attachments, memory, checkpoints, titles, notes and project instructions. JSON is rewritten one string at a time, so numbers, spacing and unchanged strings keep their exact bytes. Capture reads an unfinished last line again from the session file and does not store its bytes.

Redaction covers private key blocks, bearer tokens, JSON Web Tokens, common service keys, authorization and cookie headers, and credentials in URLs. It also recognizes credential fields in JSON, YAML, command options, query strings, connection strings and shell assignments. This includes JSON bearer fields and PowerShell environment assignments. Explicit password fields can hold short or word-only values. Spar omits a created file copy when it detects credentials in UTF-8 or byte-order-marked UTF-16 text. It keeps the file metadata and checksum. Spar recognizes SMTP `pass` fields, `X-Auth` and subscription-key headers, `curl -u`, and the short password options for MySQL clients and sshpass. The values of secret-named environment variables are matched wherever they appear, with exceptions for recognized metadata such as service endpoints, header names, credential file paths, password prompts, scopes and provider names. Spar keeps variable references and member expressions. It checks string items in credential lists and gives redacted JSON keys distinct names if they would otherwise collide. Redaction is best effort.

To clean a hub that already holds credentials:

```sh
spar hub redact --dry-run
spar hub redact
```

The dry run changes nothing. It prints how many values each kind of pattern found and how many rows hold them, never the values. The pattern names are `assignment`, `api_key`, `aws_key_id`, `basic_auth`, `bearer`, `environment`, `field`, `github_token`, `google_api_key`, `header`, `jwt`, `option`, `parameter`, `private_key`, `service_token`, `slack_token`, `unfinished_line` and `url_credentials`. `unfinished_line` counts unfinished session lines that older versions stored next to a capture cursor. A large `environment` count can mean that a secret-named variable in your shell holds an ordinary word.

Without `--dry-run`, spar first saves a private copy next to the database, named like `spar.db.pre-redact-2026-12-04T12-30-00.000Z.bak`, with mode 0600 on POSIX. It then replaces the values and rebuilds both search indexes in one transaction, and compacts the database and WAL afterwards. The copy still holds every original password and key. The command prints its path and says so on standard error. Check the result, then delete the copy yourself. A run that finds nothing makes no copy. If anything fails before the commit, nothing is changed and the copy is removed again. The command also lists existing hub backup and staging files that may hold the original text. Check them and delete any you no longer need once all hub sessions have closed. If another hub session is open, the redaction is saved but compaction is refused. The command still prints the report and the backup path, then exits with status 2. Close the other sessions and run `spar hub compact`. The run holds the write lock from its start to the commit, so a capture or an MCP write at the same time can fail as busy. Run it while nothing else uses the hub.

Spar recognizes the table format from `Get-ChildItem env:`. The report counts attachments that could not be scanned separately from redaction matches. BOM-less non-UTF-8 and other binary attachments, project file indexes, the original provider files, old exports and system backups are not touched. Memory and checkpoints that an MCP client or `spar checkpoint save` writes are stored as given until the next `spar hub redact`. Record IDs, account labels, project names, checkpoint file paths and source references are never rewritten. A match keeps its own ID inside its record while the rest of the record is redacted. Unfinished session lines stored by older versions are dropped, and capture reads them again from the session file.

### What deleting means

Deleting removes rows from the hub. SQLite uses `secure_delete` to overwrite deleted row data in database pages. Copies can remain in the WAL until a checkpoint, in pre-migration backups, in old exports, in the original provider export and in system backups such as Time Machine. `spar hub compact` checkpoints the WAL and vacuums the database. Full-text search indexes can keep traces of old text. To refresh the indexes from the remaining records, run `spar hub rebuild-index` before compacting. You manage deletion of your old exports and backups.

## Conversation branches

`spar_get_messages` takes a conversation ID, a segment ID in `segment`, or both. Use `view: "all"` for every message in segment and position order, or `view: "active"` to follow the parent chain from the current leaf. `spar_resume_context` accepts the same `view` option, and the CLI uses `spar resume --view active`. The default is `all`. Results report `message_view` and `has_branches`. An active view uses position order for legacy segments with no branch metadata. If branch links exist but there is no usable route from the leaf, the result sets `active_path_unavailable` and omits that segment's messages.

## Connect an AI account over MCP

The server uses stdio on this computer. It fixes the acting account at startup from `--as`, or from `SPAR_ACCOUNT` if you omit the flag. Register the account before connecting. Add project grants for any history you want it to read outside Chats.

spar works in any chat out of the box. A local connection (`spar mcp --as <account>` on this computer) runs everywhere by default: in every project, in projects created later and in chats with no project. There is no grant step. Create a separate account label for the app and connect it:

```sh
spar account add local "My chat connector"
spar runs grant "My chat connector" Garden continuity:history:write
```

The history write grant is optional and allows write-only app chat saves. History reads still follow `spar grant`. To connect Claude Desktop, Claude Code or Codex, see [Add spar to a chat app](#add-spar-to-a-chat-app) below.
The second grant is optional and allows write-only app chat saves. For Claude Desktop, add a `spar` entry to `mcpServers` in the local app configuration. Use the absolute path to Node as `command` and `["/absolute/path/to/spar", "mcp", "--as", "My chat connector", "--machine", "Office PC"]` as `args`. Claude Code and Codex use the same command below. Node 22.24 or later in the 22 line, or Node 24 or later, is required for these hub tools.

Runs everywhere is one setting per account, not a row per project, so new projects are covered. Change it with `spar runs everywhere <account> on|off`, and see the current setting with `spar runs everywhere <account>`. Removing an account deletes its setting, so if you remove an account and add it again under the same label, runs everywhere is back on. Turn it off again if you want it off. With it off, the account goes back to per-project `continuity:run` grants from `spar runs grant`, and grants you added before keep working. Remote connector accounts (claude.ai, ChatGPT or a phone through the tunnel) never run everywhere and `spar runs everywhere` refuses them. They keep explicit per-project grants.

This is a deliberate choice: with runs everywhere on, a local account sees the name of every project in `spar_list_projects` and can file runs into any of them, including projects whose history it cannot read. Running in a project does not let it read that project's history. History reads still need `spar grant`.

Only `spar mcp` on this computer counts as local. Anything that can start `spar mcp --as <account>` on this computer counts as the owner. Every other caller, including the remote connector and any code that does not say it is local, gets the remote rules.

With the history write grant, `spar_save_conversation` defaults to saving after using spar. To save every chat reply even when spar was not called, turn on save-after-every-reply for that account with `spar runs save-every-reply <account> on` (or `off` to turn it off, and omit `on|off` to view the setting). New accounts start with save-after-every-reply off. A one-time migration turns it on only for accounts that already held a history write grant before this setting existed. In both modes, spar asks the app to send every visible user and assistant message not yet confirmed saved (overlapping messages are safe), reusing the same granted project, stable chat and message IDs, and zero-based positions. Server-side deduplication uses `(segment, position, role, sha256(content))` when the app supplies a position. Older clients that omit the position use message IDs. Spar cannot detect temporary or incognito chats: asking the app to skip them is only an instruction to the model, and spar cannot verify or enforce it. Export history also covers chats and messages the app did not save.

The account must also have a local provider: `local`, `claude`, `claude-code`, `chatgpt`, `codex`, `gemini`, `anthropic`, `openai`, `google`, `openrouter`, `grok`, `xai` or `cursor`. An account with any other provider, such as `remote` or a name spar does not know, gets the remote rules even over `spar mcp`: no runs everywhere, no Chats history and no `spar_request_run_access`. Use `spar account add local "<label>"` for a chat connector.

### Chats with no project

`spar_list_players`, `spar_plan_run`, `spar_consult` and `generate_image` accept no project. `spar_start_run` takes only the plan ID. A run from a chat with no project is filed under a built-in project named Chats, created on first use. Its history is shared with the local accounts on this computer. Images from a local account's chat are filed under Chats too, even when runs everywhere is off for that account, because an image is not a run. Chats is created only when the image record is saved. An image from a remote account used over `spar mcp` is not filed under Chats, because that account cannot read it. It is filed the same way as an image made with `spar image` in a terminal. Remote run plans and consultations still require a project; remote image access uses its own account opt-in.

Chats is never part of a remote account's history. A remote account's global history grant (`spar remote grant <client> global`) covers only history with no project and global memory, not Chats, so project-less runs and images from local chats stay on this computer.

### When runs are refused

When a run tool (`spar_list_players`, `spar_plan_run`, `spar_start_run` or `spar_consult`) cannot run, the refusal says why and what to do:

- Unknown project: no project has that name or ID.
- Runs everywhere off (local accounts only): "Ask to turn runs on with spar_request_run_access, or run: spar runs everywhere "<account>" on", then on its own line "Runs are off for <project> on this connection (<account>).". A chat with no project reads "chats with no project" in place of the project name.
- Remote connections without a grant: "Ask the owner to run: spar runs grant "<account>" --project-id "<project-id>" continuity:run", then on its own line "Runs are off for <project> on this connection (<account>).".
- Runs paused: `spar runs pause` is on for every project. The message names `spar runs resume`.
- Approval waiting: `spar_start_run` returns `status: "approval_required"` with the `spar runs approve <plan-id>` command.

Except for a local account over `spar mcp`, an unknown project and one the connection cannot read get the same message: "No project with that name or ID is available". Names of other projects are not confirmed. In every refusal the command or instruction comes first and the names of projects and connections last, because the whole message is masked and the mask can hide the rest of a line.

`spar_list_projects` lists every project with `runs: true` for a local account that runs everywhere. Otherwise it adds a short `runs_hint` to each readable project where runs are off, with the command to run.

### Asking from inside a chat

`spar_request_run_access` (with a `reason`) lets a local chat ask you to turn runs everywhere back on. It is listed only on local stdio connections (`spar mcp`), only for a local account whose runs everywhere is off, and never for remote accounts. spar shows a prompt on this computer:

- macOS: a dialog with Allow and Don't Allow. It gives up after 60 seconds.
- Windows: a Yes and No popup from `WScript.Shell`, shown through PowerShell with No as the default. It closes after 60 seconds. This has not been tried on a real Windows PC yet.
- Linux, or when no prompt can be shown: the tool refuses and gives the `spar runs everywhere <account> on` command to run instead.

The prompt shows only the account label and the chat's reason as quoted, untrusted text. Line breaks, double quotes and hidden formatting characters are removed from the reason, and it is cut to 300 characters. Allow turns runs everywhere on for that account, exactly as `spar runs everywhere <account> on` does. Don't Allow or no answer leaves runs off. The tool never grants history access, history write or any other permission. spar shows one prompt at a time and at most 3 prompts per account per hour. Over the remote connector the tool is not listed, and a call to it is refused with the `spar runs grant` command. If the chat app closes while the prompt is open, spar closes the prompt and grants nothing. Each Allow is recorded with the account and time, and `spar runs audit` lists it as a `run_access` line with the event "allowed by prompt".

Call `spar_run` with just a task to pick players and start a run. You can also give it up to four distinct player IDs. Use `spar_plan_run` to preview an explicit roster, then call `spar_start_run` with the plan ID. Fast runs answer in parallel, then the first player closes. Pass `closer: false` (or `rounds: 1`) to `spar_run` or `spar_plan_run` when the user wants each player’s own answer once, with no combining or final word. The result includes each answer and a short notice. For example, ask ChatGPT and Gemini what the fictional Lantern Relay’s signal flag is for and pass `rounds: 1`. Set `mode: "relay"` to take turns in roster order, with one turn per player by default. Giving `turns` or naming a `closer` also selects relay. The closer must be in the given roster and takes the last turn. Short plans warn which players will miss a turn. In a multiplayer relay, every prompt identifies the current player and includes the roster, speaking order and web access. Provider names include profile labels where needed to tell players apart. Skipping an automatic player can change the previewed prompt. It includes the latest redacted reply from each peer in `peer_answers` when available. `spar_list_players` reports the four-player cap and suggests up to one available, signed-in player per provider from the current page, ranked by remaining usage.

Automatic picks choose two available players from different providers. For reviews, checks, audits, proofs, plans, design, architecture and hard reasoning, spar names the paid Claude API Fable player with its price and does not seat it. spar ranks CLI players by remaining usage. The always-player is off by default. Use `spar runs always-player <id>` to add a default player when it is available and there is room, or `spar runs always-player off` to turn it off. If a Fable pick fails a later budget check, spar skips its remaining turns. Plans and run status explain picks, additions and skips. Use `fable` when the user asks for Fable. Player arguments (`players`, `closer`, `player`) also take the plain names users say, in any case: `chatgpt`, `gpt` or `openai` for `codex`, `astra` for `codex:gpt-6.3-astra`, `google` for `gemini`, `anthropic` for `claude`, and `fable` for Claude Fable 5.2 on your Claude subscription (see "The name fable" below). A profile is kept, so `chatgpt@work` is `codex@work`. spar stores and reports the real ID, and a plan notes each rename. `spar_list_players` shows each player's `aliases` and a `player_names` line. Every player refusal says why (an unknown name, not allowed in connector runs, no lockdown pass, the plan limit or Claude API budget used up, or not signed in at the last sign-in check) and lists the player names that work right now. An unknown name also gets the list of plain names. If a named Claude API budget player is unavailable, spar refuses or stops the run and asks the calling chat to check with the user. Web access is disclosed for each player. Capped OpenRouter players play with search off.

### The name fable

The plain name `fable`, in chat connectors and in the terminal, means `claude-fable-5-2` on a signed-in Claude subscription account with room: its general week is below the weekly stop, its Fable week is below 100%, and no stored five-hour limit is used up. An account that would bill paid extra usage has no room. In chat connectors, and in the terminal with `--code` or `--no-tools`, neither does one under managed Claude settings (`--allow-managed-claude` permits it for `--code`). Of several, the one with more Fable room plays, and on a tie the default account. An account whose Fable week was never read comes after those with a reading, and is still tried before a refusal. In chat connectors an account that another run holds comes last. With no room, spar refuses, names each account with what stops it, and the reset time when that is a used-up limit, and says that `anthropic:claude-fable-5-2` (Claude API budget, paid) can be named in full. It never swaps in a paid player. A full player name always means exactly that player. A refusal of the paid player for its budget names the subscription way. `spar_list_players` shows each Claude account's Fable week, its reset and what `fable` means now: an account that can start at once, or none while runs are paused, spar is stopped or every account with room is busy. When a check fails before the first turn (sign-in, limit or model), a `fable` without an account moves to the next account with room, and a notice says so. With none left, spar refuses with the reason for each account. A name with an account, such as `claude@work:fable`, never moves and is refused. No other model plays in its place. Automatic picks do not follow this rule. `spar runs always-player` refuses the plain name and takes the paid player only as `anthropic:claude-fable-5-2`. A setting stored earlier stays as it is.

A connection that may read no project gets `hint` beside the empty list from `spar_search_history` and `spar_list_runs`. `spar_list_runs` also lists the runs the connection started itself.

Chat-app runs automatically give players a quoted recall brief when there is something to share. The brief includes the latest project-level checkpoint and verified memories from the run's project. Global memories and shareable history must match at least two distinct task terms or 40 percent of the terms, whichever is higher. For two terms, both must match. A one-term query searches only the run project. Among hits that meet this floor, spar keeps hits with at least half the best FTS5 BM25 relevance in their category. Deep recall on a full-access local connection can include pending global memories when the account has a global grant. Pending memories are ranked separately and listed after verified entries with an unreviewed label. Rejected and superseded memories, local-only messages, match artifacts and spar plan turns are excluded.

Recall is on by default with approved memory from this project and, where this connection is allowed, matching past chats from this project and approved general memory. Deep recall happens only when the calling chat passes `recall: "deep"`; no task wording turns it on. Deep recall doubles the item limits and checks projects the caller has history access to. spar removes steering words from the deep recall query. The calling chat's `recall` argument is the primary control: spar tells the chat to pass `recall: false` whenever the user asks, in any wording, not to use their memory, history or past chats, and `recall: "deep"` when they ask it to dig into their memory or past chats across projects. Wording detection is only a backstop, and it can only turn recall off: a negation anywhere (such as “not,” “never,” “nevermind,” “scratch that,” “cancel,” “aside,” “bypass,” “block,” “zero,” “forgetting,” “declining,” “dont” or any word ending in “n't”) together with a memory noun anywhere (“memory,” “history,” “recalling,” “remember,” “archives,” “what we discussed,” or “my chats,” “recent sessions,” “our earlier design discussions” and similar) turns recall off, with no technical exemption. Fresh-start phrasing such as “start fresh,” “from scratch” or “clean slate” turns recall off on its own. If wording turns recall off by mistake, the chat passes `recall: true`. Off wins, fails closed and the run reports it, so “I can't recall the name” is off too. Every plan and run result has one recall notice that names the mode used and says in plain words how to change it. Global memory needs the caller's global grant. The full rule is in docs/DESIGN.md under “Recall steering.” An explicit `recall: false`, `recall: true` or `recall: "deep"` takes precedence over task wording. True selects standard recall and "deep" selects deep recall, with a notice when either overrides an opt-out in the task.

Standard recall searches the run's project history and approved memory. Only deep recall searches wider: other projects with a history grant, and unfiled chats with a global grant. Recalled messages need a history grant on their project, the run's project included, as `spar_search_history` does. A connection with only run permission gets the checkpoint and approved memory, never history. Remote full-access accounts receive approved memories and shareable history messages within these rules, including unfiled chats with a global grant. Remote accounts cannot read Chats history. The run project takes priority among relevant history matches and messages from deep recall identify their project. A plan discloses the history scope and warns when deep recall may include unreviewed memories. A new plan is required if that scope would widen at start, including a new global grant or a new history grant on the run's project for standard recall.

When no project is specified and the task names one project this connection has a grant for, standard recall reads that project and the recall notice says so. For example, "Recall: on, using the Lanternfish project, named in your request." An authorized Chats project remains the run container. Without Chats access, the named project can host the run if the connection has a run grant there. The title must appear as whole words in any case. Only projects the connection has a run grant for or, on non-runs-only connections, a history grant for count (every project on a local connection with runs everywhere on), so naming a project never widens past granted projects. When the task names more than one such project, spar uses none of them and a notice asks the user to name one. The plan pins the project in its history scope, and `spar_start_run` refuses with a request for a new plan if that grant is gone. Deep recall and runs with a project are unchanged. Other connections also see up to five short, redacted source names from history they have a grant to read. An empty brief produces a notice in deep mode. Gemini can include recalled text or attached evidence in its web searches, and the plan discloses this when applicable.

Pass `files: ["estimate.txt"]` to quote scanned project files. Pass numeric file IDs directly in `files`. Set the separate `folder_id` field to resolve all path selectors within one folder. Use numeric IDs to select files across folders. Planning resolves each selector to an indexed file. File evidence requires access to `spar_read_project_file`, its history grant and a current scan. Players receive the full text of each attached file. Stored attempts reference attached files by ID, name and scan hash. Gemini receives the full prompt through standard input. Run `spar runs probe gemini` again after updating to this prompt format. A plan preview lists the context options. spar reads the context when the run starts. Starting a plan with no context arguments keeps its settings. If approval is off, `spar_start_run` can change `recall`, `files` and `folder_id`. Enabling recall or deep recall on a plan that did not have it requires a new plan. For an approved run, set the options when planning.

After a run, `spar_get_run_result` includes `turns`, with replies in the order played. If a fast closer repeats its own opening after trimming whitespace, its closing turn carries `repeat_of` with the opening’s turn number and omits the repeated reply. Results for a single parallel round and for a repeated close put the answer text in the opening turns and leave the combined result empty. Each has `player`, `turn`, `round` when known, `reply` and `next_offset`. Pass a turn's `next_offset` as `offset` with its `turn` to continue reading it. Remote results shrink the turn and player pages to fit the response limit, and `next` says how to page. Multiplayer results also keep `player_replies` with each answering player's latest turn and reply. A fast closer's latest reply is its closing turn when it gives a new answer. Each reply includes its `round`. If the player failed or was skipped on a later scheduled turn, the earlier reply carries `stale: true` instead. Pass a player's `next_offset` as `offset` with its `player` ID to continue reading that reply. Without `player` or `turn`, `offset` advances the run result and the individual replies start at the beginning. Save decisions with `spar_propose_memory` or `spar_create_checkpoint` where available, then use recall in a later run.

Player lists report `signed_in: true` when access was verified, `false` when the check found no valid sign-in or key, and `null` when the status is unknown. For `null`, read `signed_in_note` for the reason, such as a pending check or a check that ended without a result. For a Claude account, the note after a check without a result also gives the last result, and `signed_in` stays `null`. While a new check of a Claude account is still running, `signed_in` can show the last result, and `signed_in_note` says so. `spar_list_projects` reads current projects and grants on each call, including from a local connector left open while projects are added.

Codex web-search item starts, Claude WebSearch tool-use blocks, and Gemini Antigravity search tool step updates produce a short search notice. The terminal, connector run status, turn events and progress notifications use the player name. Builds that provide no search-start signal show ordinary thinking progress. Search queries are excluded from the progress notice.

Elapsed time stops at a terminal interrupt or connector cancellation request. Use `elapsed_s` in run status, events and results to read the elapsed time.

`spar_get_run_events` reports each turn's full `reply_chars` count. Use its `sequence` and pass `next_offset` as `text_offset` until there is no next page. Remote calls use smaller pages. `spar_get_run` calls without a `since` marker report structured CLI tool failures from each turn’s latest attempt as `tool_errors` counts by kind. On the timed-wait path, apps that schedule a later call can use `poll_after_s`.

The remote audit log at `~/.spar/remote/audit.jsonl` records tool calls with time, client ID, tool, project ID when available, result and response bytes. It also includes:

- `progress_token` indicates whether the call supplied a non-null progress token.
- `accept` summarizes the accepted media types as `json+sse`, `json`, `sse`, `other` or `none`. Media types with quality zero are excluded.
- `protocol_version` uses the request's MCP protocol version when supplied in the MCP date format, then the last negotiated version for that client, then null.
- `response` records `json` or `sse`.
- `progress_sent` counts progress notifications written by the bridge.

Each successful `initialize` adds a session entry (`event: "initialize"`) with `client_name`, `client_version`, `capabilities_declared` and `capabilities` (keys only, capped at 32), and each `tools/list` call adds an entry (`event: "tools_list"`) with `tools_hash`. The audit omits capability values, request and reply content, progress token values and raw header values.

When the remote connector answers a call with HTTP 503 "Remote service unavailable.", the audit adds an `event: "unavailable"` entry that records why, with a short `site` code such as `bridge_inactive`, `front_worker_closed` or `worker_refused_retiring`, plus the `generation`, `switched_ms_ago` (milliseconds since the last worker switch, or null), the JSON-RPC `method` (`GET` for an event stream, `unknown` before the body is read) and, for an exception, only its class name as `error_class`, at most 60 entries a minute. `spar remote status` shows `unavailable_count` since start and `unavailable_last_site`.

If the Tailscale Funnel (or the named cloudflared tunnel) ends on its own while `spar remote start --private` runs, spar remote keeps its local server and workers running and starts the tunnel again, waiting 1, 2, 5, 15 and 30 seconds and then 60 seconds between tries, with no limit. Each try first repeats the start checks (Tailscale signed in, Funnel allowed, same host and port) and a failed check counts as a failed try. A tunnel that stays up for 5 minutes starts the waits over. `spar remote status` shows `tunnel` (`up`, `down` or `restarting`), `tunnel_down_since`, `tunnel_restarts` since start and `next_tunnel_retry_at`, and the start log gets one line per try and one when the tunnel is back. `spar remote stop` or a signal still stops everything with no restart. Runs-only quick tunnels are not restarted.

Use `spar_consult` for one player and one question. For a longer task, pass `solo: true` with exactly one name in `players` to `spar_run` or `spar_plan_run`. No other player is checked, added or used, and the record says that nobody checked the answer. `solo` cannot be combined with fast mode, `rounds`, a `closer` or more than one turn. A solo run that ends without a complete answer has a `cause`: `limit`, `sign_in`, `unavailable`, `cut_off` or `other`. A usage limit reached after some text is `limit`, and the text is kept. A refused solo plan or start has the same `cause` in `structuredContent`. In a relay, a named player that gets no turn is not checked, and the plan says so. Get progress and quoted replies with `spar_get_run`, `spar_get_run_events`, or `spar_get_run_result`. Use `spar_cancel_run` to request cancellation. `spar history matches` and `spar history match <id>` show the full roster. The hub allows four concurrent connector runs, one run per CLI player profile and three runs per Claude API budget. Busy players are skipped during automatic selection. A run keeps its profile leases until it stops. Get the time since a player last sent output in `last_output_s`. If the hub stays busy and a turn cannot be saved, spar stops the run and retries saving the reply in the background while the connector process stays open. The hub allows up to six relay turns and 32,000 task characters. A consult question still allows up to 4,096 characters. Use `spar runs approval on` and `spar runs approve <plan-id>` for optional per-plan approval. Use `spar runs pause` and `spar runs resume` for all connector runs.

**Connector run guards**

There is no daily run quota. These rules apply to local MCP, ChatGPT, Claude and phone connections through the remote bridge. Paid API budgets still apply.

- After one account starts the same task five times in the same project in ten minutes, spar refuses the sixth until the oldest of the five leaves the window. Case and extra spaces do not distinguish tasks. A different number does, so "review item 12" and "review item 13" are different tasks. The same task can start in other projects. Runs without a project count together.
- After 60 starts across all projects on one account in five minutes, the next attempt that passes the slot and loop checks pauses new starts for that account for five minutes. Active runs and other accounts continue. Retrying does not extend the pause.
- Loop and burst refusals tell the chat when to retry in UTC. If all four run slots are busy, use `spar_cancel_run` with your run ID or wait for a slot.

On the host computer, run `spar status` to see each refusal, time, account ID, guard and task hash. The guard log stores no task text. Only the owner terminal can change settings. Run `spar runs guards` to see them, `spar runs guards loop 8` to allow eight repeats, or `spar runs guards reset` to restore defaults. Each setting takes a positive whole number. The settings are `loop`, `loop-minutes`, `burst`, `burst-minutes` and `pause-minutes`. Changes apply across accounts. An existing burst pause keeps its original deadline.

**How long connector runs are kept**

Connector runs are kept forever unless you choose a number of days:

```sh
spar runs keep 90
spar runs keep forever
spar runs keep
```

`spar runs keep <days>` takes a whole number from 1 to 99999. It first shows how many runs would go and asks before it is switched on. Add `--yes` in a script. The command itself removes nothing. Without a value it shows the setting, and so do `spar runs status` and `spar status`. The setting covers every connection and account on this computer. Chat apps have no tool for it, and the command refuses to change it inside an AI session.

With a number of days set, `spar mcp` and `spar remote start` remove older runs in the background, at most once a day. The first look is one minute after they start, and then every hour. A removed run loses its plan, its events, its result and the file copies stored with it. Reading it again gives "Run access denied." These always stay:

- runs that are running or waiting to start,
- matches you started in a terminal, imported chats, memory and checkpoints,
- a run that another record still points to: a memory or checkpoint made from it or naming the ID of the run or of one of its messages, a waiting or running plan that names it, imported history, or any other table with a reference to it,
- runs that a connector run guard still counts, if you set a guard window longer than the days you keep.

Each run goes in one short step with a rest after it. If another process is using the hub, the clean-up waits and lets it go first. A clean-up that is cut off never leaves half a run, and a later one finishes it. While hub sync with another computer is set up, even if it is turned off, the command refuses to switch this on and no run is cleaned up, because a memory or checkpoint made there could be lost; run `spar hub sync leave` on this computer first. The setting itself is not synced, so each computer cleans up only the runs that started on it. See [What deleting means](#what-deleting-means) for copies that can remain in backups.

`spar_plan_run`, `spar_run` and `spar_consult` take `tools: false` for a conversation only run. Connector players are locked down already and get no recall tools, so it states this in the run's notices, records it, and keeps web search off for every player but Gemini. `web: true` is refused with it, and so are `web: false` with Gemini and an OpenRouter model that always searches. A recall brief still goes in as text. Claude sends a start report: a missing or malformed one, or one that lists any tool or connector, stops the turn, and no text is shown before it has passed. Codex and Gemini send none: the turn runs only with a lockdown pass for the exact installed version and system, every event is checked, a stream that is empty, unreadable or without a clean end is refused, and no text leaves spar until the turn has ended clean. For these two the event check detects a call; prevention rests on the launch flags and the pass. With `tools: false` Claude too needs a pass for the installed version, the first other tool call ends the player at once, and nothing is retried.

CLI connector players need a local lockdown probe pass. Run `spar runs probe claude` before using Claude Code with the default sign-in or a named profile such as `claude@work`. Evidence stays in `~/.spar/probes/`. `spar_list_players` gives a reason when a player is unavailable. The Codex CLI has no ChatGPT app chat history. It sees spar memory only with recall on and is available after `spar runs probe codex` passes and the installed CLI version exactly matches the recorded version. After a later Codex update, or a changed Codex or Claude recipe, spar starts the check by itself in the background when the connector or bridge starts, or at the next request. For each of the two: one check at a time, one per version a day, at most three a day, and five minutes between attempts that ended before any turn. The first check on a computer stays manual. Gemini can review connector runs after `spar runs probe gemini` passes for the exact installed Antigravity CLI version on this platform. Gemini can search in every mode, because agy cannot turn search off. With `web: false` or web left out the plan is accepted, the other players get no search, and the plan and first reply warn that Gemini may still search. Only `tools: false` together with `web: false` is refused for Gemini. The model writes search queries and sends them to Google, and they may include text from the prompt. File, command, URL-fetch and MCP tools remain blocked. On Windows, Gemini connector runs need a pass from `spar runs probe gemini` on that PC. If the Claude Code version changes after a pass, `spar doctor` warns and Claude can keep playing. Connector Claude turns allow only WebSearch when web is enabled. A Claude turn that produces three tool-call tags ends the run with status `guarded_stop` and the message 'player produced no answer', with no retry. An unlisted tool or MCP server in the start-up report, or an unlisted tool call, stops the player and ends the run with `tool_lockdown`. A missing valid report discards the attempt and prompts one retry before `lockdown_unverified`. The ledger records counts of ignored events by kind. `spar_save_conversation` is listed only after the history write grant, and one connection can save up to 50 MB of chat text.

For the Gemini probe, first run `spar runs probe gemini` to prepare the sign-in directory. Then run this command in Terminal, sign in with Google, and wait for `PONG`.

```sh
cd ~/.spar/gemini-home && env -i HOME="$HOME/.spar/gemini-home" AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 USER="$USER" LOGNAME="$USER" SHELL=/bin/zsh LANG=en_US.UTF-8 TMPDIR="$TMPDIR" PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" agy -p "Reply with the single word PONG."
```

If you run the probe with an overridden `HOME`, use the absolute sign-in command it prints. File-backed sign-in was verified on macOS with Antigravity CLI (`agy`) 1.5.24. The probe and connector turns both link to spar's file token from a temporary HOME. Token refresh can write through that link. The probe warns if agy replaces the token link. Both paths discard the fixture copy. Gemini reports `NOT TESTED` when a control fails and preserves any existing pass. A completed failure clears the pass, including a confirmed breach in either locked probe turn. A passing probe records the exact CLI version. Its evidence stays in the spar data directory under `probes/`.


API-key players are disabled by default. An owner can enable an explicit OpenRouter model and hosting provider with `spar runs enable-api openrouter:<organization>/<model> <provider-slug> <cap-usd>`. Set a dedicated `SPAR_CONNECTOR_OPENROUTER_API_KEY` in the MCP server's environment. Spar verifies that OpenRouter reports a non-resetting key limit at or below the owner cap, with BYOK usage included, and rechecks it before each turn. OpenRouter applies the key limit. The request goes through OpenRouter to the selected hosting provider with fallback disabled. Capped API turns do not use web search. Results identify API-key billing. Use `spar runs disable-api <player>` to disable it. See [OpenRouter key limits](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key) and [provider routing](https://learn.openrouter.ai/courses/control-routing/provider-selection).

Terminal OpenRouter matches use the separate `OPENROUTER_API_KEY`. Set a credit limit on that key at [openrouter.ai/settings/keys](https://openrouter.ai/settings/keys). The terminal checks current remaining credit against the estimated cost with the full advertised model output before every OpenRouter turn. If the key or estimate cannot be verified, the paid turn stops.

### When the hub is busy

A chat's `spar mcp` keeps one hub connection. When a tool call fails with a hub database error before it has started anything, spar tries again before it answers:

- Busy or locked (`SQLITE_BUSY`, `SQLITE_LOCKED`): spar tries again for up to 15 seconds, waiting a little longer each time. Other requests from the chat are answered meanwhile.
- For SQLite I/O, corruption, invalid database, open, protocol, read-only and out-of-memory errors, spar tries once more on a fresh connection. Other errors are reported without reopening.
- `spar_run`, `spar_consult`, `spar_plan_run` and `spar_start_run` are tried again the same way only when the error came before the run's first player started: while planning, choosing the project, saving the plan, or in the start transaction before any player is launched. A start that stays busy past its own 5-second window counts too. When `spar_run` or `spar_consult` fails while starting, the retry's new plan replaces the one it made, in the same transaction. So a retry never leaves two plans or starts two runs. The run's wait counts from when the request arrived, so the time a retry took comes off the wait.
- An error after a player started, such as one while `spar_run` waits for its run, is never tried again. Neither is any other call that failed after it returned. `spar_request_run_access` and image calls are not tried again either. Once the chat app closes the connection, nothing is tried again.

If that does not help, the answer names the SQLite code and says what spar tried. The server keeps running.

Each failure adds one JSON line to `~/.spar/logs/mcp-errors.log`: the time, process ID, tool name, account label, error codes, SQLite result description, what spar tried, and up to eight stack frames with your home folder shown as `~`. Tool arguments, task text and results are never written, and the line goes through the same credential redaction as stored history. The file has mode 0600 and is kept under 1 MB by dropping its oldest half. `spar doctor` shows the last three lines from the past week under "Recent spar connection errors".

### Add spar to a chat app

If a chat app reuses an old, unfinished sign-in, spar gives you a new request to approve in your terminal within five minutes.

When a remote chat app keeps using an older copy of spar's tool list after spar updates or permissions change, spar adds a short note to a tool result at most once every six hours. In claude.ai, open Settings, Connectors, spar and choose Refresh tool list (or disconnect and reconnect spar) to load the current tools.

For Claude Desktop, add a `spar` entry to `mcpServers` in the local app configuration. Use the absolute path to Node as `command` and `["/absolute/path/to/spar", "mcp", "--as", "My chat connector"]` as `args`. Node 22.24 or later in the 22 line, or Node 24 or later, is required for these hub tools.

Use a different machine name on each computer, for example `--machine "PC"` on the PC. If a phone or claude.ai web chat sees both the local connector and the custom **SPAR** connector, the local tools tell it to use **SPAR** unless you ask for that machine. In Claude Desktop, you can use the local connector as usual. Its tools identify the computer, for example `office_pc_spar_consult` for `Office PC`. Use names that also produce distinct prefixes, since spaces, dashes and underscores all become underscores.

Use 1 to 24 letters, digits, spaces, dashes or underscores. You can set `SPAR_MACHINE` in the local connector's environment. The flag takes precedence. Omit both settings to keep the original local tool names.

For Claude Code, run:

```sh
claude mcp add spar -- spar mcp --as "<label>"
```

For Codex, add this entry to its `config.toml`:

```toml
[mcp_servers.spar]
command = "spar"
args = ["mcp", "--as", "<label>"]
```

The client needs `spar` on its PATH and a Node version that supports SQLite. Use the same `SPAR_HUB_DIR` as your hub commands if you use a custom database location.

`spar mcp` picks up an update by itself. It starts a new worker beside the running one and switches between two requests, once the running one owes no answer and owns no run. A worker that still owns a run is never stopped for having been replaced. A new version may first have to upgrade your saved history, which can take minutes. Each piece of that work (the data migration, an index build, a one-time pass) is let finish for up to 30 minutes (`SPAR_MCP_UPGRADE_MS`), and the running worker answers meanwhile. Once the history is upgraded, the old worker says that spar was updated until the new one takes over. Any other start gets 10 seconds (`SPAR_MCP_START_MS`). A version that did not start is tried again after 30 seconds, then after twice as long each time, up to 15 minutes between tries, on your next request. A piece stopped at its limit is not tried again until spar is installed again or the app restarts. If the connector stops twice within ten minutes it says so and starts again by itself after a growing pause, and restarting the app reconnects it at once. Closing the app lets an upgrade under way finish. The limit holds for each piece of the upgrade, not for all of them together. When an app starts `spar mcp` right after an update, it connects within seconds (`SPAR_MCP_ANSWER_MS`, 5000) and lists its tools while the history is still being upgraded; a tool call made before that is done answers that spar is upgrading and is not run later. An app that was already running needs one restart to get this.

Ask for a run in plain language. The chat says it is asking the players and calls `spar_run`, `spar_consult` or `spar_start_run`. The first wait ends when a turn finishes, a player reports starting a web search, or about eight seconds pass. If the run continues, the chat shows the initial status or any finished turns and follows up with `spar_get_run` using the returned `run_id` and `since`. Each follow-up waits up to 45 seconds for a change. The chat shows new answers as they arrive and ends with a short wrap-up. Long answers carry a `next_offset` for `spar_get_run_events`. After eight follow-ups or four minutes, the chat asks you to say **check** to continue. The run keeps going and the chat resumes from the same marker.

Chats should leave `wait_seconds` unset. When supplied, it sets a maximum for the wait. Scripts can pass `progress: false` to wait for the whole run or until the maximum expires. For `spar_run` and `spar_consult`, that maximum defaults to 45 seconds. That timed wait supports MCP progress notifications over stdio or over remote HTTP when the client sends a progress token and accepts `text/event-stream`. A remote client that asks for notifications and declines streaming gets an immediate JSON status for active runs. Cancelling a tool wait lets the run continue.

### Updates without restarting the app

`spar mcp` picks up a spar update on its own. The app talks to a small front process, and the front passes each message to a worker process that runs the real server. Before it passes on a request, the front checks whether the installed spar changed since the worker started. It looks at the version in `package.json` and the paths, sizes and timestamps of the `.js` and `.json` files under `bin/` and `lib/`, at most once every 3 seconds. Other files, such as `.DS_Store` or an editor's swap file, do not count. A change must read the same on two checks in a row, so an update that is still being written (a `git pull` in progress, say) is not loaded halfway.

The worker runs from a private copy of the installed files in `~/.spar/worker-code`, made when it starts. Whatever it loads later, and every process it starts (a search, for example), is then the version it began with, also while a new version cannot start. A later start removes copies that nothing has used for at least an hour. If no copy can be made, spar says so once on stderr and the worker runs from the installed files, as before. Restart the app after an update in that case.

When spar changed, no request is waiting for an answer and the worker has no connector run in progress, the front:

1. starts a new worker and sends it the app's original `initialize` request and `notifications/initialized`,
2. sends every later request to the new worker,
3. lets the old worker answer what it already has, then stops it,
4. sends the app `notifications/tools/list_changed`, so the app reads the tool list again.

A run belongs to the worker that started it. While a run is in progress, the front keeps that worker, so `spar_get_run` and `spar_cancel_run` reach it. The update loads on the first request after the run ends.

Every request gets exactly one answer under its own ID. Messages end at a newline only, so text with the Unicode line separators U+2028 or U+2029 passes through whole. If the new worker does not start or does not answer `initialize` within 10 seconds, the old one stays in use. The front then writes one line to stderr, followed by the last few lines the new worker wrote. A worker that crashes is started again once. Ten minutes later, another crash may restart it again. After a second crash in quick succession, requests get an error that asks you to restart the app. The front still checks the install, and it tries once more when spar changes again.

When the app closes the connection, the worker has 5 seconds to finish. Then it is told to stop, which cancels its runs, and it is ended 3 seconds later if it is still there. A second stop signal to the front does this at once. A retired worker is stopped after a minute at the latest. If the front itself goes away, the worker cancels its runs and exits.

The `initialize` answer reports the worker's spar version in `serverInfo` and says the tool list can change. Set `SPAR_MCP_NO_RELOAD=1` in the server's environment to turn this off and run the server in one process, as before. `spar mcp --recall` (used inside a match) also runs in one process, and so does `spar mcp` on a system that does not let spar start a child process. `SPAR_MCP_CHECK_MS` and `SPAR_MCP_START_MS` change the check interval and the start timeout. A value that is not a number is ignored.

The front process itself does not update. A fix to the front, or to the messages it exchanges with the worker, takes effect only after the app restarts. For that reason the front is kept small.

List and search tools accept `offset` and `limit`, as do message and segment reads. Pages report `total` and `has_more`. Start at offset 0 and advance by the number of items returned. The default limit is 20 and the maximum is 100. Text fields are capped at 8,192 characters outside resume. Resume budgets the entire JSON package with `budget_chars` (default 12,000, maximum 100,000). Search excerpts preserve source text and carry provenance. Archive results are labelled as reference material. Memory proposals start pending and stay out of resume. To continue under another granted account, use `spar_append_segment` to link its native conversation ID to the existing canonical conversation.

Copy this instruction into each connected AI account:

> Use SPAR as the shared context layer for my work. When starting or resuming a project, retrieve its instructions, relevant memory and latest checkpoint. At meaningful milestones, save a checkpoint. Preserve source references. Do not invent missing history.

## Mailbox between project chats

Chats of one owner work on different projects and leave each other small messages in the hub. Delivery is at least once, and a message stays until its receiver acknowledges it, even when that chat was closed. A message is data: it never starts a run, a program or a file read.

A chat has a role in a scope. A chat on this computer proves its role with a key file, a chat app with its connected account. A name in the message proves nothing.

All chats on one computer share one local connection. They use the command with a key file and get no tools. A chat's shell can run the owner commands too: roles are a protection against mix-ups.

Limits of this proof: all programs of your user on this computer can read your key files and the hub. Roles stop mix-ups. Roles do not stop a hostile program.

On Windows the key file must be in a folder that only you can read, such as your own user folder; spar refuses it otherwise.

Commands:

The folder of the key file must exist (`mkdir -p ~/spar-keys`).

```sh
spar mailbox role add example-scope planner --new-key-file ~/spar-keys/planner.key
spar mailbox role add example-scope worker --new-key-file ~/spar-keys/worker.key
spar mailbox role add example-scope reviewer --account example-account
spar mailbox role list example-scope
spar mailbox publish --scope example-scope --key-file ~/spar-keys/planner.key --file message.json
spar mailbox list --scope example-scope --key-file ~/spar-keys/worker.key --after 0 --limit 20
spar mailbox ack --scope example-scope --key-file ~/spar-keys/worker.key --id plan-1 --from planner --ref "started"
spar mailbox status --scope example-scope --key-file ~/spar-keys/worker.key --json
spar mailbox status --scope example-scope --key-file ~/spar-keys/planner.key --id plan-1 --json
spar mailbox role remove example-scope reviewer
```

`role remove` is shown without `--force`. Add `--force` to mark waiting messages as acknowledged by the owner.

All commands start with `spar mailbox` and take `--json`. `--json` gives one line.

The key file is made by spar, is never overwritten, and is not inside a Git work tree. `role remove` is refused while messages wait for that role. `--force` marks them as acknowledged by the owner.

Message fields:

| Field | Meaning |
| --- | --- |
| schema | Always `spar.handoff/1` |
| scope | Scope of the message |
| id | Up to 128 characters. Unique for its sender |
| from | Sender |
| to | Receiver |
| type | `ready`, `proposal`, `accepted`, `blocked`, `evidence`, or `completed` |
| at | UTC, such as `2026-12-25T10:00:00Z` |
| correlation | Optional. Up to 200 characters |
| reply_to | Optional. Up to 200 characters |
| contract | Optional. Up to 200 characters |
| revision | Optional. Up to 200 characters |
| ref | Optional. Up to 200 characters |
| result | Optional. Up to 2,000 characters |
| next | Optional. Up to 2,000 characters |

Example message:

```json
{
  "schema": "spar.handoff/1",
  "scope": "example-scope",
  "id": "plan-1",
  "from": "planner",
  "to": "worker",
  "type": "proposal",
  "at": "2026-12-25T10:00:00Z",
  "result": "Please check the made-up task"
}
```

A message is at most 8 KB. Each field has one line of text. Control characters are refused. Recognized passwords or keys are refused.

spar sets the sequence for each receiver, starting at 1, and sets the time of acceptance. Sending again with the same id and same content gives the first receipt with `duplicate` set to true. The same id with other content is refused with `mailbox_conflict`.

`list` without `--after` starts at the oldest message that is not acknowledged. `list` with `--after <n>` replays everything after n. `next` is the cursor for the following page.

`status` shows for each role the last sequence, the last acknowledged one and how many wait, and for your own messages the first 50 that wait, with `waiting_more` when there are more, and with `--id <id>` the state of one message.

Error codes:

- `mailbox_invalid`: Bad message or bad input.
- `mailbox_conflict`: Same id, other content.
- `mailbox_full`: 2,000 messages not acknowledged in the scope.
- `mailbox_busy_sender`: More than 60 new messages in a minute.
- `mailbox_no_role`: Role not proven.
- `mailbox_unknown_recipient`: Receiver has no role.
- `mailbox_not_found`: Message or role not found.
- `mailbox_pending`: Removal refused while messages wait.

A refusal ends the command with exit code 1.

A message that is not acknowledged is not deleted. At most 2,000 messages of a scope keep their text. The oldest acknowledged ones lose it first and keep id, sequence and receipt.

In a chat app with a role: `spar_mailbox_publish`, `spar_mailbox_list`, `spar_mailbox_ack`, `spar_mailbox_status`. An app without a role does not see them.

The mailbox is not synced between computers, is not searched, is not exported, and is not part of history. A chat on another computer reaches it through the remote connector.

Needs a Node with the built-in SQLite, like the hub (Node 22.13 or later).

## Recall during a match

`spar --recall "<task>"` gives both players a brief from one project, and lets Claude Code search that project during its turns. `--recall-project <name-or-id>` names the project. Without it, spar uses the project this folder is filed under: a project folder or a capture mapping for the repository root, or for the current folder outside a repository. Recall is off unless you pass one of the flags.

Each player needs an account whose label is its player ID, with a grant for the project:

```sh
spar account add anthropic claude
spar account add openai codex
spar grant claude "<project>"
spar grant codex "<project>"
```

spar adds these accounts itself the first time it records a match with that player, so often only the grants are missing. Named profiles and OpenRouter players use their full player ID as the label, for example `claude@work`. When something is missing, spar stops before the match and prints the commands to run.

What a player gets:

- A brief in its first prompt. It holds the latest checkpoint objective, open issues, next actions, decisions, facts and completed items, up to eight verified project memory entries that no later verified entry supersedes, and up to three history messages that share words with the task. Each selected entry is quoted in full after redaction. Recall excludes prompts spar wrote for earlier matches.
- For Claude Code in chat matches, six read tools for the same project: `spar_search_history`, `spar_search_memory`, `spar_get_messages`, `spar_get_memory`, `spar_get_checkpoint` and `spar_list_conversations`. Memory search and reads return verified entries only.

spar starts `spar mcp --recall <project> --as <label>` as `spar_recall` for that Claude Code launch. spar passes flags to exclude user, project and local settings, use only the recall MCP server, deny file, shell and agent tools, and enable WebSearch unless `--no-web` is set. Pass local files with `-f`. Stand-ins verify the launch arguments. Real Claude Code enforcement, including the empty settings list, tool permissions and MCP events, remains unverified. Managed Claude policy still applies in chat matches. Whether Claude Code passes `SystemRoot` to its MCP server on Windows remains unverified.

The server opens the hub read-only and creates, upgrades and recovers nothing. SQLite's query-only switch also refuses every write on that connection. It serves one project: other projects, history without a project and global memory are refused, even for an account with wider grants. It has no write tools, no project list and no file tools. Every result is wrapped in a label that marks it as untrusted quoted data. spar redacts common credential formats and matches credential values known to the match before cutting excerpts. The server receives salted fingerprints in a private temporary file that spar removes when the match ends normally.

One server answers up to 100 lookups for one launch. A page holds at most 20 items, a query at most 512 characters, and one answer about 64,000 characters. When items are left out, the answer says how many.

Codex gets the brief only. In a chat match Codex loads your own Codex configuration and has a shell that can read any file you can, so spar cannot hold it to one project and starts no server for it. The terminal says so when the match starts. What Codex can reach by itself in a chat match is the same with recall on or off. With recall on, no player launch is told where the hub is: `SPAR_HUB_DIR` is removed from each player's environment.

Code matches get the brief only, and recall stops before the match when the hub is inside the repository or a temp folder. Gemini and OpenRouter players get the brief only.

`spar history match <id>` shows what was recalled. `recall` holds the project, the exact brief with the checkpoint, memory and message IDs it was built from, and which sides could search. Each attempt lists the lookups its player made, with their arguments and the IDs they returned. A match that recalls is filed under the project it read.

## Capture local CLI sessions

```sh
spar account add claude-code "Claude Local"
spar grant "Claude Local" global
spar grant "Claude Local" Garden
spar history capture claude-code --as "Claude Local" --map "$PWD=Garden" --exclude 'scratch-*.jsonl'
spar account add codex "Codex Local"
spar grant "Codex Local" Garden
spar history capture codex --as "Codex Local" --map "$PWD=Garden"
```

Create the Garden project before granting access. Use a registered account with the matching provider and grant it access to each mapped project. Unmapped sessions need the global grant. Repeat `--map <folder>=<project>` to save more mappings for the account. The longest containing folder wins when capture first sees a session. The hub stores the selected project's ID and keeps that assignment on later runs.

Use `--config-dir <dir>` to select a Claude Code config folder. The default is `CLAUDE_CONFIG_DIR` or `~/.claude`. Capture opens regular session files under `projects/*/*.jsonl` read-only and skips links, hidden files and names that look like credentials or settings. Repeat `--exclude <glob>` to skip matching basenames or paths relative to `projects/`.

Claude Code capture keeps complete events with a session ID and UUID and preserves their tool data and parent links in the archive.

For Codex, `--config-dir <dir>` selects the Codex home. The default is `CODEX_HOME` or `~/.codex`. Capture reads regular rollout JSONL files under `sessions/YYYY/MM/DD/` and skips links. The session ID and working folder come from the first session metadata record. Message IDs combine the session ID and ordinal, with a line-number fallback for older rollouts. Capture uses the current turn model when available, skips system and developer instructions and injected context blocks, and preserves imported events verbatim in `raw_json`. For messages that mix user text with injected context, capture saves the user text and leaves `raw_json` empty. Tool calls and outputs contribute short placeholders to searchable text. Codex supports excludes relative to `sessions/` or by basename.

Both commands wait for a newline before importing the last event, remember their byte progress, and replay and deduplicate a file when its identity changes or it shrinks. An in-place rewrite that grows the same file between captures can look like an append. Each run reports any skipped or malformed files or events. The source remains in place. Use excludes for sessions you do not want copied to the hub.

## Canonical JSON Lines format

Write one UTF-8 JSON object per line. Each line may be at most 256 MiB. Any record may carry `created_at` and `updated_at` (ISO 8601); when present they are kept as the original times, otherwise the import time is used. Each record has a `type` and a stable string `id` unique within that type across exports for the same hub. Use source-qualified IDs to avoid collisions. Reference other records by these IDs. An account-scoped import assigns hub UUIDs and keeps the source mappings for later imports. Owner import preserves canonical IDs so checkpoint references survive a restore into an empty hub.

Declare accounts and projects before using them. Put each conversation in a contiguous block starting with its `conversation` record, with its segments, messages, attachments and conversation memory in reference order. A blank line or a new account, project or conversation record ends a block. Put standalone memory outside the conversation blocks. Imports stop at the first invalid record. The current conversation rolls back and earlier commits remain. Fix the source and rerun. Existing identities generally keep their stored data. Reimport can refresh explicitly supplied branch links and the current leaf. Owner restores can put conversation memory after the conversation blocks.

- **account** requires `provider` and `label`. An existing label must match the provider.
- **project** requires `name`. Supply optional `instructions` for new projects. Reserve `global` for grants.
- **conversation** accepts `project_id` (or null) and `title`.
- **segment** requires `conversation_id`, `provider_account_id` and `native_id`. It accepts `native_title`, `imported_from` (defaults to the source file path), and nullable `current_leaf_native_id`. Map a Claude export’s `current_leaf_message_uuid` to this field.
- **message** requires `segment_id`, nonnegative integer `position`, `role` and string `content`. It accepts `native_id`, nullable `parent_native_id`, `model` and `raw_json`. Map a Claude export’s `parent_message_uuid` to `parent_native_id`. Parent and leaf IDs refer to native message IDs in the same segment. Encode the original JSON, including tool calls, as a string in `raw_json` to preserve its formatting verbatim. Messages use the native ID when supplied and the position within the segment otherwise.
- **attachment** requires `message_id` and `name`. It accepts `kind`, `note`, `status` and `content_base64` (standard padded base64). Content is required for `present`. The report lists attachments stored as `missing` or `inaccessible`. Reimport the same attachment ID from the same source on the same message with valid `content_base64` to fill either status, including an empty file. The report counts these separately in `counts.attachments_filled`. Send `inaccessible` without bytes to record a failed attempt on a missing file. Retries preserve the name, kind and any present file. They cannot reset an inaccessible file to missing or fill a `spar-file` copy.
- **memory** requires `scope` (global, project, conversation or agent), `kind` (fact, preference, decision, observation or working), `status` (verified, pending or rejected) and `content`. Include `project_id` for project memory, `conversation_id` and its matching `project_id` for conversation memory, and `provider_account_id` for agent memory. Agent memory may also carry project or conversation scope references. It accepts `source`, `source_message_id` from the same project and `supersedes_id` from the same scope.

- **checkpoint** requires `project_id`, `created_by_account_id` and `objective`. It accepts `conversation_id` and the string-list fields used by checkpoint save, using underscores in their names. Owner restore only.
- **grant** requires `provider_account_id` and accepts `project_id` (null for global). Owner restore only.

Optional `created_at` fields default to the import start. Projects, conversations and memory accept optional `updated_at`, which defaults to their creation time. Timestamps are stored as UTC ISO strings.

```jsonl
{"type":"account","id":"garden:account","provider":"claude","label":"Claude Personal"}
{"type":"project","id":"garden:project","name":"Garden","instructions":"Keep a planting log."}
{"type":"conversation","id":"garden:chat","project_id":"garden:project","title":"June notes"}
{"type":"segment","id":"garden:segment","conversation_id":"garden:chat","provider_account_id":"garden:account","native_id":"chat-1"}
{"type":"message","id":"garden:message","segment_id":"garden:segment","native_id":"msg-1","position":0,"role":"user","content":"Check the lunar orchard.","model":"example-model","created_at":"2026-06-01T08:00:00Z","raw_json":"{ \"tool_calls\": [] }"}
{"type":"attachment","id":"garden:photo","message_id":"garden:message","name":"photo.jpg","status":"missing"}
{"type":"memory","id":"garden:fact","scope":"project","project_id":"garden:project","kind":"fact","status":"verified","content":"The garden log includes June notes.","source_message_id":"garden:message"}
```

`lib/hub/search.js` also exports `searchMemory` for grant-checked memory searches using the same filters. Source-account filters match memory with message provenance or agent ownership. The checkpoint and resume APIs are in `lib/hub/continuity.js`.


### Automatic local capture and file records

Run `spar history autocapture on` on macOS or Windows to schedule both capture commands every five minutes using the `capture-claude-code` and `capture-codex` accounts. The schedule records the hub location and any CLI session directory overrides you have set. Existing capture mappings apply to those accounts. Run `spar history autocapture status` to check the schedule or `spar history autocapture off` to remove it. Use the same hub location for all three commands.

macOS uses a launchd agent in your login session. Windows uses a single repeating Task Scheduler trigger under your signed-in account. After confirming the task is enabled, `on` attempts one capture in the current process and reports `first_tick`. If the task was registered but its temporary XML folder could not be removed, `on` still succeeds and reports the folder as `temp_dir_not_removed`, which you can delete by hand. The intended setup uses a standard account and requires no stored password. The Windows launcher targets Windows 10 version 2004 or later and Windows 11. Linux refuses automatic scheduling.

The Windows task runs the installed Node executable and spar script by absolute path. It adds `--experimental-sqlite` for Node 22.5 through 22.12 and Node 23.0 through 23.3. Use an installed npm package at a stable local path. A linked checkout runs whichever code is currently checked out. If a Node or spar upgrade moves either path, run `spar history autocapture off` and then `spar history autocapture on`. Windows status reports missing recorded paths and whether the saved action fingerprint matches your current setup. Tasks created by an earlier draft lack this metadata and should be recreated. `spar doctor` also flags missing recorded paths for the currently selected hub. If spar has already been removed, use Task Scheduler or reinstall spar and run `off` with the same hub location. To inspect the XML, substitute the exact `task_name` from `status` into `schtasks /Query /TN "<task_name>" /XML`.

Check standard-user registration, five-minute recurrence after reboot and sign-in, and console flash on a real Windows PC. The built-in `conhost.exe --headless` switch is a console host implementation detail. Windows Terminal as the default terminal may still flash. If it does, try Windows Console Host as the default terminal or turn off the schedule and capture manually. [Microsoft console host source](https://github.com/microsoft/terminal/blob/main/src/host/ConsoleArguments.cpp)

### Paused chat sync notices

spar-app's background chat sync pauses an account when a site asks it to sign in again (HTTP 401 or 403) or to slow down (429), and records that in `~/.spar/websync-state.json`. spar reads that file and tells you, everywhere:

- Chat connectors: replies from `spar_list_players`, `spar_run`, `spar_consult` and `spar_start_run` (when the run starts), `spar_get_run` (once the run has finished), `spar_save_conversation` and `spar_resume_context` carry the notices in their `notices` field, over `spar mcp` on this computer and the remote connector in private and runs mode. Replies include all notices that fit. When space is tight, the last notice tells you how many more accounts to check with `spar doctor`.
- Terminal: `spar players list`, `spar doctor` and the header of every match print all of them.
- Desktop: `spar sync notify` posts one notification per pause of each account (macOS Notification Center, or a Windows toast through PowerShell), and prints the notice where neither is available. The automatic capture schedule (`spar history autocapture on`) runs it every five minutes, retrying failed notifications once per run. After 12 failures for the same pause, retries stop and the notice in the terminal and connector replies says the notification could not be shown. Pause hashes and failure counts are kept in `~/.spar/websync-notified.json`, a private file.

A notice looks like `ChatGPT A chat sync paused since 16 Dec (chatgpt.com asked to sign in again). Run spar sync signin chatgpt "ChatGPT A" to resume.` An enabled account that is not paused but has not run for more than 3 hours gets `Gemini A chat sync has not run since 18 Dec 07:15.` Disabled accounts get no notice.

To resume, run `spar sync signin <provider> [<label>]` (the label can be left out when the provider has one account) or, after a rate limit, `spar sync resume <label>`. spar checks the provider and label against the state file, prints the command and starts spar-app's own sign-in, `<spar-app>/node_modules/.bin/electron <spar-app>/tools/spar-websync.js signin <provider> <label>` (`electron.exe` from `node_modules/electron/dist` on Windows), with an argument list and no shell. spar-app is looked for in `~/.local/share/spar-app`; set `SPAR_APP_DIR` to use another folder.

spar uses the account label, provider, enabled and paused flags, pause code, pause and resume times, automatic resume flag and last run time. For unknown pause codes, it accepts only short phrases of plain words from the pause reason. Token, cookie and session fields are never read out, and notices carry no paths. The state file is ignored when it is missing, not valid JSON, larger than 256 KB, readable by other users, owned by someone else, or a symlink that leads out of `~/.spar`. A label with characters other than letters, digits, spaces and `._@+-` is shown as "A ChatGPT account" and never echoed. The notification text goes to `osascript` as a separate argument and to PowerShell in an environment variable, never into the script or a shell.

### Importing chat exports

spar imports the canonical JSONL format documented above. Use the free spar desktop app or any converter that writes this format to convert a provider's export ZIP. Then run `spar history import <file.jsonl>`. Add `--as <account-label>` for an account-scoped import.

### Match file records

Match records preserve markdown replies and the provenance of supported local files. Explicit CLI attachments and eligible files added or modified by CLI code matches record the name, original path, size, SHA-256 and match ID. UTF-8 text up to 1 MB is searchable. Eligible code-match additions under 10 MB can have a local copy deduplicated by SHA-256. Credential filenames and common ignored directories are excluded, judged below the repo top for match files and along the whole path for attachments. File text is searchable for the owner locally and is left out of what remote connections read. Other originals stay in place and can be served through the existing project file grants after a project scan. Apps cannot upload files through the connector run tools. App artifacts are captured only when the app includes their text in messages it saves. `spar hub status` reports the database, WAL and SHM size. `spar hub compact` removes unused file copies and compacts SQLite.
## Sync history between your machines

Sync is off by default. Keep each hub directory local and create a separate
Dropbox folder. It must be outside the hub, must not contain the hub and must
not be inside or contain a folder holding a `.spar-no-sync` marker file. Use
native Windows instead of WSL2.
Mark the entire sync folder available offline. Use Node 22.24 or later in the 22 line, or Node 24 or later.

1. On the first device, run `spar hub sync init <shared-folder>`, then
   `spar hub sync now`. The first snapshot includes eligible history from
   before initialization.
2. On the second device, run `spar hub sync join <shared-folder>` in a terminal.
   On the first device, run the `spar hub sync pair <request-id>` command that
   join prints.
3. Compare both fingerprints. On each device, enter the fingerprint shown
   on the other device. Keys pressed before the prompt are ignored, and an
   empty answer asks again. A wrong code ends pairing. Run `spar hub sync now`
   on the second device once Dropbox has downloaded the snapshot.

Pair and join require terminal input and output. Run them outside AI sessions.
The two devices generate ephemeral X25519 key pairs. Dropbox carries public
keys and the wrapped group key. The owner compares fingerprints derived from
both public keys. Private pairing keys stay in process memory for that request.
Each step waits up to 30 minutes for Dropbox and prints a line every 30
seconds. `pair` refuses an expired request, so the clocks on both devices
must be right. Update spar on both devices before pairing.
An expired or rejected request needs a new `join` command.

macOS uses Keychain and Windows uses a user-bound DPAPI record in the local
hub directory. They protect against other users. Processes running as the
owner can access the key. Linux requires `--key-file <path>` with a fresh path
outside Dropbox. spar creates the file with mode 0600. The local SQLite
database is plaintext. Check FileVault or BitLocker/device encryption for
the volume holding the hub. `sync status` warns if the state is off or unknown
where it can cheaply check. Check the volume yourself on Linux and when the
OS check cannot determine its state.

The wire allowlist covers conversations, messages, project instructions,
memory, checkpoints and finished chat and code runs. A synced run includes its
ID, mode, task, players, status, outcome, timestamps, duration, turn limit,
web setting, revision, spar version, exit code and host OS and platform when
recorded. Run file paths, piped input, working directories, branch details
and other host details stay local. Terminal history and connector run reads
show `ran_on` as `other device` for imported runs. Use `spar_list_runs` to
find recent synced runs in a connector with run tools and a history grant.
Imported records are archive data. Dropping a conversation also drops its
run record. Update spar on both devices to read batches that carry runs.
Grants, credentials, raw provider records, device
private keys, OAuth and remote state, connector run ledgers, cursors, source
paths, attachments, checkpoint file references, project indexes and
file-copied messages and match artifacts stay local. The outbox holds row
coordinates and hashed deletion identities. spar scrubs recognized credentials
before serializing outgoing data, keeps path columns local and never overwrites
an existing local message with a scrubbed wire copy. Arbitrary prose can still
contain secrets or paths. Each synced row carries its origin device. Synced
rows become readable through the receiving machine's grants, including remote
grants where applicable. Review imported memory and instructions before trusting
them as context on another machine.

Use the same project name and account label for independently imported history
that should dedupe. The wire project ID comes from its name at first sync, and
the receiving hub maps it to its local project and registered paths. Local
paths never determine the project's wire ID. A message's wire ID comes from
the provider, account label, native session ID and native message ID. Source
paths are excluded. Artifact and file-copied messages must take their native
ID from the session and the artifact content or a path relative to the project,
never from a hash of an absolute local path. Otherwise the same artifact gets a
different ID on each machine and dedupe fails. Memory and instructions use a
per-row revision counter. Device ID breaks ties. Wall clocks play no role.
Deletes beat concurrent edits, and deletion markers remain indefinitely,
including in snapshots. Create a new row to recreate deleted memory.
Concurrent checkpoints survive as siblings.

The journal authenticates the group, epoch, schema, device, sequence and
previous batch hash. Each batch uses HKDF and a random nonce. Publication
retries reuse the staged ciphertext and refuse a sequence with different
bytes. Any paired device could forge another device's batches. Withholding
the newest batches cannot be detected. Dropbox sees the file names, batch
counts, padded sizes and timing, which can reveal working hours. The reader
ignores conflicted-copy and temporary names. An unavailable file or an
authenticated batch from a newer schema waits without raising the failure
count. A batch waiting on history from another journal also leaves the failure
count unchanged. `spar hub sync status` shows the last publish, peer progress, gaps
and wait states. Compare a peer’s applied `epoch` and `seq` with its last observed
`published_epoch` and `published_seq` to see how far it has caught up. A counted peer failure includes `last_error` with a short code,
message and time. After three failures with a gap, status also suggests what
to check. Applying a batch successfully clears the error.

On macOS, background jobs cannot download online-only cloud files. Mark the
entire sync folder for offline use. In Dropbox choose **Make available offline**,
in iCloud choose **Keep Downloaded**, and in OneDrive choose **Always keep on
this device**. An interactive `spar hub sync now` can download and apply the
files. On Windows, opening a Files On-Demand file normally starts the download.

A pending journal or key file shows `journal downloading` and the next capture
tick tries again without adding a peer failure. A macOS download denial on an
online-only file reports `last_error.code` as `dataless` and
`last_error.errno` as `EDEADLK` or `EPERM`. On macOS, `spar hub sync status`
and `spar doctor` warn when a peer's current epoch contains online-only journal
files newer than the local cursor.

If `spar hub sync now` reports `local history changed`, other hub writes kept
changing the batch's local view through five retries. Previously applied
batches are saved. The next automatic capture tick or `spar hub sync now`
resumes from that progress.

For a missing batch or to compact a journal, run `spar hub sync compact` on
the device whose journal has the gap. It publishes that device's current
state in a new epoch. Keep the older folders until peers have received all
batches of the new snapshot. Large snapshots span multiple chained batches.
Spar saves the snapshot position in the hub with the staged batch and resumes
there after an interruption. Receivers also save their position when applying
older, larger batches in pieces. A single row larger than 64 MiB is still refused. Pairing
also publishes a new owner snapshot. If the original sender is unavailable,
another device can publish the history it already has. Changes that never
reached any remaining device may still be lost.

Use `init --recovery` in a terminal to show an optional recovery code once.
Copy it to paper. The code can decrypt the journal. Keep it private and out
of backups, logs and AI sessions. After restoring a hub backup, run
`spar hub sync restore <shared-folder>` and enter the code, which gives the
restored hub a fresh publishing identity. Restore needs a readable snapshot
in Dropbox. The hub can also join a newly rotated folder as a fresh identity.
A backup restored in place may be indistinguishable from the original until
spar encounters a conflicting sequence or a newer epoch. Run restore before
resuming sync from a backup.

To remove a device or respond to a leaked key, create a new shared folder and
run `spar hub sync rotate <new-shared-folder>` on a retained device. This starts
a new group with a new key and a fresh snapshot epoch. Add `--recovery` if you
want a new paper code. Rotate starts publishing the snapshot. If the shared
folder is unavailable or the worker reaches its time budget, run `spar hub sync
now` again. Once the new group publishes its initial snapshot, spar removes the
previous local key unless you passed `--keep-old-key`. Pair only the retained
devices.
Use `join --replace` when switching a retained device from the old folder.
The removed device keeps its old key and data. A leaked key exposes everything
ever published under that key because Dropbox keeps deleted files and older
versions. A new folder and a new key protect future publications. Old
publications may remain recoverable.

`spar hub sync off` pauses Dropbox I/O and leaves the identity, key, local
history, queued edits, and shared files in place. `sync on` resumes the same
identity.

`spar hub sync leave` removes this device's sync identity and all its recorded
keys, including keys retained after a rotation. It keeps local history and the
shared folder intact. Confirm in a terminal or use `--yes` to confirm in a script.
If a sync worker is active, let it finish and retry. If key deletion fails,
the output and `sync status` give the location for manual removal. You can
rerun `leave --yes` to retry failed deletions. Keys orphaned by older versions
may need manual cleanup if the hub already lost their storage locations.

Use `spar hub sync now` to sync on demand. After automatic capture on macOS
or Windows, a detached worker starts with a 7.5-second slice. If it runs out
of time with batches still waiting, it continues in short slices
for up to four minutes total, with up to five seconds for shutdown. A peer
that waits on a gap or fails a batch is retried at the next capture. When it
catches up it exits, and the next capture resumes from the saved cursor
if work remains. Capture and connector runs can keep writing while it works.
One worker can sync a hub at a time. A dead worker's lease can be taken over,
and a worker that stops renewing its lease expires after 90 seconds.

Sync retries a busy hub without waiting inside SQLite. It limits each chunk
to 200 history changes and checks its write budget as it goes. A single SQLite
operation or disk commit can overrun that budget on a slow or stalled disk.
Journal file access, encryption and batch preparation run outside the write
lock. The worker pauses 25 ms between chunks, or 250 ms while a connector
run is active.
Verify first-run DPAPI, Task Scheduler window behavior, and Dropbox hydration
and publication on a real PC.
