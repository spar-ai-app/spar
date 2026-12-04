# Local continuity hub

The hub keeps conversation history, project instructions, memory and checkpoints in SQLite on this computer. It uses Node 22.5 or later. Early Node 22 releases need `--experimental-sqlite` before the script path, or in `NODE_OPTIONS`. Use the current Node LTS. The core CLI still supports Node 18 for now, although Node 18 has reached end of life. The desktop app uses Electron’s bundled Node, so Electron must ship Node 22.5 or later. Run `spar hub status` to see the running Node version and whether `node:sqlite` is available.

The default database is `~/.spar/hub/spar.db`. Set `SPAR_HUB_DIR` to use a separate database for a different trust boundary. On systems with POSIX permissions, spar creates the folder with mode 0700 and the file with mode 0600. Keep the database and its enclosing directory private. Each hub command opens and closes its own connection. A stdio MCP process keeps one connection for its lifetime. There is no daemon. SQLite uses WAL, synchronous NORMAL, foreign keys and a five-second busy timeout. Keep the database and its WAL and SHM files together while the hub is open. The hub makes no network requests.

A provider account is a label for an AI account and its provider. The acting principal is the identity whose grants a request uses. For local stdio, the person who runs `spar mcp --as <label>` chooses that identity and is trusted because it is the owner’s machine. A future remote server must derive the acting principal from authenticated credentials. Model-supplied account IDs do not establish identity. Grants let a principal access one project or the global scope, which covers project-less history and global memory. Account labels carry no provider credentials. Import and capture replace the credentials they recognize with `[redacted]` before storing anything. That check is best effort, so still keep passwords, API keys and other credentials out of import content, including raw exports and attachments, where you can. See [Removing passwords and keys](#removing-passwords-and-keys).

## Commands

```sh
spar hub init
spar hub status
spar account add codex Work
spar project add Garden
spar grant Work Garden
spar grant Work global
spar history import garden.jsonl --as Work
spar history search '"lunar orchard"' --as Work --project Garden
spar checkpoint save --as Work --project Garden --objective "Finish the draft" --next-actions "Review notes"
spar resume --as Work --project Garden
spar mcp --as Work
```

History search accepts FTS5 syntax. Write double quotes inside the query for a phrase. Use `--provider`, `--account` (source account label), `--since` and `--until` (inclusive UTC dates or timestamps), and `--limit` (default 10, maximum 100). A date without a time means midnight UTC. A result contains an exact excerpt, canonical IDs, source account and provider, native conversation and message IDs, the message timestamp, and attachment status.

Checkpoints may use `--conversation <canonical-id>`. Repeat `--completed`, `--decisions`, `--facts`, `--open-issues`, `--next-actions`, `--files` and `--source-refs` to add items. Resume accepts the same conversation selector and defaults to the project's most recently updated conversation. It uses the latest checkpoint for that conversation or the project, plus verified project memory and permitted global memory. Archived messages and memories appear as reference material. `--budget-chars` limits the compact JSON package in JavaScript string characters (default 12,000). If space runs out, resume shortens instructions or the objective and includes only items that fit. It returns an error if the metadata alone exceeds the budget.

Existing projects require an explicit grant to read or import into them. Importing a new project grants it to the importing account. The `global` grant covers global memory and history stored without a project. Agent memory also requires the matching owner account. To continue a conversation under a different account, grant that account the project and use the local `appendSegment` API to link its new native conversation.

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

These commands act as the local owner. Use `--as` for account-scoped imports and omit it when restoring a full export. Export takes a consistent snapshot of accounts, projects, history, attachments, memory, checkpoints and grants. It creates a new file with mode 0600 on POSIX. Create its parent folder first and keep the export private. Capture cursors, local folder mappings, import reports and source-ID mappings are local database metadata. They are outside the canonical export.

History deletion removes the conversation, its segments, messages and attachments from the hub and clears references from memory to deleted messages. Memory and checkpoints survive with their conversation links cleared. The original provider files stay in place. Reimporting the original archive can restore deleted history. Verify and reject apply to pending memory. Correct creates a new verified entry linked to the old one, which becomes rejected. Delete removes the memory and clears links that superseded it. Rebuild refreshes the history and memory indexes from the stored records. Rescan a project to refresh its file index.

MCP clients can propose pending memory, save checkpoints and link segments. Owner maintenance is available through the local CLI.

Before upgrading an existing hub, spar saves a consistent copy next to the database. The name includes the old schema version and a UTC timestamp, for example `spar.db.pre-v2-2026-12-03T12-30-00.000Z.bak`. The backup and the WAL and SHM files use mode 0600 on POSIX systems.

### Removing passwords and keys

History import and Claude Code and Codex capture replace credentials with `[redacted]` before anything is stored, so the value never reaches a table or the search index. This covers message text, the archived original event (`raw_json`), UTF-8 text attachments, memory, checkpoints, titles, notes and project instructions. JSON is rewritten one string at a time, so numbers, spacing and unchanged strings keep their exact bytes. Capture reads an unfinished last line again from the session file and does not store its bytes.

Recognized forms are private key blocks, bearer tokens, common service key prefixes, JSON Web Tokens, `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` values, credentials in URLs (also with an empty user name, as in `redis://:password@host`), `curl -u` with or without quotes, and values under names such as `password`, `token`, `secret` or `api_key` in JSON, YAML, code, command options, query strings, connection strings and `NAME=value` assignments. The values of secret-named environment variables in the shell that runs the command are replaced wherever they appear. A named value is replaced only when it looks generated: long with letters and digits, or shorter with a symbol. So `password: "hunter2"` and a passphrase made of plain words stay. A value with `#`, `*`, `?` or `&` counts when it mixes capitals, small letters and digits and does not start with the symbol. A colon alone does not count, because addresses, image tags and timestamps use it. JSON keys that hold a credential are renamed, with a number added when two keys of one document would become the same. Lists under a header or credential name, such as `{"Authorization": ["Basic ..."]}`, are checked item by item. A private key is the BEGIN line and the base64 lines after it, with or without header lines and the END line, so a document that only names the two marker lines keeps the text between them. The value of a secret-named variable is not replaced when it is a short lowercase word or a path. Header names used in code, such as `Authorization: string;` or `Cookie: req.headers['cookie'],`, are kept, and so is a URL with a port that is followed by a separator and an email address. Placeholders such as `Bearer $TOKEN`, paths, member expressions, tokenizer names, hashes and IDs are kept. Redaction is best effort. Review sensitive history yourself.

To clean a hub that already holds credentials:

```sh
spar hub redact --dry-run
spar hub redact
```

The dry run changes nothing. It prints how many values each kind of pattern found and how many rows hold them, never the values. The pattern names are `assignment`, `api_key`, `aws_key_id`, `basic_auth`, `bearer`, `environment`, `field`, `github_token`, `google_api_key`, `header`, `jwt`, `option`, `parameter`, `private_key`, `service_token`, `slack_token`, `unfinished_line` and `url_credentials`. `unfinished_line` counts unfinished session lines that older versions stored next to a capture cursor. A large `environment` count can mean that a secret-named variable in your shell holds an ordinary word.

Without `--dry-run`, spar first saves a private copy next to the database, named like `spar.db.pre-redact-2026-12-04T12-30-00.000Z.bak`, with mode 0600 on POSIX. It then replaces the values and rebuilds both search indexes in one transaction, and compacts the database and WAL afterwards. The copy still holds every original password and key. The command prints its path and says so on standard error. Check the result, then delete the copy yourself. A run that finds nothing makes no copy. If anything fails before the commit, nothing is changed and the copy is removed again. If the process is killed, a copy can remain. Delete any `spar.db.pre-redact-*` file you do not need. If another hub session is open, the redaction is saved but compaction is refused. The command still prints the report and the backup path, then exits with status 2. Close the other sessions and run `spar hub compact`. The run holds the write lock from its start to the commit, so a capture or an MCP write at the same time can fail as busy. Run it while nothing else uses the hub.

Binary attachments, project file indexes, the original provider files, old exports, earlier backups and system backups are not touched. Memory and checkpoints that an MCP client or `spar checkpoint save` writes are stored as given, and the next `spar hub redact` cleans them. Record IDs, account labels, project names, checkpoint file paths and source references are never rewritten. A match keeps its own ID inside its record while the rest of the record is redacted. Unfinished session lines stored by older versions are dropped, and capture reads them again from the session file.

### What deleting means

Deleting removes rows from the hub. SQLite uses `secure_delete` to overwrite deleted row data in database pages. Copies can remain in the WAL until a checkpoint, in pre-migration backups, in old exports, in the original provider export and in system backups such as Time Machine. `spar hub compact` checkpoints the WAL and vacuums the database. Full-text search indexes can keep traces of old text. To refresh the indexes from the remaining records, run `spar hub rebuild-index` before compacting. You manage deletion of your old exports and backups.

## Conversation branches

`spar_get_messages` takes a conversation ID, a segment ID in `segment`, or both. Use `view: "all"` for every message in segment and position order, or `view: "active"` to follow the parent chain from the current leaf. `spar_resume_context` accepts the same `view` option, and the CLI uses `spar resume --view active`. The default is `all`. Results report `message_view` and `has_branches`. An active view uses position order for legacy segments with no branch metadata. If branch links exist but there is no usable route from the leaf, the result sets `active_path_unavailable` and omits that segment's messages.

## Connect an AI account over MCP

The server uses stdio on this computer. It fixes the acting account at startup from `--as`, or from `SPAR_ACCOUNT` if you omit the flag. Register the account and grant it each project it should access before connecting.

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

List and search tools accept `offset` and `limit`, as do message and segment reads. Start at offset 0 and advance by the number of items returned. The default limit is 20 and the maximum is 100. Text fields are capped at 8,192 characters outside resume. Resume budgets the entire JSON package with `budget_chars` (default 12,000, maximum 100,000). Search excerpts preserve source text and carry provenance. Archive results are labelled as reference material. Memory proposals start pending and stay out of resume. To continue under another granted account, use `spar_append_segment` to link its native conversation ID to the existing canonical conversation.

Copy this instruction into each connected AI account:

> Use SPAR as the shared context layer for my work. When starting or resuming a project, retrieve its instructions, relevant memory and latest checkpoint. At meaningful milestones, save a checkpoint. Preserve source references. Do not invent missing history.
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

Declare accounts and projects before using them. Put each conversation in a contiguous block starting with its `conversation` record, with its segments, messages, attachments and conversation memory in reference order. A blank line or a new account, project or conversation record ends a block. Put standalone memory outside the conversation blocks. Imports stop at the first invalid record. The current conversation rolls back and earlier commits remain. Fix the source and rerun. Existing identities keep their stored data. Reimport can refresh explicitly supplied branch links and the current leaf. Owner restores can put conversation memory after the conversation blocks.

- **account** requires `provider` and `label`. An existing label must match the provider.
- **project** requires `name`. Supply optional `instructions` for new projects. Reserve `global` for grants.
- **conversation** accepts `project_id` (or null) and `title`.
- **segment** requires `conversation_id`, `provider_account_id` and `native_id`. It accepts `native_title`, `imported_from` (defaults to the source file path), and nullable `current_leaf_native_id`. Map a Claude export’s `current_leaf_message_uuid` to this field.
- **message** requires `segment_id`, nonnegative integer `position`, `role` and string `content`. It accepts `native_id`, nullable `parent_native_id`, `model` and `raw_json`. Map a Claude export’s `parent_message_uuid` to `parent_native_id`. Parent and leaf IDs refer to native message IDs in the same segment. Encode the original JSON, including tool calls, as a string in `raw_json` to preserve its formatting verbatim. Messages use the native ID when supplied and the position within the segment otherwise.
- **attachment** requires `message_id` and `name`. It accepts `kind`, `note`, `status` and `content_base64` (standard padded base64). Content is required for `present`. The report lists attachments stored as `missing` or `inaccessible`.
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
