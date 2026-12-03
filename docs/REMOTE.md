# SPAR remote connector

SPAR remote lets an MCP app connect to a fictional continuity hub over HTTP. It uses Node 22.5 or later with SQLite. Early Node 22 releases need `NODE_OPTIONS=--experimental-sqlite`. The rest of spar still runs on Node 18.

## Modes

- **LOCAL** is the default. There is no listener. The local hub and stdio MCP still work.
- **SYNTHETIC** runs in the foreground on `127.0.0.1`. It uses `~/.spar/remote-synthetic/spar.db` and seeds Fake Moon Orchard and Fake Cloud Harbor with fictional conversations, memory and checkpoints. You can set `SPAR_REMOTE_SYNTHETIC_DIR` to another empty directory. Keep the same setting for start and grant commands. The connector refuses overlapping paths and existing unmarked databases.
- **PRIVATE** is unavailable. Starting it requires future acceptance tests and explicit owner approval for one project. Synthetic mode never switches to private.

Keep the synthetic hub fictional, including anything a connected client writes. The database stays on your computer. Retrieved text goes to the connected AI provider and may pass through your tunnel provider during testing.

## Local owner commands

```sh
spar remote init
spar remote start --synthetic
spar remote status
spar remote clients
spar remote pending
spar remote approve <request-id>
spar remote deny <request-id>
spar remote grant <client-id> "Fake Moon Orchard"
spar remote grant <client-id> "Fake Moon Orchard" --checkpoint-write
spar remote ungrant <client-id> "Fake Moon Orchard"
spar remote revoke <client-id>
spar remote stop
```

Init creates a private directory at `~/.spar/remote` with `config.json`. The default port is 8787. Use `--port N` to override it for a run. Start prints the MCP URL.

When your app asks to connect, the terminal prints the request ID and the client-supplied name. The consent page also shows the full callback URI. Check that you started the request and recognize the callback. Run `spar remote approve <request-id>` locally, then click **Continue**. Use `spar remote deny <request-id>` to reject a request. Use `spar remote pending` to list requests awaiting approval, including their IDs, sanitized client names, callback URIs with queries removed, and creation times. Each approval is tied to one request and expires five minutes after the request starts. If Continue fails after consuming approval, start a new request.

Use `spar remote clients` to find the approved client's ID. A new client has no project access. Grant adds `continuity:read` for one project. This covers project instructions, history, approved memory, resume context, checkpoints, working state and shared project files. Add `--checkpoint-write` to also grant `continuity:checkpoint:write`. This permission only allows creating checkpoints. Existing write grants become checkpoint write grants. Status and clients show the named permissions. Ungrant removes both permissions. Remote memory proposals and segment appends are disabled.

The project file tools under `continuity:read` are `spar_list_project_files`, `spar_search_project_files` and `spar_read_project_file`. They use the same project grant rules as the other read tools. Remote file reads return up to 8 KiB per page to fit the bridge response limit. Pass `next_offset` as `offset` to continue. The synthetic bridge can only serve files indexed in its separate fictional hub. Folder management and scanning are owner CLI operations for the local hub.

Each checkpoint records its creator and the canonical conversation if supplied. `spar_get_checkpoint` returns the latest matching checkpoint. Pass `history: true` with optional `limit` and `offset` to list matching versions newest first. Remote clients can create versions and read them with the corresponding project permissions.

Revoke disables an entire client while other clients keep working. Stop ends the activation and invalidates every live token. The configuration, registrations and grants persist. Every new run requires an explicit start and fresh OAuth authorization.

## Try a Cloudflare quick tunnel

1. In one terminal, run `cloudflared tunnel --url http://127.0.0.1:8787`. Keep it running and copy the HTTPS origin it prints.
2. In a second terminal, run `SPAR_REMOTE_PUBLIC_URL=https://YOUR-TUNNEL.trycloudflare.com spar remote start --synthetic`. Use the same port in both terminals. This origin is used for OAuth discovery and token binding.
3. Add the printed public `/mcp` endpoint as a custom connector in your app. Approve the request with the local CLI, then click Continue. Grant one fictional project and try listing projects and retrieving its context.
4. Run `spar remote stop`, then end the tunnel in its terminal.

The quick tunnel URL is public during the test. OAuth still controls access. The CLI only prints the tunnel command. Client and tunnel compatibility must be checked with the apps before relying on this setup.

## Security model

OAuth public clients register redirect URIs and use PKCE S256. The owner approves each authorization request locally. The form is bound to that request and checked for cross-site submissions. An OAuth authorization code in the client’s own callback URL is standard. The callback page belongs to the client. The bridge derives the acting account from an access token bound to the configured issuer, MCP resource and scope. Tokens are short-lived, held only as hashes in memory and invalidated when the bridge stops. Refresh tokens rotate. Each tool call checks the current named project permissions in the synthetic hub. Owner operations are available only through the local CLI.

The bridge limits request size, response size, request rate and concurrency. Use `limit` and `offset` to page through list and search results. If a response exceeds the 40,000-character limit, request a smaller page or resume budget. The private audit log at `~/.spar/remote/audit.jsonl` records tool calls using time, client ID, tool, project ID when available, result and response bytes. It contains no request or response text, codes or tokens.
