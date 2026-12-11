# Changelog

## Unreleased

- Removed the animated demos from the README and landing page.

- Install or try spar directly from GitHub.

- Updated public copy and CLI help to describe the current players, connector runs and local hub.

- Sandboxed `--code` matches on macOS for Claude Code, Codex and probed Gemini, with hardened git, network off by default and managed-policy checks.
- Local continuity hub (`spar hub`) storing projects, conversations, branches, memory, checkpoints and match history in SQLite (Node 22.13 or later).
- Read-only listing of local hub account metadata with `spar account list`.
- Hub history and memory search (`spar history search`, `spar memory search`) with typo recovery, name ranking and owner-managed aliases (`spar alias`).
- Project folder sharing and indexing (`spar project folder`, `spar project files scan`) and best-effort credential redaction (`spar hub redact`).
- Local CLI session capture for Claude Code, Codex and Gemini (`spar history capture`), scheduled autocapture on macOS and Windows (`spar history autocapture`), and canonical JSONL import and export (`spar history import`, `spar hub export`).
- Local MCP server (`spar mcp`) with automatic reload on spar updates, grant-scoped context, optional app chat saving (`spar runs save-every-reply`) and out-of-the-box local runs.
- Remote MCP connectors (`spar remote`) through Cloudflare Tunnel or Tailscale Funnel with OAuth approval, per-client project grants, persistent sign-ins and audit logs.
- Remote MCP reloads tool workers after spar updates and reports the served version and pending updates in `spar remote status`.
- A worker crash during a remote update check starts one recovery and keeps the replacement available to signed-in clients.
- Remote reloads let active runs finish and reap idle retired workers, including legacy workers that linger after disconnecting, after a configurable grace period.
- Chat-app runs (`spar_run`, `spar_consult`, `spar_plan_run`, `spar_start_run`) with fast parallel and multi-player relay modes (up to four players), live turn updates, lockdown probes (`spar runs probe`), plain player names and default memory recall.
- Match recall (`spar --recall`, `spar --recall-project`) giving both players a project brief and Claude Code read-only project search.
- Encrypted hub sync (`spar hub sync`) across machines through a shared folder such as Dropbox, with terminal fingerprint pairing, snapshots and paper recovery codes.
- Hub sync can remove a local device and its stored keys. Rotation retires the previous key once the new group publishes.
- More players and account controls: Gemini through Antigravity CLI, named Claude and Codex profiles (`spar players add`), Claude API budget players (`spar players budget anthropic`), capped OpenRouter connector players and usage/overage tracking (`spar players list`, `spar players overage`).
- Task planning (`spar plan` with `SPAR.md` directives) and image generation (`spar image` and `generate_image`).
- Redesigned terminal pong animations (`spar demo animations`), active-match tracking and direct Windows CLI launching without `cmd.exe`.

## 0.1.1 (2026-11-03)

- `doctor` checks that Claude Code and Codex are signed in, not just installed, and a match will not start if a side is signed out.
- If Codex cannot reach OpenAI, spar shows a reconnecting status instead of hanging, and stops with a clear message after two minutes.
- Claude vs Claude and ChatGPT vs ChatGPT matches distinguish the two sides.
- Hints show `npx spar-ai` when run through npx.
- Added README FAQ and launch video.

## 0.1.0 (2026-11-02)

- First release: Claude and ChatGPT rally on any question until one concedes.
- Live activity, word count while writing and an animated status mark for each side.
- Each side keeps its own resumed conversation and chat-app brief outside code matches.
- When a side asks a question, your answer goes back to that side.
- Any model on OpenRouter can play either side with your own key (`--right openrouter:google/gemini-2.5-pro`), with cost estimates before and actual cost after.
- `--code` matches in your git repo, one commit per turn.
- Pick models and effort per side, pipe in material and save match reports.
