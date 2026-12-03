# Continuity hub: handoff

Read this first if you are continuing the continuity work (Claude Code, Codex or another agent). The thesis: the account provides intelligence, SPAR provides continuity, the user owns the history.

## Architecture (as built)

- One local hub, the start of Phase 2 of the plan. Code in `lib/hub/`, loaded only by hub commands, Node 22.5 or later (`node:sqlite`). The rest of spar stays Node 18.
- One WAL-mode SQLite database per trust boundary: `~/.spar/hub/spar.db` by default, `SPAR_HUB_DIR` to override. Folder 0700, database, sidecars, migration backups and new exports 0600 on POSIX. Secure deletion is enabled. The owner-only `spar hub compact` checkpoints, vacuums and reports database and WAL sizes. One connection per command or MCP process, with no daemon. No network, no paid inference, no credentials stored.
- Schema (`lib/hub/store.js`, migrations table; version 2 adds capture state, version 3 adds parent and current leaf IDs, and version 4 adds shared folder and file metadata plus a file index): provider_accounts, projects, conversations, conversation_segments (one canonical conversation can hold segments from several accounts and providers), messages (exact content plus `raw_json` verbatim), attachments (present, missing or inaccessible), memory_entries (scope, kind, status verified/pending/rejected, supersedes), checkpoints, import_runs, access_grants, FTS5 tables for messages and memory.
- Import: the public canonical JSON Lines format in `docs/HUB.md` (`lib/hub/import.js`). Reads fixed-size chunks, hashes the source incrementally and rejects lines over 256 MiB. Imports are idempotent and transactional per conversation and report missing attachments. Provider export readers convert into this format; the Claude export reader lives in the private desktop app, per the open-core boundary.
- Access: an account reads a project only with a grant; `global` covers global memory and project-less history. Stdio MCP fixes the acting principal from the local owner’s startup configuration. Explicit unauthorized project selectors return a generic denial. Local owner commands manage access, retention, memory review and canonical export and restore.
- Continuity (`lib/hub/continuity.js`): checkpoints, `resumeContext` (bounded package with all messages or the active branch path, with archived text labelled as reference material), `appendSegment` (link a new native conversation to an existing canonical one).
- Search (`lib/hub/search.js`): FTS5 with phrase, project, provider, account and date filters; results carry source references and exact excerpts.
- MCP (`lib/hub/mcp.js`): `spar mcp --as <account>` over stdio. Tools: spar_list_projects, spar_get_project, spar_list_conversations, spar_get_conversation, spar_get_messages, spar_search_history, spar_search_memory, spar_get_memory, spar_propose_memory (pending only), spar_create_checkpoint, spar_get_checkpoint, spar_resume_context, spar_append_segment, spar_get_working_state.
- Project files (`lib/hub/files.js`): the local owner registers folders and scans metadata and bounded UTF-8 text. Granted clients use `spar_list_project_files`, `spar_search_project_files` and `spar_read_project_file`. Reads check the relative path and source hash. The synthetic remote bridge exposes the same tools under `continuity:read`.
- Capture in `lib/hub/capture.js` is read-only and incremental. Run `spar history capture claude-code` for the Claude Code projects tree or `spar history capture codex` for dated rollout files under the Codex home’s `sessions/` tree. Both use saved folder mappings and grants from the account selected with `--as`.

## Tests and evidence

- `npm test` runs everything; hub tests are in `test/hub.js` and skip below Node 22. Covered with synthetic data: search with provenance (A), reimport (D), isolation (E), no network (F), failure recovery (G), provenance (H), incomplete capture (I), cross-account resume and segment linking (C) through MCP, capture edge cases. Hardening tests cover v1, v2 and v3 migrations, concurrent writes, FTS repair, branch views, owner commands, export and restore, and denied MCP reads and writes across project and global scope.
- Migration fixtures use shipped v1, v2 and v3 SQL and cover row preservation, Claude Code parent recovery and readable backups after rollback. Run the synthetic import benchmark with `node scripts/bench-hub-import.js 300`. On macOS with Node 25.3.0, it imported 21,040 records (300.01 MiB) in 5.83 seconds with 75.88 MiB peak RSS.
- Real client check: Claude Code connected through `spar mcp --as` as a second account found another account's archived message with its source reference and resumed from its checkpoint.

## Known gaps

- Remote MCP defaults to local. Guided setup verifies a named Cloudflare Tunnel against the fictional hub before the owner selects a single real project. Private activation uses separate client registrations, existing named permissions and grants scoped to that project. See [SPAR remote](REMOTE.md) for setup, watch, doctor and reset.
- Memory review, conflict UI and desktop screens are pending.
- ChatGPT export reading remains on the roadmap.
- Provider branch data can omit a parent or current leaf. Active views flag an unavailable path. Canonical exports restore user records and grants. Capture cursors, mappings and import logs stay local.
- A date-only `--until` means midnight UTC.
- Real Claude exports may contain formats the reader has not seen; it fails cleanly and reports.

## Next tasks

1. Review private activation and run the full HTTP suite where loopback sockets are available. Verify named tunnel setup and authorization in Claude and ChatGPT with a Cloudflare account and hostname you control.
2. Add a unified timeline and a memory review UI.
3. Add desktop import, search, resume and grant management, then Codex and ChatGPT adapters.

## Commands

```sh
# Put Claude Code and Codex on PATH first if needed.
spar hub init
spar account add claude "Claude A"
spar account add claude "Claude B"
spar history import claude.jsonl --as "Claude A"      # from a provider export converter
spar grant "Claude B" Orchard
spar history search '"exact phrase"' --as "Claude B" --project Orchard
spar checkpoint save --as "Claude A" --project Orchard --objective "..." --next-actions "..."
spar resume --as "Claude B" --project Orchard
spar history capture claude-code --as "Claude A" --map ~/code/orchard=Orchard
claude mcp add spar -- spar mcp --as "Claude B"        # connect Claude Code
```

## Rules for whoever continues

- Extend `lib/hub`; do not add a second store. Keep raw data next to normalized data; never replace transcripts with summaries.
- No paid inference, no account rotation, no credential extraction, no scraping, no edits to providers' own files.
- Author and reviewer from different vendors; no AI attribution in commits; plain language, no em dashes.
