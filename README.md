<h1 align="center">spar</h1>
<p align="center"><b>two AIs. one ball. no mercy.</b></p>
<p align="center">Make Claude and ChatGPT argue until the answer is actually right,<br>using the plans you already pay for.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/spar-ai"><img alt="npm" src="https://img.shields.io/npm/v/spar-ai?color=5fd3a3&label=npm"></a>
  <a href="LICENSE"><img alt="Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-7cb6f0"></a>
  <a href="https://github.com/spar-ai-app/spar/actions"><img alt="CI" src="https://github.com/spar-ai-app/spar/actions/workflows/ci.yml/badge.svg"></a>
</p>

<p align="center"><img src="assets/spar-pong.gif" alt="Two pixel robots, Claude and ChatGPT, play pong while arguing about leasing a car; ChatGPT wins 2-0 and the final answer is: buy it" width="420"></p>

```bash
npx spar-ai "should I lease or buy my next car?"
```

New here? Run `npx spar-ai doctor` first: it checks that Claude Code and Codex are installed and signed in.

## Generate an image

```bash
spar image "A red canoe on a quiet mountain lake" --out canoe.png
```

In any chat connected to spar, ask **“Generate an image using spar”** and describe what you want. For a remote connection, the owner first runs `spar remote clients` to find the client ID, then `spar remote allow-images <client-id>` on the computer running spar. Each enabled account can start 20 images per UTC day. The chat can poll for the preview while spar saves the full image under `~/.spar/images`. Use `spar remote deny-images <client-id>` to turn access off again. Large previews need the macOS system resizer if they exceed the connector's inline limit.

spar chooses a signed-in player by image capability and usage. It tries the next maker after a usage limit and prefers a different signed-in player for the review. The optional `--player codex@work` flag selects a specific maker. With no `--out`, the terminal saves a unique file in the Git project or in `~/.spar/images`. spar adjusts an extension that differs from the detected format and saves a recovery copy if it cannot publish to the requested path. Files are saved with private permissions. `--force` replaces an existing file with a new private file. Match history records the source, players and saved artifact.

## Why

You ask Claude. You paste its answer into ChatGPT: "what's wrong with this?" You paste that back into Claude. Again. And again.

spar does the copy-paste for you. One serves, the other returns, back and forth, until one of them looks at the other's answer and can't find anything to fix. You can step in on any turn.

Works for anything you'd ask an AI: questions, decisions, plans, emails, essays, research, code.

## Install

You need [Node.js](https://nodejs.org) 18+ and at least one of these, signed in with your own plan:

- [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) (Claude Pro, Max, Team): `npm i -g @anthropic-ai/claude-code`
- [Codex](https://github.com/openai/codex) (ChatGPT Plus, Pro, Team): `npm i -g @openai/codex`
- [Antigravity CLI](https://antigravity.google/docs/cli/tutorial/) (Google AI subscription, optional player for chat, and code matches on macOS after `spar runs probe gemini-code`): install a version with streamed input, then run `agy` to sign in
- Or no subscription at all: an [OpenRouter key](https://openrouter.ai/settings/keys) for any model, pay as you go

```
npm i -g spar-ai
spar doctor
```

No account with us. With your plans, your prompts go to the selected providers through their official tools. With an OpenRouter key, they go to OpenRouter and you pay them directly.

### Windows

On Windows, spar runs Node-script npm shims with its own Node (`process.execPath`) even when a `node.exe` sits beside the shim.

## Play

```bash
spar "what should I name my dog?"                  # you steer between turns
spar --auto "explain mortgages like I'm 12"        # no pauses, play to the end
cat draft.md | spar "make this cover letter land"  # pipe in material
spar -f contract.pdf.txt "anything risky in here?" # or hand them files
spar --swap "..."                                  # ChatGPT serves first
spar --left-model opus --right-effort high "..."   # pick models and effort
spar "..." > answer.md                             # only the final answer goes to stdout
spar --save "..."                                  # print the local match history location
spar --no-history "..."                            # skip local recording for this match
spar --recall "..."                                # let both players read this folder's hub project
spar plan "add a parser, docs and an icon"         # split a task and pick a player per piece (plan only)
spar plan --prefer review=codex "..."              # steer one plan: reviews go to Codex
```

By default the players decide who does what. To steer a project, add a `SPAR.md` to its folder. Its `spar-players` block applies only to plans made there and changes no setting, and any other text goes to the planner as notes:

````markdown
Keep pieces small. Use British spelling.

```spar-players
review: codex
image: codex
research: gemini
avoid: openrouter:*
```
````

Code pieces only ever go to Claude Code or Codex, and images only to Codex. A line that asks for something else is refused, and the plan says why. Paid API players are used only if you list them in `--players` or nobody else can do a piece. `spar plan` exits 3 when a piece has no player or the split fell back to one piece.

<p align="center"><img src="assets/demo.svg" alt="Claude serves an answer, ChatGPT finds two problems, Claude can't find a hole: match report" width="860"></p>

They behave the way their own apps do:

- **Each side keeps its own conversation.** Claude continues one Claude conversation and ChatGPT one ChatGPT conversation, so each remembers what it said and only gets what's new.
- **You see what each one is doing as it happens:** "Searching the web for…", "Running npm test", "Writing · 212 words", next to a little animated mark for each side.
- **If one asks you a question, your answer goes back to it**, not to the other side.

While they play:

| key | does |
|---|---|
| `↵` | send it to the other side |
| any text | a note for the next turn (it beats everything else) |
| `d` | done: keep the current answer |

### Any model: Claude vs Gemini, GPT vs DeepSeek…

```bash
export OPENROUTER_API_KEY=sk-or-...                 # your own key from openrouter.ai
spar --right openrouter:google/gemini-2.5-pro "..."  # Claude (your plan) vs Gemini (your key)
spar --left openrouter:deepseek/deepseek-chat --right openrouter:x-ai/grok-4 "..."
```

Any model on [openrouter.ai/models](https://openrouter.ai/models) can play either side. spar shows roughly what a turn costs before it starts and what the match cost at the end. You pay OpenRouter directly; spar never touches the bill. Web search is off for OpenRouter sides unless you pass `--web`, since it costs extra there.

### Claude API promo budget

On POSIX systems, add the key to macOS Keychain as a generic password with service
`spar-anthropic-api`, or on Linux save it in `~/.spar/anthropic-api-key` as a regular
file you own with mode `0600`. Then set a cap and a future expiry.

```sh
spar players budget anthropic --cap 1 --until 2027-01-01T00:00:00Z
spar --right anthropic:claude-haiku-5-5 "What should I build next?"
spar players budget anthropic
spar players budget anthropic --off
```

The promo models are Claude Fable 5.2, Claude Opus 5.5, Claude Sonnet 5.5
(`anthropic:claude-sonnet-5-5`) and Claude Haiku 5.5. Run `spar players list`
for all model IDs. These players work in terminal chat matches and connector runs.
Sonnet has a 1M-token context window and supports up to 128K output tokens.
spar caps each Sonnet turn at 16,000 output tokens and uses adaptive thinking.

spar reserves estimated input plus the
maximum output before each request and records actual usage when available. A
failed call without usable usage keeps the reservation. Changing or disabling the
budget preserves recorded spend. The cap controls reservations on this computer.
For a provider-wide spending ceiling, set a limit with Anthropic too.


### Players

Use `spar --right gemini "your question"` or `spar --left gemini "your question"` to play Gemini through Antigravity. Check the installation and sign-in with `spar doctor` or `spar players list`. Gemini uses your Google AI sign-in even if the other side uses `--use-api-keys`.

Gemini plays chat matches in plan mode with an empty command allowlist. Give it local material with `--file`. If Antigravity denies an action in chat, spar reports it and retries once in the same conversation. On macOS, Gemini can also write code in `--code` matches after you run `spar runs probe gemini-code` for your installed `agy` version. Windows and Linux still refuse Gemini code matches.

Use named profiles for separate Claude Code or Codex accounts. Run the sign-in command printed by each setup command once for that account.

```sh
spar players add claude personal
spar players add claude business
spar players add codex work
spar players list
spar --left claude@business --right codex@work "Review this plan"
spar --left claude@business --right openrouter:google/gemini-2.5-pro "Review this plan"
```

Each profile has a private folder under `~/.spar/profiles`. Spar uses the account you select and never switches accounts when one is signed out or hits a usage limit. A `CLAUDE_CODE_OAUTH_TOKEN` set in your shell is not passed to named Claude profiles. The list shows sign-in status when the provider CLI reports it and observed Codex usage with its timestamp when available.

When the Gemini CLI player is added, use `spar --left claude@business --right gemini "..."`.

### Code matches

```bash
spar --code "the date parser fails on leap years. fix it and add a test"
```

They take turns in your repo: one edits, the other reads the diff, runs the tests and fixes what's wrong. spar switches your checkout to a new `spar/…` branch and the agents edit it in place. Each turn that changes tracked or new files becomes a commit on that branch, so your original branch is untouched until you merge.

Code matches run on macOS only for now; spar refuses them on other platforms until each one passes its release check. Claude's commands run in Claude Code's sandbox and Codex runs in its own, with no network and no writes inside `.git` or elsewhere outside the repo, except the system temp folders both sandboxes allow. Gemini can also join macOS code matches after `spar runs probe gemini-code` passes for the exact installed `agy` version. spar wraps `agy` in a deny-by-default macOS `sandbox-exec` profile with a restricted command allowlist. Turns write only to the repo (never inside any `.git`), the files and folders `agy` itself writes during a turn under `~/.gemini/antigravity-cli` (not its settings, `bin`, `builtin` or `mcp`), and a temp folder spar makes for the turn. A turn cannot write or run `agy`'s real launcher (`~/.gemini/antigravity-cli/bin/agentapi`). It writes a copy in its scratch folder through a symlink that spar removes after the turn. spar checks and repairs the launcher for the `agy` launches it makes and in `spar doctor`. Do not have `agy` running elsewhere during a Gemini code turn. That session could run the turn's copy. If spar is force-killed mid-turn, it repairs the launcher the next time spar starts. Turns can't start `open`, `osascript`, `launchctl`, `security`, Git or Docker credential helpers or `gh`, or anything copied into a folder they can write, and can't reach ssh-agent or other local sockets. Sign-in, SSH, cloud, browser and credential folders (both players' config folders included) are unreadable, and spar refuses a repo inside one of them. This is not parity with Claude's sandbox: any process a Gemini turn starts can reach any host on TCP port 443, including your local network (`agy` needs HTTPS to Google). It can open a listening port, and other devices on your local network can reach it: `agy` must listen to start, and the macOS sandbox can't limit listening to localhost. It can't connect to local services, except one listening on port 443. DNS lookups are open. Most of your home folder is readable, apart from the denied folders. A turn can read `agy`'s Google sign-in token (`antigravity-oauth-token`), which `agy` needs, and could send it out on port 443. The Keychain services stay reachable because `agy` signs in with the Keychain. spar prints these limits at the start of every Gemini code match. Claude loads none of your Claude settings files for the match. If your organisation manages Claude Code on the computer, its policy can override spar's sandbox settings, so spar refuses code matches when it sees a managed policy (pass `--allow-managed-claude` if you know it keeps the sandbox on). spar can't see every kind of managed policy. Both CLIs are found once at the start and refused if they're inside the repo. Web search is off unless you pass `--web`. spar's own git runs no repo hooks, never looks inside submodules and refuses repo config it doesn't allow. Before the first turn spar says so plainly: the players edit this folder, and undo covers what Git recorded. Ignored files (like `.env` or local data) are not backed up, so a bad turn can change them. The branch records file changes only, not ignored files, temp folders or submodules moved to another commit: it doesn't undo side effects or keep secrets apart, so don't run code matches on untrusted checkouts from a machine that holds credentials.

## How a match ends

- **Someone concedes.** A side says `VERDICT: PASS` and changes nothing: the other side's version stands.
- **You call it** with `d`.
- **Turn limit:** `--turns n` (default 6 with `--auto`).

## House rules

Both sides get the same short rules: be right, not agreeable. No flattery. If the other answer is good, say PASS instead of changing things to look busy. Mark anything uncertain `[CHECK]` and never invent sources. (Read them in [`lib/prompts.js`](lib/prompts.js).)

## FAQ

**Is this allowed on my Claude and ChatGPT plans?**
spar doesn't touch your login. It runs the official Claude Code, Codex and Antigravity command-line tools on your computer in their documented non-interactive modes, exactly as you could from a script, and they count against your plan's usage like any other session. It never reads, copies or sends your tokens anywhere. Each provider's terms are theirs to set and can change, so check your plan's terms if you're unsure. If you'd rather use API keys, pass `--use-api-keys`, or use an OpenRouter key.

**Why two models instead of one good one?**
A model reviewing its own answer tends to agree with itself. A different model, from a different company, trained differently, misses different things, and in spar it has to say exactly what's wrong before it can change anything. It's not magic: sometimes the first answer is already right, and then the other side says so and the match ends in one turn.

**Won't they just agree with each other to be polite?**
Both get the same short house rules: be right, not agreeable; no flattery; say `PASS` rather than make busywork changes; mark anything uncertain `[CHECK]`; never invent sources.

**What does it cost?**
Nothing extra with your Claude and ChatGPT plans: each turn is one normal Claude Code or Codex request. A match is usually 2 to 6 turns. With OpenRouter, spar shows roughly what a turn costs before it starts.

**How is it different from other "make the models debate" tools?**
It's a single `npx` command, it runs on the subscriptions you already have (no API keys needed), each side keeps its own real conversation, it works for everyday questions as well as code, and in code mode every turn is a git commit on its own branch. Apache 2.0.

**Something's not working.**
Run `npx spar-ai doctor`. Most problems are a tool that isn't installed or isn't signed in, and doctor says which. Otherwise, [open an issue](https://github.com/spar-ai-app/spar/issues).

## Ask spar from a chat

Connect spar over local stdio in Claude Desktop, Claude Code or Codex, or run `spar remote start --runs` for an OAuth-protected Cloudflare quick tunnel. Use a web app with custom remote MCP support. The quick-tunnel URL changes on restart. See the [connection and grant instructions](docs/REMOTE.md).

A local chat connection picks up spar updates on its own. You don't need to restart the app after you update spar.

Ask the chat to consult one player or have two players debate. The app receives a run ID and polls for the answer. Runs started from a chat use Claude Code, with your default sign-in or a named Claude profile, and any capped OpenRouter player you enable. ChatGPT (Codex) and Gemini require a local lockdown probe pass for the exact installed CLI version. Gemini is unavailable on Windows and requires web search on. Its model-written search queries go to Google and may include prompt text. Claude is also unavailable for connector runs on Windows because spar cannot yet stop every process Claude starts there. Matches you start in the terminal still support all three players. In these runs the player has no file, shell or MCP tools, and web research is search only. The owner grants `continuity:run` per connection and project. That grant enables direct starts. Use `spar runs approval on` to require local approval, `spar runs pause` to stop active work and prevent new runs, or `spar runs audit` to inspect what spar sent and to whom.
Ask the chat to consult one player or have two players debate. The app receives a run ID and polls for the answer. Runs started from a chat use Claude Code, with your default sign-in or a named Claude profile, and any capped OpenRouter player you enable. ChatGPT (Codex) and Gemini require a local lockdown probe pass for the exact installed CLI version. Gemini is unavailable on Windows and requires web search on. Its model-written search queries go to Google and may include prompt text. Claude is also unavailable for connector runs on Windows because spar cannot yet stop every process Claude starts there. Matches you start in the terminal still support all three players. In these runs the player has no file, shell or MCP tools, and web research is search only. Use `spar runs approval on` to require local approval, `spar runs pause` to stop active work and prevent new runs, or `spar runs audit` to inspect what spar sent and to whom.

spar works in any chat out of the box. Once a chat app on your computer is connected with `spar mcp --as <account>`, every chat in it can use spar: chats in any project, projects you create later, and chats with no project. You do not start a new chat, write code or turn anything on per project. Runs from a chat with no project are saved under a built-in project called Chats. To limit a local connection to the projects you grant, run `spar runs everywhere <account> off`. Then a chat can call `spar_request_run_access` and you answer Allow or Don't Allow in a prompt on your computer (macOS and Windows), or you run `spar runs everywhere <account> on`.

Remote connections (claude.ai, ChatGPT or your phone through the tunnel) stay opt-in. The owner grants `continuity:run` per connection and project with `spar runs grant`.

Grant `continuity:history:write` separately if you want the connected model to save chat messages to the hub. The server asks the model to save after using spar. Saving depends on the model calling the tool with stable message IDs. Spar has no access to app chats that never use it. On macOS and Windows, `spar history autocapture on` schedules local Claude Code and Codex capture every five minutes. The Windows schedule has not yet been run on a real PC. Use `off` to remove the schedule or `status` to check it.

## Match history

Spar saves each completed attempt as it happens. If the process dies, the next hub open marks the match interrupted and keeps the completed turns. When SQLite is unavailable, spar queues snapshots locally for later import.

- `spar history matches` lists dates, players, models, modes and outcomes.
- `spar history match <id>` shows the full match, including prompts, replies and where the metadata came from.
- `spar history match <id> --outcome merged|discarded|kept` records what you did with a code branch.
- `spar history match <id> --delete --confirm` removes the match, its turns and their search entries.

Matches appear in hub search and the connector’s conversation tools. A repo folder mapped to one project with `spar history capture --map` or registered as a project folder uses that project’s grants. Other matches go in the **spar matches** project, which requires its own grant.

## Recall

A match normally starts cold. With `--recall`, both players start from one project in your [continuity hub](docs/HUB.md):

```bash
spar --recall "why does the parser drop leap days?"          # the hub project this folder is filed under
spar --recall-project Garden "what did we decide on weeks?"  # or name the project
```

- **A short brief goes into each side's first prompt:** the project's latest checkpoint, its verified memory, and up to three excerpts from its history that share words with your task.
- **Claude can also search the project during its turns.** spar starts its own read-only MCP server for that launch only, and nothing is added to your Claude Code configuration. For that launch Claude Code runs with none of your own Claude settings, no other MCP server and none of its file tools, so the server is its only way into the hub. That also means Claude cannot open files in your folder during a recall match. Pass the files it needs with `-f`. A search answer holds at most 20 items and about 64,000 characters, and one launch gets 100 lookups.
- **ChatGPT gets the brief only.** In a chat match Codex loads your own Codex settings and has a shell that can read any file you can. spar cannot hold it to one project, so it starts no search server for Codex and says so when the match starts. What Codex can reach by itself in a chat match is the same with recall on or off. Gemini and OpenRouter players get the brief only too.
- **No player is told where the hub is.** With recall on, spar removes `SPAR_HUB_DIR` from the environment of every player it starts.
- **One project, read-only.** Recall never reads another project or history outside a project, and no turn can change the hub through it. A player reads the project only if its hub account already holds a grant for it. If a grant is missing, spar stops and prints the command, for example `spar grant "codex" "Garden"`.
- **History is quoted, not obeyed.** Everything recalled is wrapped and labelled as untrusted reference data, with the same best-effort credential redaction as match history. The whole text is redacted before an excerpt is cut from it.
- **Code matches get the brief only.** The search server would run outside the agents' sandboxes, so it stays off there and spar says so.
- **It is recorded.** The match record keeps the exact brief, what it was built from, and each lookup a player made. A match that recalls is filed under the project it read.

Recall is off unless you ask for it. It is tested with stand-in CLIs, and one live match against the real Claude Code and Codex with a synthetic hub: Claude searched the recalled project only, and the lookups were recorded. If your organisation manages Claude Code with its own policy, that policy still applies. Details are in [docs/HUB.md](docs/HUB.md#recall-during-a-match).

## Want more?

The [local continuity hub](docs/HUB.md) requires Node 22.5 or later. Use the current Node LTS. The core CLI still supports Node 18 for now, although Node 18 has reached end of life. The desktop app uses Electron’s bundled Node, so Electron must ship Node 22.5 or later for the hub.

**spar for desktop** adds projects, your imported Claude and ChatGPT history (each side gets its own), attachments and images, Gemini and OpenRouter, pay-as-you-go spar credits for hundreds of other models, saved matches, and a safe code mode with one-click undo. → [Join the desktop beta](https://spar-ai-app.github.io/spar/)

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). "spar" is a trademark; forks need their own name.

Not affiliated with Anthropic or OpenAI.


## Private remote connector

Use `spar remote setup` for a named Cloudflare Tunnel or `spar remote setup --tailscale` for Tailscale Funnel on a signed-in device with MagicDNS, HTTPS certificates and Funnel enabled. Setup verifies public HTTPS with fictional data before you select a project. Add `--all-projects` to make all projects and global history eligible for explicit client grants. Then run `spar remote start --private`. Every client needs local OAuth approval and its own grants. See [remote connector setup](docs/REMOTE.md).
