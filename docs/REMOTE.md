# SPAR remote connector

SPAR remote lets an MCP app connect to a continuity hub over loopback HTTP or through a named Cloudflare Tunnel or Tailscale Funnel. Connector runs can also use a Cloudflare quick tunnel. It uses Node 22.24 or later in the 22 line, or Node 24 or later, with SQLite that has full-text search (FTS5). The rest of spar still runs on Node 18.

## Modes

- **LOCAL** is the default. There is no listener. The local hub and stdio MCP still work.
- **SYNTHETIC** runs in the foreground on `127.0.0.1`. It uses `~/.spar/remote-synthetic/spar.db` and seeds Fake Moon Orchard and Fake Cloud Harbor with fictional conversations, memory and checkpoints. You can set `SPAR_REMOTE_SYNTHETIC_DIR` to another empty directory. Keep the same setting for start and grant commands. The connector refuses overlapping paths and existing unmarked databases.
- **PRIVATE** runs in the foreground behind a locally managed, named Cloudflare Tunnel or a foreground Tailscale Funnel. By default it can serve one owner-selected project from your local hub. Setup and activation are separate commands.

- **RUNS** runs in the foreground behind an account-free Cloudflare quick tunnel. It exposes connector runs and their connection-owned results. An explicitly granted write-only chat save is optional.

## Run spar from a web app

1. Install the official `cloudflared` CLI, prepare a local hub project, and run `spar remote start --runs`.
2. Add the printed HTTPS `/mcp` URL in an app that supports custom remote MCP servers and OAuth. Use `spar remote pending`, approve with `spar remote approve <request-id>`, and finish authorizing in the app.
3. Find the client ID in `spar remote clients`. Run `spar runs grant <client-id> <project> continuity:run`. Optionally grant `continuity:history:write` the same way to let the app save its messages.
4. Ask the app to consult a player or plan and start a debate. It can poll the run ID and return the result to this chat. `spar remote stop` closes the tunnel. Its address changes on restart, so update the app's connector URL and authorize again.

Cloudflare carries the app's requests to your machine. OAuth approval establishes the connection. Each project then needs the owner grant. There are no remote hub read tools in runs mode. A run can opt into a recall brief from its granted project and matching global memory. Project file evidence is available on private connections that have the file reader and its history grant. See [connector runs](HUB.md#connect-an-ai-account-over-mcp). Runs use Claude Code after a local pass from `spar runs probe claude`, plus any capped OpenRouter player you enabled. ChatGPT (Codex) is available after `spar runs probe codex` passes and the installed CLI version exactly matches the recorded version. After a later Codex update, or a changed Codex or Claude recipe, spar starts the check by itself in the background when the connector or bridge starts, or at the next request. For each of the two: one check at a time, one per version a day, at most three a day, and five minutes between attempts that ended before any turn. The first check on a computer stays manual. Gemini can review connector runs after `spar runs probe gemini` passes for the exact installed Antigravity CLI version on this platform. Gemini plans are accepted with web on, off or unset; with web off or unset they warn that Gemini may still search. The model writes search queries and sends them to Google, and they may include text from the prompt. File, command, URL-fetch and MCP tools remain blocked. On Windows, Gemini connector runs need a pass from `spar runs probe gemini` on that PC. The player has no file, shell or MCP tools. Claude's web search never fetches a URL, so the app cannot reach services on your computer or network through it. Codex web search runs on OpenAI's servers and has not been exercised with a real search in the probe. An internal error reaches the app as a generic refusal. `spar remote reset` also removes approved runs-only connections. Later debate turns receive the task and the preceding reply. Saved conversations stay in the hub and can contribute full messages when recall is on. The app must have custom MCP support for this setup, and live compatibility with Claude, ChatGPT and Gemini web clients has yet to be verified.

## Ask a local player from a chat app

Name only local players to keep a run local-only. This works in desktop stdio and both remote modes (PRIVATE and RUNS), including on a phone. Look for `local_only: true` in the plan and its disclosures. Spar skips any cloud always-player, turns off web search and makes no cloud model calls. Recall reads the local hub within the app's grants. Only the local players receive the brief.

The reply goes back to the chat app that asked, so its own history rules still apply. Spar keeps the run, prompts and replies out of cloud sync. Use `spar runs audit <run-id>`, `spar_get_run_result` or `spar_get_run_events` to read the replay. Adding a cloud player such as Codex makes the run mixed (`local_only: false`) and normal sync rules apply.

Local players draft; they never review.

A local player you set up with `spar keys add local <alias>` can be asked by name from any chat app that runs players: Claude Desktop (with or without `--machine`), claude.ai, ChatGPT and Gemini on web and phone, and the Claude Desktop custom connector. Say "ask Qwen" and the app passes `qwen` (or `local:qwen`) to `spar_run`, `spar_plan_run`, `spar_start_run` or `spar_consult`, alone or with cloud players. Ask the app to list players to see each local one with its cost (`$0`), where it runs ("your PC (tailnet-only)" or "this machine (local)") and whether it answered a health check just now. A renamed local player still answers to its old names, listed under `aliases`.

The player list shows `max_minutes` per local turn, including fast openings. Change it with `spar keys set local@qwen --max-minutes 30`. Slow prompts trigger a warning for named players and a skip for automatic picks. The chat still pauses after its usual follow limit while the run continues in the background. Say “check” to continue.

Turn on automatic selection with `spar keys auto local@qwen on`. It starts off. Qwen can then lead a private, local or offline request, fill a gap when a subscription player is capped, unavailable or signed out, or join as the always-player (`spar runs always-player local:qwen`). Asking for a free player or saying "without paying" lets Qwen join after the cloud players if there is room. A free request can still use cloud players.

A private request names the cloud players that will see it. If Qwen cannot play, the notice explains why. Name only `qwen` to keep the run on your PC.

Every local player spar leaves out is named in the plan notices with one plain reason: `skipped: Qwen, auto-pick is off`, `subscription players are available`, `prompt exceeds 262k context window`, `does not accept image input`, `PC is off or asleep (unreachable)`, `API key rejected`, `no web search` or `busy`. Code runs never include a local player. A local player you name is never skipped quietly: a prompt past its window is refused before anything starts, and one that drops mid-run is reported with `error_code: local_unreachable`. A local player spar picked on its own that drops mid-run is skipped with a notice and the other players finish.

If the PC is off, asleep or llama-server is not running, spar refuses a named local player before anything starts and names the players that work. A local player has no web search, so it answers without the web and the plan says so. Players list `model_class` (`local_chat`), `inputs` (text only), `session` (one request at a time) and `context_tokens`. A chat app never sees the address, host name or key of your local server, and the key never appears in a plan, result or log.

Keep the synthetic hub fictional, including anything a connected client writes. The database stays on your computer. Retrieved text goes to the connected AI provider and may pass through your tunnel provider during testing.

## Reconnect a chat app

Claude.ai, ChatGPT and Gemini on web and phone, and the Claude Desktop custom connector, can register a new client on reconnect. The same owner commands apply on Mac and PC.

1. Run `spar remote clients`. Check the old ID, its `runProjects` (project names) and `canSave` (chat saving in at least one project). These fields show active access, so a revoked client shows no active grants.
2. Check the new callback and request with `spar remote pending`. Run `spar remote approve <request-id> --like <old-client>` before continuing in the app. Use a full client ID or its unique last eight characters. Private approvals can also add `--runs <project>` and `--global`.
3. Already finished sign-in? Run `spar remote grant-like <new-client> <old-client>` and refresh the app's tools. The target must be approved and active. The source can be revoked. Both clients must be registered in the same connector mode.

Copying adds all grants allowed by setup, including project and global history, checkpoint writing, runs, chat saving and image generation. It keeps existing grants and leaves sign-ins separate. Apps choose their own names. Matching names only trigger a warning about missing runs or saving. Verify both IDs before copying.

To grant just one permission, use `spar remote grant <client> <project> --run` or `spar remote grant <client> <project> --save`. Without a project these use the selected project or Chats. For a previous run owned by this client, `spar remote grant <client> <run-id> --for-run` restores run access to its project. These commands also accept unique eight-character suffixes.

`spar remote grant` and `spar remote ungrant` take `--project-id <id>` in place of the project, and `spar remote approve` takes it in place of `--runs <project>`. A plain value that is the name of one project and the ID of another is refused, and both projects are listed.

## Connect Gemini to the private connector

1. Start the private connector using the setup below. Use `--all-projects` during setup if you want to grant global history.
2. In Gemini at gemini.google.com, open **Connectors**, then **Create custom app**. Paste the printed HTTPS connector URL ending in `/mcp`, tick the notice and select **Connect**.
3. In your terminal, run `spar remote pending` and match the request to the one you just started. Run `spar remote approve <id> --runs <project> --global` to grant runs for that project and global history. Omit `--global` if you only want runs or did not enable all projects during setup.
4. Finish authorization in Gemini. To check the connection with a project that can run Codex, ask “use spar to ask codex to reply with the single word ready”.

Gemini registers six Google redirect URIs. The bridge accepts up to ten per client. Registration refusals go to the bridge’s standard output, for example in `remote-start.log` if you redirect the output there.

The connector supports public clients and clients that authenticate with a secret using HTTP Basic or form fields. SPAR returns a generated secret once at registration and stores its SHA-256 hash. All clients still need local approval and S256 PKCE. `spar remote clients` shows the registered authentication method.

## Set up private mode with Cloudflare

1. Set up the local hub and create or import the project you want to share. Have a hostname ready on a domain you manage in Cloudflare, such as `spar.example.com`. Install the official `cloudflared` CLI for your platform.
2. Run `spar remote setup`. It checks the runtime, cloudflared and the local port. If you have no origin certificate, complete the official Cloudflare login in your browser.
3. Enter the hostname when prompted. Setup creates or reuses its named tunnel, asks cloudflared to route DNS, and writes `~/.spar/remote/cloudflared.yml` with mode 0600. Cloudflared refuses conflicting DNS records. Pick an unused hostname or resolve the conflict yourself before retrying. Setup keeps the hostname and tunnel identity. Cloudflared keeps its own credentials.
4. Setup briefly runs the fictional hub through the tunnel. It checks OAuth discovery, a 401 for anonymous MCP calls and a 403 for a wrong Origin, then shuts down the bridge and tunnel. It saves completed steps so you can run setup again after an interruption.
5. Choose one local project by number. Enter leaves private activation disabled. Answer `yes` to allow checkpoint writing for the selected project. Enter defaults to read-only access.
6. Run `spar remote start --private` and leave that terminal open. SPAR checks that the configured tunnel still exists and that public HTTPS reaches this bridge before accepting connections. The command prints the connector URL, such as `https://spar.example.com/mcp`.
7. In Claude, open **Settings**, **Connectors**, then **Add custom connector**. In ChatGPT, open **Plugins**, select **+**, then **Add custom MCP server**. Paste the connector URL. Use `spar remote pending` to inspect the request. Run `spar remote approve <id>`, or use `spar remote approve <id> --runs <project>` to grant run access before the app fetches its first tool list. Then select **Continue** in the browser.
8. Use `spar remote clients` to find the client ID. Run `spar remote grant <client-id> <project>`. Add `--checkpoint-write` only if setup allowed writing and you want to grant it to that client. Each client needs its own grant, and only the project selected during setup is available.

If the same Claude account also uses a local Claude Desktop connector, name the custom connector **SPAR** and set `--machine` on each [local connector](HUB.md#add-spar-to-a-chat-app). The local tools then direct phone and claude.ai web chats to the custom connector by default.

## Set up private mode with Tailscale

1. Install Tailscale and sign in to a tailnet you control. Put the CLI on PATH. On macOS, spar also checks `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.
2. Enable MagicDNS and HTTPS Certificates in the Tailscale DNS admin console. Ask your tailnet admin to authorize this device for Funnel with the `funnel` node attribute. See [Tailscale Funnel requirements](https://tailscale.com/docs/features/tailscale-funnel). SPAR leaves installation, sign-in and tailnet policy to you.
3. Run `spar remote setup --tailscale`. SPAR reads the device's stable `ts.net` name, checks Serve and Funnel for conflicts with HTTPS port 443 or the configured loopback port, and verifies public HTTPS using the fictional hub. Select a project and choose whether to allow checkpoint writes.
4. Run `spar remote start --private`. Keep that terminal open. SPAR starts a foreground Funnel to its loopback listener and prints the public connector URL. Use the same OAuth approval and client grant steps as with Cloudflare.

## Select all projects and global history

Add `--all-projects` to either setup command to make all current and future projects eligible for individual client grants. Each approved client still needs `spar remote grant <client-id> <project>` for each project. Repeat `--runs <project>` at approval to grant run access to multiple projects. Add `--global` to the same approval command to grant read-only access to history without a project. You can also grant that access after OAuth with `spar remote grant <client-id> global`. Use `spar remote ungrant <client-id> global` to remove that grant. Global grants are read-only. The setup checkpoint choice still applies to project grants.

Use `spar remote stop` to end the bridge and its tunnel process. For Tailscale, this ends the SPAR foreground session. Every restart requires an explicit `spar remote start --private`. Approved clients stay signed in across restarts, as described in [Sign-in lifetime](#sign-in-lifetime). To change the hostname, selected project, or setup checkpoint policy, stop, reset, and run setup again. Private and synthetic clients and grants are separate. Owner commands use the active mode, or private setup while stopped if one is complete.

## Watch, diagnose and reset

- `spar remote watch` follows new audit entries and pending approvals in a second terminal. It shows the time, a shortened client ID, tool, project ID, result and response size. It prints the local approval command for new requests. Press Ctrl-C to exit. The monitor reads state and prints no request or response text, tokens or authorization codes.
- `spar remote doctor` checks the configured transport, loopback HTTP, public HTTPS, the effective DNS route and OAuth discovery. For Funnel it checks the Tailscale CLI, device DNS name and tailnet prerequisites. Start the bridge and tunnel for full checks. Cloudflare can proxy the DNS record, so doctor verifies routing by checking that the public hostname reaches the current bridge.
- `spar remote reset` asks you to type `reset`. With Funnel it clears SPAR’s saved setup, private client registrations and their saved sign-ins and leaves Serve, other Funnels and tailnet policy alone. With Cloudflare it removes the SPAR tunnel configuration, saved selection, private client registrations and their saved sign-ins. Use `spar remote reset --delete-tunnel` to also delete the tunnel if this setup created it. Both forms leave DNS records, your Cloudflare login certificate, the local hub and other tunnels in place. When deleting the tunnel, cloudflared also attempts to remove that tunnel’s credentials file. Remove or update obsolete DNS records yourself in Cloudflare.

## Local owner commands

```sh
spar remote init
spar remote start --synthetic
spar remote status
spar remote clients
spar remote pending
spar remote approve <request-id> [--runs <project>]... [--global] [--like <client>]
spar remote grant-like <client> <from-client>
spar remote deny <request-id>
spar remote grant <client-id> "Fake Moon Orchard"
spar remote grant <client-id> "Fake Moon Orchard" --checkpoint-write
spar remote ungrant <client-id> "Fake Moon Orchard"
spar remote revoke <client-id>
spar remote stop
```

Init creates a private directory at `~/.spar/remote` with `config.json`. The default port is 8787. Use `--port N` to override it for a run. Start prints the MCP URL.

When your app asks to connect, the terminal prints the request ID and the client-supplied name. The consent page also shows the full callback URI. Check that you started the request and recognize the callback. Run `spar remote approve <request-id>` locally, then click **Continue**. Use `spar remote deny <request-id>` to reject a request. Use `spar remote pending` to list requests awaiting approval, including their IDs, sanitized client names, callback URIs with queries removed, and creation times. Each approval is tied to one request and expires five minutes after the request starts. If Continue fails after consuming approval, start a new request.

Use `spar remote clients` to find the approved client's ID. A new client starts without project access unless you grant it during approval. Grant adds `continuity:read` for one project. This covers project instructions, history, approved memory, resume context, checkpoints, working state and shared project files. Add `--checkpoint-write` to also grant `continuity:checkpoint:write`. This permission only allows creating checkpoints. Existing write grants become checkpoint write grants. Status and clients show the named permissions. Ungrant removes both permissions. Remote memory proposals and segment appends are disabled.

The project file tools under `continuity:read` are `spar_list_project_files`, `spar_search_project_files` and `spar_read_project_file`. They use the same project grant rules as the other read tools. Remote file reads return up to 8 KiB per page to fit the bridge response limit. Pass `next_offset` as `offset` to continue. The synthetic bridge serves files indexed in its separate fictional hub. The private bridge serves files indexed for the selected project. Folder management and scanning are owner CLI operations for the local hub.

Each checkpoint records its creator and the canonical conversation if supplied. `spar_get_checkpoint` returns the latest matching checkpoint. Pass `history: true` with optional `limit` and `offset` to list matching versions newest first. Remote clients can create versions and read them with the corresponding project permissions.

Revoke disables an entire client while other clients keep working. It also deletes that client's saved sign-ins at once. Stop ends the activation and invalidates every access token. The configuration, registrations and grants persist. Every new run requires an explicit start. Synthetic and runs-only clients also need fresh OAuth authorization after a restart. Private clients do not.

### Sign-in lifetime

In private mode an approved client stays signed in until you revoke it, reset private setup, or it goes unused for 90 days. Access tokens last 15 minutes. The app then uses its refresh token to get new ones without asking you. Each refresh moves the 90-day limit forward, so a connector you use keeps working with no fixed end date. A restart of `spar remote start --private`, for example after a reboot, costs the app one silent refresh. It does not need a new approval.

On both full and runs-only connectors, revoking the current refresh token or any of the last 200 used refresh tokens still on record immediately ends that sign-in, including access and any pending 15-second retry window.

For apps that sign in without a client secret (Claude, ChatGPT), refresh tokens rotate on every use. If an old refresh token is used again, SPAR treats it as stolen and ends that sign-in, so the app needs a new approval. SPAR remembers used refresh tokens for 90 days after use for this check, also across restarts. Apps that prove themselves with a client secret on every refresh (Gemini) keep the same refresh token, because some of them reuse it; revoking the app or 90 days without use still ends the sign-in.

The bridge saves sign-ins in `~/.spar/remote/private-tokens.json` with mode 0600. The file holds SHA-256 digests of refresh tokens, never the tokens themselves, plus the client ID, scope, resource, expiry and revoked state. Access tokens stay in memory only. Delete the file to sign every private client out. Synthetic and runs-only modes keep sign-ins in memory only.

### Updating while running

`spar remote start` runs a small front process that owns the local HTTP listener, the Cloudflare Tunnel or Tailscale Funnel, and all OAuth sessions and tokens. MCP tool requests are served by a worker process loaded from a private copy of the installed spar folder. The copy is in `~/.spar/worker-code`, and a later start removes it at least an hour after its last use. If no copy can be made, spar says so, runs the worker from the installed files and needs a restart after each update.

When spar's `.js` or `.json` files on disk change (for example after `git pull`) and read the same on two consecutive checks, the front starts a fresh worker with the new code and loads the new OAuth handler in the front. New sign-in and MCP requests switch together. The listener, tunnel or Funnel, and active OAuth sessions and tokens stay intact. Pending approvals and unused authorization codes can still complete within their original deadlines. Used codes and refresh tokens keep their existing replay checks, including the refresh retry grace period. Clients with an open `GET /mcp` SSE stream receive `notifications/tools/list_changed` right away; clients that accept `text/event-stream` on `POST /mcp` receive it on their next request.

If a connector run is active, the swap waits until active runs finish (up to 15 minutes by default, configurable with `SPAR_REMOTE_MAX_WAIT_MS`) before switching new requests to the updated worker. Existing requests and runs continue in the old worker until they finish. If the new code does not start or fails to load, the front logs that once on stderr, with the cause, and keeps serving both the existing OAuth handler and worker. It tries the new code again by itself: after 30 seconds, then after twice as long each time, up to 15 minutes between tries (at most eight tries in the first hour and four in each hour after that), and at once when the files change. It logs once more when the new code is in use.

A new version may first have to upgrade your saved history, which can take minutes. The running worker keeps serving meanwhile. Requests wait for the new worker only during its first 10 seconds, all of them together, and may then be told that spar is restarting. A new worker reports when each piece of upgrade work (the data migration, an index build, a one-time pass) starts and ends. Each piece is let finish for up to 30 minutes (`SPAR_REMOTE_UPGRADE_MS`). Outside such a piece a worker that has not started after 10 seconds, counted from the end of the last piece, is stopped and tried again. If a piece is still running at its limit, it is stopped and rolled back, and that version is not tried again until spar is installed again or restarted. When an upgrade fails, further tries do not add one backup each: a try removes the copy it made only when a whole copy from an earlier try is there.

Web and phone clients can read search notices in `spar_get_run` and `spar_get_run_events`. Clients that request progress notifications receive the same notice. Player lists explain an unknown `signed_in` with `signed_in_note`, and project lists reflect current grants. Run results report `elapsed_s` through cancellation.

After a swap, `spar_get_run` and `spar_get_run_events` read the run's saved state from the shared hub. `spar_cancel_run` records the cancellation there so the worker running it can act on it. The same account and project permissions apply.

Set `SPAR_REMOTE_RETIRE_MS` on the bridge to change the grace period before it checks whether to stop a retired worker that has yet to exit. The default is 60,000 milliseconds and the minimum is 100. The bridge stops confirmed idle workers and reaps workers that miss two checks when their last reports establish they were idle. Each check can take up to two seconds, and a stop allows up to three more seconds before a forced kill. Current workers report when each request settles and keep draining pending requests or active runs, including after an IPC disconnect. For a legacy worker that predates per-request settlement messages, each new request invalidates the cached run count because it can start background work. A zero count is cached only after all request responses have reached the bridge. A legacy worker that closes its IPC channel after receiving the retire message signals that it has drained. If it lingers after disconnecting, the bridge logs the stop and reaps it. If any requests remain unanswered after the larger of `SPAR_REMOTE_MAX_WAIT_MS` and twice `SPAR_REMOTE_RETIRE_MS`, the bridge stops the worker and logs the stop once a probe confirms zero active runs. If a legacy worker stops answering probes while its run count is unknown or positive, or while requests remain unanswered, the bridge leaves it draining because it may still own a run. Changes to the front process itself require a fresh launch, so a bridge started with an older spar needs one restart (`spar remote stop`, then `spar remote start`) before it picks up later updates as described here. Automatic sign-in reload applies to bridges launched with support for it.

If the serving worker loses IPC but stays alive, MCP requests can return HTTP 503 until it finishes draining and exits. A worker that stays alive indefinitely can require a bridge restart. A retired worker that still reports pending requests can stay alive past the retirement grace period. Its work count includes both pending requests and active runs, so the bridge keeps it alive to protect any runs it may hold.

While the bridge is running, `spar remote status` includes `version` (the code version serving sign-in and tools) and `update_waiting` (whether an on-disk update is waiting to swap in). Set `SPAR_REMOTE_NO_RELOAD=1` to keep both handlers inside the front process with automatic reload disabled.

## Try a Cloudflare quick tunnel

1. In one terminal, run `cloudflared tunnel --url http://127.0.0.1:8787`. Keep it running and copy the HTTPS origin it prints.
2. In a second terminal, run `SPAR_REMOTE_PUBLIC_URL=https://YOUR-TUNNEL.trycloudflare.com spar remote start --synthetic`. Use the same port in both terminals. This origin is used for OAuth discovery and token binding.
3. Add the printed public `/mcp` endpoint as a custom connector in your app. Approve the request with the local CLI, then click Continue. Grant one fictional project and try listing projects and retrieving its context.
4. Run `spar remote stop`, then end the tunnel in its terminal.

The quick tunnel URL is public during the test. OAuth still controls access. The CLI only prints the tunnel command. Client and tunnel compatibility must be checked with the apps before relying on this setup.

## Security model

The real hub and its database stay on your computer. The configured tunnel exposes a public HTTPS endpoint. Retrieved text reaches the connected AI provider through that transport. Keep the hostname and the Cloudflare account or Tailscale device and tailnet under your control. Private mode requires a stable hostname. Cloudflare quick tunnels support synthetic testing and runs-only mode. Private history stays disabled on quick tunnels.


OAuth public clients register redirect URIs and use PKCE S256. The owner approves each authorization request locally. The form is bound to that request and checked for cross-site submissions. An OAuth authorization code in the client’s own callback URL is standard. The callback page belongs to the client. The bridge derives the acting account from an access token bound to the configured issuer, MCP resource and scope. Access tokens are short-lived, held only as hashes in memory and invalidated when the bridge stops. Refresh tokens rotate, and reuse of an old one revokes that sign-in. In private mode, refresh token hashes are saved so sign-ins survive a restart (see [Sign-in lifetime](#sign-in-lifetime)). Each tool call checks the current named project permissions in the active hub. In private mode the bridge restricts those grants to the scope selected by the owner, including reads by conversation, segment, file or memory ID. Checkpoint creation requires both the setup permission and a client grant. Grant the run tools for a selected project with `--runs <project>` at private approval or with `spar runs grant <client> <project> continuity:run` after OAuth. Owner operations are available only through the local CLI.

Two history reads can run alongside a history search. Waiting, reading and delivery share one limit: 10 seconds for a search, 25 for other reads. A waiting app gets a turn before another app takes a second slot. Spar checks your connection, permissions and the items in the answer before replying. Revoked access stops the reply. Chat dates are checked against their source messages. Most reads retry once within the original time limit if an item changes or becomes hidden.

After the read process replies, spar warms the database cache one query at a time within the original deadline. Other requests can run between queries. Spar discards warm-up results and errors. Under the operation lock, spar checks access and the answer again in a fresh read transaction. Other programs can keep writing to the hub. Only this final check decides whether to send, refuse or retry the reply. It has up to 250 ms. A timeout returns no answer data.

For `spar_health` and `spar_enterprise_context`, totals and held flags describe the authorized snapshot at `as_of`, including zero and false. An unnamed message hidden or deleted later can still affect a total or flag. Before delivery, spar checks the connection, grants, project access, account and source scope including zero counts, and each named item.

Source states and dates, like totals, are facts as of `as_of`; the final check must return “Access changed” if the account changes or any recorded evidence is withdrawn, edited, becomes unreadable or falls out of scope, but later arrivals and newly readable, released or relinked items may wait until the next call, even if they would change a source’s state.

Spar reads web sync status separately from the database snapshot. If only that status changes, spar retries once within the original 25 seconds. A second change returns `Access changed`.

The bridge limits request size, response size, request rate and concurrency. Each client has 60 tool calls a minute, and 300 other messages such as opening a session. A refusal is HTTP 429 with `Retry-After`. If another action keeps the connection busy for about 10 seconds, the answer is HTTP 503 with `Retry-After` and the message "spar is busy". Use `limit` and `offset` to page through list and search results. Lists report `total` and `has_more`. The chat list reports `total` as null when counting would take too long on a large history. If a response exceeds the 40,000-character limit, request a smaller page or resume budget. The private audit log at `~/.spar/remote/audit.jsonl` records tool calls using time, client ID, tool, project ID when available, result and response bytes. It contains no request or response text, codes or tokens.
