# Changelog

## 0.1.4 (unreleased)

- The private remote connector keeps approved clients signed in. A sign-in no longer ends 24 hours after approval. It ends only when you revoke the client, reset private setup, or the client goes unused for 90 days, and each refresh moves that limit forward. Sign-ins also survive a restart of `spar remote start --private`: the bridge saves refresh token digests (never the tokens) in `~/.spar/remote/private-tokens.json` with mode 0600. Access tokens still last 15 minutes and stay in memory. Reusing an old refresh token still ends the whole sign-in, also after a restart. `spar remote revoke` deletes the client's saved sign-ins at once. At 100 sign-ins, a new one replaces the one unused longest instead of being refused.

- Connector runs can overlap when their player profiles are free. Run saves retry during hub contention, and a silent player or a lost lease stops the run.
- Hub sync runs in one worker per hub and yields between short writes so connector runs can save turns. First snapshots resume from the last saved position after an interruption. Large archives also avoid repeated scans for saved row identities.
- Claude API promo players `anthropic:claude-fable-5-2`, `anthropic:claude-opus-5-5`, `anthropic:claude-sonnet-5-5` and `anthropic:claude-haiku-5-5` now play in connector runs as well as chat matches, billed only through direct Messages API calls against your promo credit. Setting a budget with `spar players budget anthropic --cap <usd> --until <time>` is the opt-in. `list_players` shows each one as available with the budget left, or unavailable with the command that fixes it. Runs record `billing: promo_api` and the cost of each turn. Web search works for these players when the run asks for it ($10 per 1000 searches, results billed as input). Code matches still refuse them. Sonnet uses adaptive thinking and the same 16,000-token turn cap as Opus.
- `spar_run` plans and starts a connector run from just a task, subject to the owner's approval setting. Without `players` it picks only players that are available: a lockdown probe pass, not signed out (spar checks sign-in first, and an unknown result counts on the probe pass) and never on paid overage. It picks Fable first for review and reasoning tasks when promo credit covers the run, plus a CLI player from another provider. Otherwise it picks two CLI players by usage headroom. The always-player is off by default. Use `spar runs always-player <id>|off` to set or disable one. Use `fable` to name Fable on promo credit. If a named promo player runs out of budget or loses its key, spar stops and asks the calling chat to check with the user. Without `turns` it is a fast run. Run status includes turn progress (with each turn's round), the billing kinds used and the final reply (the result turn of a fast run). Use the cursor and `wait_seconds` to wait for changes in the tool call.
- Connector debates accept up to four distinct players. Fast mode gives each player an opening and then runs one closer. Relay rotates through the roster and shares each peer’s latest reply. The first relay turn gets the plain task. A relay adds the always-player only when it has a turn for every player, also when spar picks the players. If an always-player that spar added on its own fails its sign-in check at the start or its budget check (at the start or before one of its relay turns), it is skipped with a notice and the run goes on, in relay and fast runs. Relay turns are numbered without gaps. An error during one of its turns, such as an API failure, still ends a relay run as before. The plan discloses web access for each player, and capped API players can join a run that enables search for other players. Match history lists and shows the full roster.
- Project selection, when no project is named: the connection's bound project (a private bridge set up for one project), then Chats when the connection can run there, then the one project the connection has a run grant for. With several run grants the refusal names up to five of them, taken only from this connection's own grants. Upgrade note: a connection with exactly one run grant (remote ones included) now runs there when no project is named, where it was refused before. The daily connector run limit is 100, and the default run event page holds six turns.
- `spar_consult` now waits up to 45 seconds by default and returns the run status (with the reply once the run has ended) instead of returning at once with `status: running`. Pass `wait_seconds: 0` for the old behavior. This is intended: one call is usually enough.
- Run waits: a wait on a plan that has not started (`planned`) answers at once and says to call `spar_start_run` after the owner approves. A wait ends at most 50 seconds after the request arrived, counting time spent planning and starting, so a slow `spar_run` still returns its `run_id`. A connection whose access is revoked during a wait gets a refusal. On the remote bridge a waiting call no longer holds the operation lock, so `spar_cancel_run`, OAuth and CLI approval are answered while it waits, and at most 12 calls wait at once so request slots stay free for calls that do not wait. Further waits answer at once with the current status.
- Only connections with run tools are told to call `spar_run`. Over stdio only run tool calls are answered in the background. The `spar_list_players` description says what it does again.
- Claude API promo players `anthropic:claude-fable-5-2`, `anthropic:claude-opus-5-5` and `anthropic:claude-haiku-5-5` now play in connector runs as well as chat matches, billed only through direct Messages API calls against your promo credit. Setting a budget with `spar players budget anthropic --cap <usd> --until <time>` is the opt-in. `list_players` shows each one as available with the budget left, or unavailable with the command that fixes it. Runs record `billing: promo_api` and the cost of each turn. Web search works for these players when the run asks for it ($10 per 1000 searches, results billed as input). Code matches still refuse them.
- Claude API requests no longer hold the budget lock while they wait for the reply, so several can run at once and their spend adds up. A lock left by a process that has ended is cleared on its own. Requests may take up to 300 seconds, so a budget must have at least that long left.
- Claude API turns with web search reserve the worst case across up to four server-side passes: the prompt four times, search results six times at 25,000 tokens each, and three search fees. A Fable turn with web now reserves about $1.87 before the prompt. The `web_search_20260209` tool worked in a live call with no beta header and no companion tool.
- A Claude API request the API refuses (an HTTP error such as 429 or 529) gives its reservation back. Aborts and broken replies still keep it, and a failed connector attempt records that amount as its `cost_usd`.
- A promo Claude API player is listed as available only when the budget left covers one turn of that model, with search when the run uses web.
- A crash can no longer leave the Claude API budget lock stuck. An ownerless lock or `.clearing` folder older than 30 seconds is cleared.
- Claude API replies warn on any stop reason other than `end_turn` or `stop_sequence`, and a reply with no text names its stop reason. Text after a web search starts on a new line, and cited web pages are listed under the reply.
- `spar_get_run_result` now reports `billing` as a list of billing kinds, for example `["subscription"]`, `["promo_api"]` or `["api_key", "promo_api"]` for a run that used both OpenRouter and promo Claude API players. Each entry is one kind, so a check for a single kind still works. A newly added Claude API key shows up in the player list at once. An effort name the Claude API does not accept is dropped for the model default.
- Claude API budget lock fixes from the third review: a stale `.clearing` folder is checked again after it is moved aside and put back if a fresh one took its place, and staging (`.new`) and released (`.old`) lock folders left by a crash are removed once they are older than 30 seconds. The per-turn budget check and the turn itself now read the run's web value the same way. The Sources list is still shown under a reply but is no longer saved in the conversation history sent back on the next turn.
- Connector runs have a fast mode, used when `turns` is left out of `plan_run`. Every player answers at once at low effort with a 100 second limit, then the first player reads all the answers and gives the final one at medium effort with a 70 second limit. A player that is signed out, fails or runs past its limit is dropped with a code (`sign_in_required`, `player_failed` or `deadline`) and the run goes on. A lockdown breach, paid overage or a cancel still stops the whole run. With one answer, that answer is the result, with a warning. With none, the run ends with `no_answers`. If the closing turn fails, the result is an answer from round 1, with a warning. Each turn records its round, start and end time and seconds, shown in `spar runs audit`. The plan shows both rounds and which provider receives whose output. Giving `turns` keeps the relay run exactly as before. In fast mode Gemini keeps its own web search, and the other players follow the plan's web setting.
- Codex and Gemini connector turns can now carry a reasoning effort. Their lockdown recipes moved to `codex-exec-readonly-2` and `gemini-reentry-23`, so run `spar runs probe codex` and `spar runs probe gemini` again before using them in connector runs.
- Connector runs have a fast mode, used when `turns` is left out of `plan_run`. Every player answers at once at low effort with a 100 second limit, then the first player reads all the answers and gives the final one at medium effort with a 70 second limit. A player that is signed out, fails, runs past its limit or whose API key cap cannot be checked is dropped with a code (`sign_in_required`, `player_failed`, `deadline` or `api_cap_unverified`) and the run goes on. A lockdown breach, paid overage, a cancel, a guarded stop or a turn still unverified after one retry stops the whole run, as in relay. An API player's key cap is checked again before it closes, and the run checks it may still go on before every launch. With one answer, that answer is the result, with a warning. With none, the run ends with `no_answers`. If the closing turn fails, or the closer's own check did not pass, the result is an answer from round 1, with a warning. The record names the result turn (`result`), and `get_run_result` returns that turn's reply. Each turn records its round, start and end time and seconds, shown in `spar runs audit`. The plan shows both rounds and which provider receives whose output. Giving `turns` keeps the relay run exactly as before. In fast mode Gemini keeps its own web search, and the other players follow the plan's web setting.
- A connector run whose check of the hub fails (for example a database read error) now ends as an error with `run_check_failed`, not as a cancel. This applies to relay and fast runs. `spar_get_run_events` no longer fails on a fast run stopped before a turn launched. It leaves that turn out.
- Codex and Gemini connector turns can now carry a reasoning effort. Their lockdown recipes moved to `codex-exec-readonly-2` and `gemini-reentry-23`, so run `spar runs probe codex` and `spar runs probe gemini` again before using them in connector runs. The Claude recipe keeps its ID: Claude already took `--effort` outside its lockdown arguments, and those arguments are unchanged.

- A denied command no longer ends a Gemini code match. If Gemini tries a command code mode does not allow (such as `npm ci`, `npx`, `git add` or `rm`), spar prints what it tried ("Gemini tried `npm ci`, which code mode does not allow") and resumes the same conversation with the list of commands it can run. It does this up to 2 times per turn. If the command is still denied, the turn ends with a warning, what it changed is committed like any other turn, and the next player goes on. The denied command text (redacted, at most 200 characters) is saved in the turn's provenance and in the match record. The allowed commands and the sandbox are unchanged.
- Gemini denied-command fixes from review:
  - Every place that keeps or shows what Gemini tried is now redacted: the denied actions, the denied tool step errors and the "Gemini action denied" error. Before, only the new denied command list was.
  - The redactor now catches `NAME=value` in front of a command inside quotes, as in an error that quotes `"API_KEY=... node -e ..."`.
  - A turn cut short by denials no longer counts a VERDICT line in Gemini's partial reply, so it cannot end the match by agreement.
  - If a resume fails for another reason (a timeout, an agy error), the turn ends with the warning and the match goes on. Paid extra usage and managed policy stops still stop the match.
  - The warning now says "Any changes it made are kept", and the turn is counted as completed only by the normal path.
  - A denied action agy reports without its command takes the denied step for the same tool first.
  - At most 5 denied commands are named in one line, then "and N more". The record keeps all of them.
  - One Gemini code turn can now take up to three turn timeouts (the first try and two resumes).
- ASCII pong status lines now replace unsupported characters in player labels and step text with `?`. Streaming reasoning updates return the court to thinking mode.
- Redesigned the terminal status line with seven pong animations (`lib/pong-anim.js`, wired through `lib/ui.js`): Serve (writing), Return (reviewing, keeping the author's ball color), Drill (tool use with directional floor pellets), Timeout (rate-limit bar and countdown), Develop (four-pass image scan), Doubles (plan mode with 3 to 6 player paddles), and Point/Game flourishes. Uses a braille sub-character grid, easing curves, paddle anticipation and follow-through, dark/light 256-color and truecolor palettes, `blocks` and `ascii` glyph tiers, `NO_COLOR` thin idle paddles, reduced motion (`--no-anim`, `SPAR_ANIM=off`, `TERM=dumb`, `CI`), width tiers down to 10 columns, cursor hide/restore on stop and SIGINT, and mode switching with `stop.mode(kind)`. Removed the old `shimmer()` and per-agent `GLYPH` spinners. Added `spar demo animations` to preview all seven animations on stderr.
- Gemini (`agy`) can now write code in macOS code matches after running `spar runs probe gemini-code` for the exact installed `agy` version. spar wraps `agy` in a deny-by-default macOS `sandbox-exec` profile: writes only to the repo (never any `.git`, nested ones included), `agy`'s state folder and a per-turn temp folder; no `open`, `osascript`, `launchctl` or `security`; no LaunchServices or AppleEvents; no ssh-agent or other local sockets; sign-in, cloud, browser and credential folders unreadable, including both players' config folders. The prompt goes on stdin. Outbound TCP 443 to any host (including your network and localhost) and DNS stay open, most of your home folder stays readable, and this is not parity with Claude's sandbox; spar says so at the start of every Gemini code match. The probe now runs a spar-written script under `agy` and directly under the production profile and needs EPERM or EACCES for every check; a reply that doesn't run it is NOT TESTED. Profile or macOS major changes invalidate earlier passes. Windows and Linux still refuse Gemini code matches.
- Gemini code turns write agy's launcher copy through a per-turn scratch symlink. spar restores the real launcher before cleanup and repairs unreadable launchers in doctor and before agy launches it makes. The notice explains the risk of running agy concurrently and discloses token access over TCP 443.
- spar restores Gemini's launcher on interrupt and repairs it on startup after a force-kill. Unsandboxed spar launches can share agy's launcher. Gemini code turns need exclusive access, and both wait about a second if they conflict. Launcher repair preserves folders and tells you which folder to move. Run `spar runs probe gemini-code` again for revision 6, which requires successful sandboxed turns and launcher restoration.
- `spar mcp` picks up spar updates without an app restart. A small front process forwards stdio to a worker. When the installed code changes, the front starts a new worker, replays `initialize` and sends `notifications/tools/list_changed`. The old worker finishes its requests first, and a worker with a run in progress is kept until the run ends. A new worker that fails to start leaves the old one in place. `SPAR_MCP_NO_RELOAD=1` turns this off.
- `spar mcp` reload fixes from review:
  - A result or request holding U+2028 or U+2029 no longer splits in two and leaves the chat waiting. Lines now end at a newline only, in the front and the server.
  - A worker with a connector run in progress is not replaced until the run ends.
  - If the front goes away, the worker cancels its runs before it exits.
  - Shutdown has a deadline. A worker that does not stop is told to stop, then killed, and a retired worker lives a minute at most.
  - The crash restart allowance comes back after 10 minutes. After the front gives up, a changed install gets one more try.
  - Only `.js` and `.json` files count as an update, and a change must read the same on two checks.
  - Smaller fixes:
    - Flow control in both directions.
    - A 10 second start timeout.
    - Number checks on `SPAR_MCP_CHECK_MS` and `SPAR_MCP_START_MS`.
    - The worker flag is not passed on to players.
    - A failed new worker's last stderr lines are shown.
- spar works in any chat out of the box. A local connection (`spar mcp --as <account>`) runs everywhere by default: every project, projects created later and chats with no project, with no grant step. It is one account setting, changed with `spar runs everywhere <account> on|off`. With it off, per-project grants apply again. Remote connections keep per-project grants and stay opt-in.
- Upgrade note: every local account you already have gains run access in every project when you upgrade, including projects whose history it cannot read. To keep an account on per-project grants, run `spar runs everywhere <account> off`. Run `spar runs everywhere <account>` to see the current setting. Removing an account and adding it again turns the setting back on.
- Only `spar mcp` on this computer counts as a local connection. Any other caller gets the remote rules unless it says it is local, so a missing flag can no longer give runs everywhere.
- Only accounts with a known local provider (`local`, `claude`, `claude-code`, `chatgpt`, `codex`, `gemini`, `anthropic`, `openai`, `google`, `openrouter`, `grok`, `xai`, `cursor`) count as local. Upgrade note: an account added with any other provider name now gets the remote rules: no runs everywhere, no Chats history and no `spar_request_run_access`. Add a new account with `spar account add local "<label>"` if you need the local rules.
- A remote account used over `spar mcp` no longer has its images filed under Chats, which it cannot read.
- `spar_list_players`, `spar_plan_run`, `spar_consult` and `generate_image` work without a project. Such runs and local images are filed under a built-in project named Chats, readable by local accounts. Chats is created on first use, and for images only when the image record is saved. A remote account's global history grant does not include Chats.
- Run tools say why a project is refused: unknown, runs everywhere off, no grant (remote), runs paused or approval waiting, with the command to run. `spar_list_projects` adds a `runs_hint` where runs are off. Only a local account over `spar mcp` is told whether a project it cannot read exists.
- New local tool `spar_request_run_access`, listed only when a local account has runs everywhere off: a chat asks the owner, who answers Allow or Don't Allow in a prompt on this computer (macOS and Windows, 60 seconds, one at a time, 3 per account per hour). Allow turns runs everywhere on, the same as `spar runs everywhere <account> on`. It is never offered to remote accounts, and over the remote connector it refuses with the `spar runs grant` command. If the chat app closes while the prompt is open, the prompt closes and nothing is granted. Each Allow is listed by `spar runs audit`. The Windows prompt has not been tried on a real PC yet.
- History and memory search put chat-app conversations first for name searches, merge joined and split spellings, and recover typos such as Lak to Lake. Set `SPAR_SEARCH_DEBUG=1` to log search durations to stderr.
- Search round 5: chats with a name's words scattered no longer outrank results with the literal phrase. "Did I", "Should I", and words like "filename" no longer count as names. MCP search counts its total without repeating the search, and gives the right total for limits above 100. Prefix completions are no longer crowded out by words the account cannot see. macOS memory mapping skips a symlinked hub folder.
- Owners can link and verify search aliases with `spar alias`. Local MCP clients can submit pending links. Existing read grants apply to all matches.

- Image makers use a private Codex home and check the installed CLI’s safety flags. Only terminal requests run a review. Remote previews require macOS and polling has its own rate limit.

- Image generation uses one isolated Codex turn in the terminal, local MCP and remote MCP. spar checks tool events and validates the image in the Codex thread folder before saving it.
- Remote image generation is off by default. Owners can enable it per connection with `spar remote allow-images <client-id>`. Each enabled connection can start 20 images per UTC day and poll for a preview. Remote image results and spar match history omit maker and reviewer replies.

- `spar plan "<task>"` splits a task into pieces and picks a player for each from their strengths and usage. Code pieces only go to Claude Code or Codex. It prints the plan and runs nothing else. Options: `--planner`, `--players`, `--code`, `--json`, `--prefer type=player`, `--use-api-keys`.
- `spar plan` safety and schema (round 3):
  - Paid API players are used only when listed in `--players` or when no subscription player can take a piece.
  - A review of code never goes to an API player. Under `--code`, writing stays on Claude Code or Codex.
  - Images have a hard allowlist (Codex).
  - Each piece has an id, a brief, depends by id, a mode (`code-worktree` or `chat`), billing, a cost estimate, scores and runners-up. The plan has `version: 1`.
  - A `SPAR.md` `spar-players` block and `--prefer` steer one plan. Choices that break the safety filter are refused with a reason.
  - `--json` prints only JSON on stdout. Exit 3 means a piece is unassigned or the plan fell back to one piece.
  - The planner turn is tagged as a plan in history and left out of recall.
- spar shows active matches and warns about shared player usage limits. Code matches in the same folder are refused while another is active. Matches with `--no-history` warn about overlap without creating `~/.spar`. (#42)
- Active-match tracking lets existing Ctrl-C cleanup finish and still reads the home registry when the temp path is invalid. On Windows, elevated Administrators can use an Administrators-owned temp registry if its ACL is private. Connector consults combine notices without repeating them. (#42)
- Hub sync publishes large snapshots across batches, preserves local originals and keeps match file copies local. Recovery can use an intact snapshot when another journal is damaged.
- spar reports Claude and Codex usage in players list, doctor and connector player discovery. Matches flag windows at 90% or more.
- Gemini usage comes from `agy usage` (read at most every 5 minutes), and `spar history capture gemini` plus autocapture save Gemini CLI chats through `agy acp` without starting a turn.
- spar stops for Claude paid extra usage unless you enable it for that player with `spar players overage <claude player> on`. Usage observations stay in memory in no-history matches.
- Claude paid usage blocks stay active across rate-limit windows. Matches and connector runs preserve the turn failure when a usage warning also applies. Doctor reports usage file errors inline.

- Added the chat-only Claude API promo player with a local budget, expiry, spend log and match cost report.
- Claude API handles nullable streaming usage, keeps its request deadline during caller cancellation, and gives a repair command for unsafe budget directory permissions.
- Claude API reserves against UTF-8 prompt bytes, refuses calls with less than two minutes left, and switches off the budget with a warning if actual spend exceeds the reservation.
- Connector project discovery includes run-only projects and reports history read and run permissions.
- Connector tools match granted project names case-insensitively and ask for an ID when several names match. Exact IDs take priority.
- Remote connector tools continue when an audit project lookup fails and report errors from the tool itself.

- Gemini connector replies warn when a refreshed sign-in could not be kept. The phone shows the same warning.
- Failed Gemini turns with authentication diagnostics show the one-time sign-in command.
- Clean Gemini lockdown checks missing required tool denials retry once and keep separate evidence summaries.
- Gemini reply text no longer triggers sign-in recovery. Lockdown errors retain priority and sign-in errors preserve timeout status.
- Doctor and connector refusals explain missing and stale Gemini passes on supported platforms.
- Connector run status and results include web notices and deduplicated sign-in warnings.

- Gemini can review connector runs with web search enabled after a passing probe for the exact Antigravity CLI version. Plans disclose that model-written queries go to Google and may include prompt text. Gemini uses a strict recipe and a temporary HOME linked to spar's file token. Windows remains unavailable. (#37)
- Connector turns and probes preserve a detected tool lockdown breach even if the player times out, is cancelled or exits with an error. (#57)

- Gemini connector sign-in checks leave the filesystem untouched. Consult and result responses disclose web search. Confirmed restricted activity in either locked probe turn clears the pass.
- The Gemini lockdown probe lets its control turns use their allowed tools so the probe can verify the locked turns.

- Windows: spar no longer starts the player CLIs through `cmd.exe`. A `.exe` (such as Codex from the ChatGPT app) is started directly. An npm `.cmd` shim (such as `claude` or `codex` installed with npm) is read: if it runs a Node script, spar starts that script with Node; if it runs a native `.exe` inside its package folder (as Claude Code 2.1.300's npm shim does for `claude.exe`), spar starts that `.exe` directly. spar reads the older, intermediate and current Node-script npm shim layouts and the native `.exe`-target layout. It reads only lines containing `%*` and `_prog` settings, and ignores other lines. If a wrapper sets variables, runs other commands on separate lines, or has a launch line in dead code, spar runs only the target named on the launch line. A launch line spar doesn't recognise is refused with a message, and spar does not fall back to a shell. Node-script shims are started with the Node that is running spar (`process.execPath`), not a `node.exe` beside the shim or the first `node` on PATH. If spar was started under a different Node (npx, Volta, fnm, a project-local Node), the CLI runs on that Node too. **Newly refused on Windows:** hand-written `.cmd` or `.bat` launchers, shims that pass Node options (npm copies them from a shebang such as `#!/usr/bin/env node --no-warnings`) or extra arguments, and `.exe` shims pointing outside their package folder. For a CLI that ships its own `.exe`, put that folder first on PATH. On one PC the real `agy` is a WinGet `.exe` link, which spar starts directly (`spar doctor` does not fail overall for an optional CLI that is refused). Arguments such as the chat brief now reach the CLI exactly as written, including `%`, `&`, `|`, `^`, quotes and spaces. The task itself still goes to every player on standard input. Windows CI checks both local test packages and npm-installed `@anthropic-ai/claude-code` and `@openai/codex` shims, but CI has not run yet and nothing has run on a Windows PC.
- Windows: `spar doctor` shows which Node runs npm shims and warns when a Node-script shim has a different `node.exe` beside it.
- Windows: where spar removes variables that load extra code (such as `NODE_OPTIONS`, in code matches and connector runs), it now ignores their letter case, as it already did for provider keys such as `ANTHROPIC_API_KEY`.

- The Gemini lockdown probe verifies its private sign-in folders and reports NOT TESTED when a positive control fails or a turn is interrupted. Confirmed breaches still report FAIL if a turn is interrupted. The probe also reports replaced token-link parents and checks that the spar data directory is owned by the current user and writable only by its owner. Busy errors show the lock path.

- Private connector approval accepts repeatable `--runs <project>` and, with all-projects setup, `--global`. The app can discover its run tools on the first tool list after OAuth. Grants from a denied, replaced or expired approval do not carry over when the client tries again.
- Connector run records show the prompts sent to players, and Claude and ChatGPT chat personas reflect when web access is off. (#48)
- Connector run records include each player’s CLI version when it can be read. (#47)
- Codex in chat matches no longer gets the owner's ChatGPT apps, plugins, browsers or computer use. With web off, web search and code mode are off too. Before, `--no-web` did not hold for Codex: it reached a web tool through the ChatGPT apps connector. With web off Codex may still try a code-mode call, which is refused.
- Claude connector turns stop without retrying if the player produces more than 64 KiB of text or repeats tool-call markup three times. The phone shows “player produced no answer”.
- Lockdown probes report guarded Claude stops separately and mark the Codex probe invalid if its network control misses either the loopback hit or the MCP token.

- Claude chat launches pin `dontAsk` so managed defaults cannot select a different permission mode.

- Windows history autocapture registers a per-user task that captures Claude Code and Codex sessions every five minutes and attempts an immediate capture when the schedule is started. Windows status reports missing Node and spar paths. The schedule has not yet been run on a real Windows PC.

- On macOS and Linux, stopping a quick tunnel also stops cloudflared when it was started through a launcher or shim.
- CLI connector players require a local lockdown probe pass. Run `spar runs probe claude`, `spar runs probe codex` or `spar runs probe gemini`. Claude CLI upgrades prompt a warning in `spar doctor`. Codex and Gemini upgrades require a fresh pass.
- Private remote clients can list players, start runs and poll results with the selected project's `continuity:run` grant.
- Plain Claude chat matches start with a restricted set of read tools and optional WebSearch. They skip user settings and MCP configuration.
- Opt in to encrypted hub history sync with `spar hub sync init`. Pair devices in a terminal by comparing fingerprints. Use `spar hub sync now` to exchange encrypted history through Dropbox. Snapshots recover missing batches, and an optional paper recovery code can restore access. Each hub database stays local.

- On macOS and Linux, private remote mode now stops the whole tunnel, including a Tailscale or cloudflared client started through a launcher script or shim. This applies when setup finishes, when you stop the bridge, when the terminal closes, on Ctrl-\ and when spar exits unexpectedly. Before, a Funnel could stay up after setup.
- A remote lock left by a process that died no longer blocks `spar remote` commands, and a stale bridge record whose PID now belongs to another account no longer breaks them. The remote connector sees the file name of an imported source, not the folder it sits in.
- Matches run with `--no-history` stop the agent CLIs on Ctrl-C, SIGTERM and a closed terminal, and every match stops them on Ctrl-\. A prompt that reaches the end of input counts as "done" instead of ending spar silently. An OpenRouter reply cut off by a provider error is reported as an error.
- spar clears a remote lock only when its record names a process on this computer that has ended. A lock it cannot be sure about stays, and the message names the folder and says to delete it by hand if no `spar remote` command is running. This includes a lock left by an earlier version. A lock taken on another computer or in a container is never cleared from here.
- Stopping private mode gives a tunnel client started through a launcher the full 1.5 seconds to shut down before it is killed, and sends no signal once the tunnel is gone. If the terminal closes, the bridge shuts down cleanly, also when it was started with `nohup`. Use `tmux`, `setsid`, launchd or systemd to keep it running.
- OpenRouter replies cut off by an error are also caught when the error has no error object, is plain text or arrives on a last line with no line break. The remote connector names a source recorded with a separator at its end.
- Windows: a `taskkill` that cannot start no longer ends spar, and spar waits for `taskkill` when it exits. Not yet run on Windows.
- **Breaking change for connected MCP clients.** `spar_list_projects`, and `spar_get_checkpoint` with `history: true`, now return `{ items, total, has_more }`. They used to return a bare array. Update any saved prompt, script or client that read the array directly. The other list and search tools use the same shape.
- Connector Claude turns offer only WebSearch when web is enabled. An unlisted tool or MCP server in the start-up report, or an unlisted tool call, stops the player and discards the reply with `tool_lockdown`.
- The connector counts ignored output by kind. If no valid start-up report arrives, spar discards the attempt and retries once before returning `lockdown_unverified`. Replies come from checked events.
- Stopping a player now reaches everything in its process group on macOS and Linux, including something the player started that outlived it. A breach stays recorded as `tool_lockdown` when a cancel, a pause or a failed ledger write arrives at the same moment. A stored plan cannot switch web on for a capped OpenRouter player.
- A quick tunnel gives the same generic refusal for internal failures, including database errors, so local paths and database details stay on your computer. Refusals written for the app, such as paused runs, the daily limit or an unavailable player, are still shown. `spar_save_conversation` refuses a save with no messages. Its 50 MB limit per connection counts chat text, chat titles and 512 bytes for each saved chat and message.
- `spar remote reset` no longer removes a private setup that was created while it waited for your answer. `spar history autocapture on` keeps the launch agent file when the agent turns out to be loaded, and still reports why a load failed if the file cannot be removed. A tunnel that cannot start says so instead of reporting that it exited.
- On macOS and Linux, private remote mode now stops the whole tunnel, including a Tailscale or cloudflared client started through a launcher script or shim. This applies when setup finishes, when you stop the bridge, when the terminal closes, on Ctrl-\ and when spar exits unexpectedly. Before, a Funnel could stay up after setup.
- A stale bridge record whose PID now belongs to another account no longer breaks remote commands. The remote connector receives only the file name of an imported source.
- Matches run with `--no-history` stop the agent CLIs on Ctrl-C, SIGTERM and a closed terminal, and every match stops them on Ctrl-\. A prompt that reaches the end of input counts as "done" instead of ending spar silently. An OpenRouter reply cut off by a provider error is reported as an error.
- The review behind these fixes is in `docs/reviews/api-audit.md`.
- `spar_save_conversation` is listed, and its instruction sent, only after the owner grants `continuity:history:write`. The grant takes effect without restarting the MCP server.
- Private remote connections no longer receive the text of attached and code-match files. That text stays searchable for the owner locally. Message IDs for those files no longer contain a local path. A repo that lives under a folder named like `build`, or under a dot-folder, now records its files, and a saved match no longer keeps file copies in memory.
- `spar history autocapture on` removes its launch agent file if macOS refuses to load it. `spar remote start --runs` fails at once when cloudflared cannot be started. A run whose last ledger write fails frees the run slot and reads as interrupted. `spar_list_players` starts no sign-in checks while runs are paused. `spar remote reset` also removes approved runs-only connections. Match pages stay correct when a turn is saved during the read.

- Start asynchronous chat debates and consultations from MCP over local stdio or a runs-only Cloudflare quick tunnel. Owner grants control access to each project, with optional per-plan approval, a pause command, the local run ledger and untrusted result labels.
- Save app chats with a separate write grant, schedule local capture with macOS launchd, index eligible local match files and show hub size. Lists and searches report totals and whether another page exists.
- Stop and verify foreground Tailscale Funnel cleanup after setup and during remote shutdown.

- Give both players recall with `--recall` or `--recall-project <name>`. Each side's first prompt gets a short brief from one hub project: the latest checkpoint, verified memory and a few history excerpts that match the task. In chat matches, Claude Code can also search that project through spar's own read-only MCP server, started for that launch only. spar passes launch flags to restrict settings, MCP servers and tools. Codex, Gemini and OpenRouter get the brief only. With recall on, no player is told where the hub is. Recalled text is labelled as untrusted quoted data, and it is redacted whole before any excerpt is cut. Search answers, queries and the number of lookups are bounded. Every player needs a hub grant for the project, recall never reads another project, and the match record keeps the brief and each lookup. Code matches get the brief only, because the search server would run outside the agents' sandboxes. Off by default. Checked with stand-in CLIs, not yet with the real ones.

- Recall search removes credential values known to the match even when Claude Code launches the server with a filtered environment. Recall launches also deny more file and agent tools, and use WebSearch as their only built-in web tool. On Windows, each Claude Code recall launch gets a fresh private server config. URL credential redaction now scans dotted scheme candidates in one pass.

- Passwords and keys are now removed from imported and captured hub history, not only from spar matches. History import and Claude Code and Codex capture replace recognized credentials with `[redacted]` in message text, archived events, text attachments, memory, checkpoints and titles before anything is stored or indexed. Run `spar hub redact --dry-run` to count what an existing hub holds, by kind of pattern and without printing any value. Run `spar hub redact` to save a private backup, replace the values, rebuild the search indexes and compact the files. The backup keeps the original text until you delete it. Redaction is best effort. See `docs/HUB.md`.

- `spar hub redact` prints the backup path with a plain warning that the backup still holds every original password and key. The replaced text and the rebuilt search indexes commit together. A failure before the commit changes nothing and removes the backup. If compaction fails after the commit, the command still prints the report, the backup path and the next step. A match whose own ID looks like a key is redacted with the ID kept. Redaction also covers generated passwords with `#`, `*`, `?` or `&`, `AWS_SECRET_KEY`, URLs with an empty user name, quoted `curl -u`, JSON keys, lists under a credential name and cut-off keys with header lines. It leaves alone header names in code, URLs followed by an email address, prose about PEM marker lines, uppercase `SK-` codes, checkpoint file paths, and ordinary words or paths held by secret-named variables.

- Redaction no longer crashes or stalls on very long lines made of dotted names, key label words, escaped quotes, `name=` runs or repeated `curl`. A header value such as `Cookie: theme, sid=...` is redacted again, also in a JSON list that sits inside another credential-named list. A header in escaped quotes, such as `\"Authorization: Basic ...\"`, is replaced on its own and the rest of the line stays. TypeScript generic types and Python `Annotated` parameters named like headers are kept.

- Hub redaction now recognizes short and word-only values under explicit password names, SMTP passwords, common API credential headers, and the short password options for MySQL clients and sshpass. MySQL redaction covers quoted commands, quoted short password options and case-insensitive client basenames. Redaction preserves recognizable password code references, descriptive credential identifiers and environment metadata. Capture saves a complete-line cursor that older readers can use.
- Import and hub cleanup scan UTF-16 attachments with a byte-order mark and preserve their encoding. Redaction recognizes the PowerShell environment table format. Cleanup reports how many attachments it could not scan and warns about existing backup files that may still contain credentials.
- Match records, imported history and captured sessions also redact spar's own connector tokens. A spar file copy in an import whose text holds a credential is not stored, because its bytes must match their checksum. Its redacted metadata is kept. Recall keeps its own redaction of the text it returns.

- Use `spar remote setup --tailscale` to run the private connector through Tailscale Funnel on your device's stable hostname. Add `--all-projects` to either private setup command to allow per-client grants for any project and a separate grant for global history.

- Play Gemini on either side of a chat match through the Antigravity CLI and your Google AI sign-in. Check setup with `spar doctor` or `spar players list`. spar streams prompts, records available Gemini metadata and retries a denied action once in the same conversation. Code matches refuse Gemini until its isolation can be verified.

- Record chat and code matches in the local continuity hub by default, including prompts, replies, player provenance, available usage and code commits. Use `--no-history` to skip one match. `--save` prints the hub record location and no longer writes a Markdown transcript to `./spar-matches`. When SQLite is unavailable, spar queues snapshots locally and imports them on the next hub open.
- List and inspect matches from `spar history`, find match turns through hub search and MCP, update code branch outcomes, and confirm match deletion. Completed attempts survive abrupt interruption. Project grants control access, including for unfiled matches.

- Match history uses best-effort redaction for common credentials in prompts, attachments and replies before writing SQLite, the search index or the pending queue. Redaction covers Authorization and cookie headers and credential-like values in JSON, YAML and JavaScript fields. On Windows, spar verifies ACLs on history folders and existing database, sidecar and pending files, and warns once per match if verification fails.
- Match history counts successful turns before saving replies and keeps recording failures from interrupting matches. Code matches refuse hub destinations inside the checkout or a temp folder.

- Set up separate Claude Code and Codex accounts with `spar players add`. Select a named profile on either side and use `spar players list` to see sign-in status and observed Codex usage.
- Named profiles refuse `--use-api-keys` and require owner-controlled directories on POSIX. Login hints clear Claude's inherited OAuth token for the login and restore the caller's environment on PowerShell. PowerShell hints also handle apostrophes and curly single quotes in paths.
- Windows strips inherited agent credentials regardless of case. Claude profile login commands also clear inherited Anthropic API keys and auth tokens during login. Codex usage reporting skips non-object session records.
- Windows allows the current user, SYSTEM and Administrators in profile ACLs, including inherited entries on existing folders. New folders disable inheritance and grant access to those three principals. Windows profile sign-in hints specify PowerShell.
- Named players drop inherited provider credentials in all matches. Code matches pin profile paths and restrict Claude file-tool access to credential paths. New Codex profiles request keyring storage and warn about same-user access to file-backed credentials.

- Named Claude profiles ignore inherited provider routing during sign-in and play. Claude chat and code turns deny file-tool access to the profile directory and default credential files.
- Named Codex profiles refuse symlinked or non-regular auth files, clear inherited Codex credential and endpoint overrides during sign-in and play (leaving default `codex` players unchanged), and close session file descriptors if usage inspection fails before streaming. Player lists ignore stray registry folders. Windows checks drive-letter paths and requires a private ACL on the profile registry's parent.

- Code matches no longer pass `CLAUDE_CODE_OAUTH_TOKEN` to either CLI, including the default `claude` player, so commands run during a turn cannot read it. Sign Claude Code in with `claude auth login` before a code match; chat matches are unchanged.
- Named Codex profiles also clear inherited token-revocation and workload-identity settings.

- Capture local Codex CLI sessions in the continuity hub with project mappings and incremental imports.

- Share project folders through the continuity hub. The owner registers and scans folders locally, and granted MCP clients can list, search and read indexed files.

- Code matches no longer refuse to start when Claude Code's settings cache is just an empty `{}` file, which newer Claude Code writes for ordinary accounts. Any real managed policy still stops the match.

- Approve or deny remote authorization requests in the local CLI. Use named project permissions and view immutable checkpoint versions. Local hub commands refuse synthetic storage, and remote stop waits for in-flight operations.

- Add an opt-in remote MCP connector for a separate fictional hub, with OAuth and per-client project permissions.

- Guide owners through private remote setup with a named Cloudflare Tunnel. Private activation shares one selected hub project with approved, individually granted clients.
- Add remote watch, doctor and confirmed reset. Watch shows tool activity and approval requests without archived text, codes or tokens.

- Stream canonical hub imports and report lines over 256 MiB by number.
- Back up the hub before schema upgrades and keep database sidecars, backups and exports private.
- Enable secure deletion and add `spar hub compact` to checkpoint the WAL and vacuum the database.
- Enable WAL for the local hub and add a command to rebuild both search indexes.
- Preserve conversation branches, show all messages or the active path in MCP and resume, and upgrade existing hub databases in place.
- Add local commands for revoking grants, deleting history, reviewing memory and exporting or restoring the hub.
- Report SQLite runtime support in hub status and block common transcript and database files from commits.

- Add a local MCP server for grant-scoped project context, history, memory and checkpoints.
- Add read-only, incremental capture of local Claude Code sessions with project mappings and file excludes.

- Add a local SQLite hub for project and conversation history, memory, checkpoints and resume. Hub commands require Node 22.5 or later.

## 0.1.3 (2026-12-02)

- The stand-in CLIs used by the tests now stream the recorded real Claude Code and Codex events, a test catches drift from those recordings, and `SPAR_REAL_CLI=1 npm test` adds one match against the real CLIs.
- Chat and code review turns put the other agent's output in a marked data block.
- Add the spar Contributor Agreement and a PR check for author acceptance.
- Add a private-material check: pull requests are checked against a synthetic canary in CI, and the maintainer's own computer checks every commit against a private list of fingerprints. Only counts are reported.
- Code matches refuse `--use-api-keys` and remove known provider credentials from the agents' environment.
- Code matches are sandboxed: Claude's commands run in Claude Code's sandbox with no network and no unsandboxed fallback, its file tools can't write inside `.git`, and Codex runs with no network, no approvals and none of your or the repo's Codex config. Claude loads no user, project or local settings in code matches.
- Code matches only run on macOS for now; Linux and other platforms are refused until their release check has run.
- Web search is off by default in code matches; `--web` turns it on.
- spar's git runs no repo hooks, uses one pinned git binary bound to the checked repo, never looks inside submodules, and refuses `.git/commondir` and repo config it doesn't allow, before the match and before every add and commit. Failed git commands at the start stop the match before any branch is created. A failed `git add` or commit stops the match instead of being counted as recorded.
- `npm run`, `pnpm run`, `ls` and `cat` are no longer on Claude's command allowlist.
- The `claude` and `codex` CLIs are found once at the start and refused if they're inside the repo, and in code mode the agents get a PATH worked out once per match: no relative or `..` folders, nothing inside the repo or the temp folders, system folders always included.
- spar never commits submodule pointers, including a nested repo a turn creates and pointers hidden by `.gitmodules` settings.
- Two matches started in the same second get separate branches.
- `--save` won't write through a `spar-matches` symlink, and a CLI or git in a temp folder is refused in code matches.
- In code matches spar's own git uses the same pinned PATH as the agents, and `NODE_OPTIONS`, `NODE_PATH` and dynamic-loader variables are dropped.
- spar's own git no longer reads your global git config (only your global ignore file and `core.autocrlf` carry over). Git LFS works through a pinned `git-lfs` (clean side only, no downloads); any other git filter refuses the match, checked with `git check-attr`.
- Before the first turn spar says plainly that the agents edit this folder and undo covers what Git recorded. The report flags attribute lines a turn added that pick a filter, diff or merge driver, since your own git uses them when you merge.
- spar stops if the repo leaves its branch or `.git/hooks` changes during a match; printed keep and undo commands run with hooks off and quote branch names.
- A turn that fails after editing has its edits committed, and the keep and undo hints are always printed once a branch exists.
- Background jobs from a turn are stopped with it; spar's scratch files use a private folder per run; config folders in the repo or temp are refused; more start-up variables are dropped; Node-script CLIs start with node's real binary.
- `--code doctor` and `--code` outside a repo stop before anything is started; sign-in checks run from `/`.
- A turn that creates a nested repo, even without a commit, no longer stops the match. With `--allow-dirty`, a file whose staged and working versions differ is refused instead of overwritten. A match started from a detached HEAD prints hints that go back to the starting commit.
- Code matches stop when your organisation manages Claude Code on the computer, unless you pass `--allow-managed-claude`. The check includes `CLAUDE_CONFIG_DIR` and runs again before every Claude turn.
- Code matches need git 2.26 or later. With `--allow-dirty`, the undo hint puts your starting changes back, unstaged, before deleting the branch.

## 0.1.2 (2026-11-14)

- The match report says "Turn limit reached" when `--turns` (or the `--auto` default of 6) ends the match, and "Stopped early" when a side fails, instead of "You called it".
- A code match that can't start (no git repo, uncommitted changes) shows only the reason, with no banner, and multi-line messages stay indented.
- `--turns` must be a whole number of 1 or more; `--turns abc` used to quietly mean 1.
- "Unknown option" points to `npx spar-ai --help` when that's how you ran it.
- Landing page: minimal redesign for any AI, self-hosted font; privacy policy now covers OpenRouter.
- An expired Claude or Codex sign-in names the exact command to fix it (`claude auth login` or `codex login`).

## 0.1.1 (2026-11-03)

- `doctor` now checks that Claude Code and Codex are signed in, not just installed, and a match won't start if a side is signed out.
- If Codex can't reach OpenAI, you see "reconnecting" / "waiting for the network" instead of a frozen "thinking…", and after two minutes spar stops with a clear message.
- Claude vs Claude (or ChatGPT vs ChatGPT) matches name the sides apart.
- Hints show `npx spar-ai` when that's how you ran it.
- README: FAQ, launch video.

## 0.1.0 (2026-11-02)
- First release: Claude and ChatGPT rally on any question until one concedes.
- Live activity, like the apps: what each side is doing right now, a live word count while it writes, and an animated mark for each side.
- Each side keeps its own conversation (Claude Code and Codex sessions are resumed), and gets its chat-app brief outside code matches.
- When a side asks you a question, your answer goes back to that side.
- Any model on OpenRouter can play either side with your own key (`--right openrouter:google/gemini-2.5-pro`), with a cost estimate before and the actual cost after.
- `--code` matches in your git repo, one commit per turn.
- Pick models and effort per side; pipe in material; save match reports.
