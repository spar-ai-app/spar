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
spar remote grant <client-id> "Fake Moon Orchard"
spar remote grant <client-id> "Fake Moon Orchard" --write
spar remote ungrant <client-id> "Fake Moon Orchard"
spar remote revoke <client-id>
spar remote stop
```

Init creates a private directory at `~/.spar/remote` with `config.json`. The default port is 8787. Use `--port N` to override it for a run. Start prints the MCP URL. When your app asks to connect, spar prints one line with the request ID, client-supplied name, full redirect URI and a one-time owner code. Compare the request ID, name and redirect URI with the consent page. Enter the code only for the request you started. Each code works once and expires after five minutes. If approval fails after the code is accepted, start a new request. Use `spar remote clients` to find the approved client's ID. A new client has no project access.

Grant gives read access to one project. With `--write`, it also allows checkpoints, pending memory proposals and segment appends. Use provider `remote` when calling `spar_append_segment` with a remote account. Running grant again without `--write` restores read-only access. Ungrant removes project access. Revoke disables an entire client while other clients keep working. Stop ends the activation and invalidates every live token. The configuration, registrations and grants persist. Every new run requires an explicit start and fresh OAuth authorization.

## Try a Cloudflare quick tunnel

1. In one terminal, run `cloudflared tunnel --url http://127.0.0.1:8787`. Keep it running and copy the HTTPS origin it prints.
2. In a second terminal, run `SPAR_REMOTE_PUBLIC_URL=https://YOUR-TUNNEL.trycloudflare.com spar remote start --synthetic`. Use the same port in both terminals. This origin is used for OAuth discovery and token binding.
3. Add the printed public `/mcp` endpoint as a custom connector in your app. Approve it with the terminal code. Grant one fictional project and try listing projects and retrieving its context.
4. Run `spar remote stop`, then end the tunnel in its terminal.

The quick tunnel URL is public during the test. OAuth still controls access. The CLI only prints the tunnel command. Client and tunnel compatibility must be checked with the apps before relying on this setup.

## Security model

OAuth public clients register redirect URIs and use PKCE S256. The owner approves each authorization request with its own one-time code. The bridge derives the acting account from an access token bound to the configured issuer, MCP resource and scope. Tokens are short-lived, held only as hashes in memory and invalidated when the bridge stops. Refresh tokens rotate. Each tool call checks the current project grants and write access in the synthetic hub. Owner operations are available only through the local CLI.

The bridge limits request size, response size, request rate and concurrency. Use `limit` and `offset` to page through list and search results. If a response exceeds the 40,000-character limit, request a smaller page or resume budget. The private audit log at `~/.spar/remote/audit.jsonl` records tool calls using time, client ID, tool, project ID when available, result and response bytes. It contains no request or response text, codes or tokens.
