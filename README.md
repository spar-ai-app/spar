<h1 align="center">spar</h1>
<p align="center"><b>one ball. no mercy.</b></p>
<p align="center">Have Claude, ChatGPT, Gemini or OpenRouter models check each other's work on your own plans and keys.</p>

<p align="center">
  <a href="LICENSE"><img alt="Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-7cb6f0"></a>
  <a href="https://github.com/spar-ai-app/spar/actions"><img alt="CI" src="https://github.com/spar-ai-app/spar/actions/workflows/ci.yml/badge.svg"></a>
</p>

```bash
npx github:spar-ai-app/spar "should I lease or buy my next car?"
```

New here? Run `npx github:spar-ai-app/spar doctor` first: it checks your installed players, sign-in status and API setup.

What you get, free and open source:

- **Players:** Claude (Claude Code), ChatGPT (Codex), Gemini (Antigravity CLI), supported Claude API models with a local budget cap, and models on OpenRouter with your own key. Use named Claude Code and Codex profiles for work and personal accounts.
- **Ways to play:** debates in your terminal, code matches in your repo on macOS, image generation through Codex, and runs with up to four players from a Claude or ChatGPT chat with custom MCP support, including on your phone through the connector.
- **A local hub:** capture history from Claude Code, Codex and Gemini CLI and save spar matches, with search, memory and encrypted sync through a shared folder.

## Stop matches on this computer

Run `spar stop` or `spar stop --reason "maintenance"`. Use a reason you can share with connected chats. The stop applies to all accounts for this OS user, including phone requests routed to this computer. Active matches stop, and new matches and history capture refuse to start. Check it with `spar doctor` or `spar players list`.

The record survives restarts in `~/.spar/STOP` (Windows uses `%USERPROFILE%\.spar\STOP`). To resume, run `spar stop --clear` in a terminal and type `resume`. This appends a line to `~/.spar/stop-audit.jsonl`. Chat cannot clear the stop.

Code players cannot write the stop file under the supported sandbox settings. Until CT-6a-2, unconfined processes running as you, including debate and connector CLIs without an OS sandbox and same-user local model servers, can still change or remove it. Tool restrictions alone cannot prevent that.

## Generate an image

```bash
spar image "A red canoe on a quiet mountain lake" --out canoe.png
```

In any chat connected to spar, ask **“Generate an image using spar”** and describe what you want. For a remote connection, the owner first runs `spar remote clients` to find the client ID, then `spar remote allow-images <client-id>` on the computer running spar. Each enabled account can start 20 images per UTC day. The chat can poll for the preview while spar saves the full image under `~/.spar/images`. Use `spar remote deny-images <client-id>` to turn access off again. Large previews need the macOS system resizer if they exceed the connector's inline limit.

spar chooses a signed-in player by image capability and usage. It tries the next maker after a usage limit and prefers a different signed-in player for the review. The optional `--player codex@work` flag selects a specific maker. With no `--out`, the terminal saves a unique file in the Git project or in `~/.spar/images`. spar adjusts an extension that differs from the detected format and saves a recovery copy if it cannot publish to the requested path. Files are saved with private permissions. `--force` replaces an existing file with a new private file. Match history records the source, players and saved artifact.

## Why

Say you ask Claude and paste its answer into ChatGPT: "what's wrong with this?" You paste that back into Claude. Again. And again.

spar does the copy-paste for you. One serves, the other returns, back and forth, until a player passes, you stop, or the match reaches its turn limit. You can step in on any turn.

Works for anything you'd ask an AI: questions, decisions, plans, emails, essays, research, code.

## Install

You need [Node.js](https://nodejs.org) 18+ and at least one player set up with your own sign-in or API key. Saved history and chat connections need Node 22.24 or later in the 22 line, or Node 24 or later.

- [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) (Claude Pro, Max, Team): `npm i -g @anthropic-ai/claude-code`
- [Codex](https://github.com/openai/codex) (ChatGPT Plus, Pro, Team): `npm i -g @openai/codex`
- [Antigravity CLI](https://antigravity.google/docs/cli/tutorial/) (Google AI subscription, optional player for chat, and code matches on macOS after `spar runs probe gemini-code`): install a version with streamed input, then run `agy` to sign in
- [Claude API](#claude-api-budget) with your own keys and local budgets
- [OpenRouter](https://openrouter.ai/settings/keys) with your own key, pay as you go

```
npm install -g github:spar-ai-app/spar
spar "your question"
```

No account with us. With your plans, your prompts go to the selected providers through their official tools. With API players, you pay Anthropic or OpenRouter directly.

### Windows

If PowerShell blocks `spar.ps1`, run `spar.cmd` instead. This works without changing your execution policy. In Command Prompt, use `spar`.

Terminal matches work on Windows. Code matches are macOS only for now, and some players are not yet available for runs started from a chat on Windows (see [Ask spar from a chat](#ask-spar-from-a-chat)).

## Play

If you type `spar player list`, spar suggests `spar players list` before starting a match. Press **y** to run a suggestion that only shows information. Like the command itself, it can create or update spar's own local data. It changes no project files and starts no player. Other suggestions are hints only. Press **q** to ask the players or Enter to stop.

This check covers up to three short words, even with files, piped input or `--code`. For example, `spar play music` looks like `plan` with one letter changed. With `--auto`, `--quiet` or no interactive terminal, spar stops with exit code 2. `--quiet` only skips the typo prompt. Match output stays visible. To ask on purpose, use `spar -- player list` or `spar "player list"`.

`spar help` and `spar version` work like the options. A lone word such as `login` or `update` stops with a hint.

Put `--` before the first word, after any flags. For example, `spar --web -- player list` asks about “player list” and `spar -- plan today` asks about “plan today”. An exact command handles everything after it. In `spar plan -- today`, `plan` rejects `--` as an unknown option.

```bash
spar "what should I name my dog?"                  # you steer between turns
spar --auto "explain mortgages like I'm 12"        # no pauses, play to the end
cat draft.md | spar "make this cover letter land"  # pipe in material
spar -f contract.pdf.txt "anything risky in here?" # or hand them files
spar --swap "..."                                  # ChatGPT serves first
spar --left-model opus --right-effort high "..."   # pick models and effort
spar "..." > answer.md                             # only the final answer goes to stdout
spar --solo claude "..."                           # one player, one turn, nobody checks the answer
spar --solo claude --stream "..."                  # print that answer as it comes
spar --solo claude --json "..."                    # one JSON result instead of the plain text
spar --save "..."                                  # print the local match history location
spar --no-history "..."                            # skip local recording for this match
spar --recall "..."                                # let both players read this folder's hub project
spar plan "add a parser, docs and an icon"         # split a task and pick a player per piece (plan only)
spar plan --prefer review=codex "..."              # steer one plan: reviews go to Codex
```

A program can start `spar --solo`, write material to stdin, read the answer from stdout and act on the exit code. Everything else goes to stderr. With `--no-history` the player keeps no copy of the conversation on this computer either. Gemini then runs in a private home that spar removes after the turn. This route takes effort low, medium or high only. That needs a pass from `spar runs probe gemini` and the sign-in it asks for, and with `--stream` its answer comes in one piece. Where a player cannot keep the promise, spar refuses before it sends anything.

When stdin is not a terminal, spar reads it to its end before the match starts. If that takes more than about 3 seconds it says so, and after 30 minutes without new data it stops with exit code 2 and sends nothing. When you have nothing to pipe in, give it an empty input: `< /dev/null`, `< NUL` in cmd, or `$null | spar ...` in PowerShell.

| `--solo` exit code | meaning |
|---|---|
| `0` | the answer is complete, as far as the player reports it |
| `2` | the command was wrong, a file could not be read, or piped input never ended; nothing was sent |
| `40` | a limit was reached |
| `41` | a sign-in or a key is needed |
| `42` | the player or model is unknown or not available |
| `43` | the answer was cut off; the text on stdout is not complete |
| `44` | `--no-history` cannot be kept for this player; nothing was sent |
| `1` | everything else, also a limit or sign-in problem that the player reports only as text |

The text on stdout is an answer only with exit code 0. With `--stream`, shown text cannot be taken back, also when it turns out to be an error message; without it, the text of an error result never reaches stdout, and in both cases the turn is saved as failed, without that error text as its reply.

With `--json`, stdout gets one line of JSON when the turn ends, and nothing else:

```json
{"answer":"...","player":"claude","model":null,"complete":true,"cause":null}
```

| field | meaning |
|---|---|
| `answer` | the text, also when it is not complete; empty when there is none |
| `player` | the player that was asked, with the account that served it; when spar refuses before that is known, the name as you typed it, with its model if you gave one |
| `model` | the model the player itself reported, or `null` when it reported none; it is never the name you asked for |
| `complete` | `true` only with exit code 0 |
| `cause` | `null` when complete, otherwise `limit`, `sign_in`, `unavailable`, `cut_off`, `history` or `other`, in line with the exit code |

The exit codes stay the same. A mistake in the options, or a turn that is interrupted, writes no JSON, so an empty stdout is never an answer. `--json` needs `--solo` and does not go together with `--stream`.

When whatever reads stdout goes away, spar stops the player. On Linux it needs `python3` to see that while the player is silent; without it, spar says so in one line and the next write notices it. A named pipe that spar's own shell opened for reading and writing is never seen as closed. Windows always stops it at the next write.

A signal ends spar with 128 plus its number, such as 143 for SIGTERM. Matches without `--solo` keep their exit codes.

### Conversation only

`--no-tools` gives no player a file, shell, connector or SPAR tool, in a match or with `--solo`:

```sh
spar --solo claude --no-tools "..."
spar --no-tools --players claude,codex "..."
```

Claude Code, Codex and Gemini are started the way connector runs start them, so each needs its lockdown pass on this computer (`spar runs probe claude`, `codex` or `gemini`). Without one, or with managed Claude settings, spar says why and sends nothing (exit code 42 with `--solo`). No pass is available on Windows or Linux unless that command succeeds there, so those players are refused. API and local players are sent no tools, and an OpenRouter model that always searches is refused.

Web search is off for every player but Gemini, which cannot turn it off: its search queries can include text from your prompt. Claude sends a start report: a missing or malformed one, or one that lists any tool or connector, stops the turn, and no text is shown before it has passed. Codex and Gemini send none: the turn runs only with a lockdown pass for the exact installed version and system, every event is checked, a stream that is empty, unreadable or without a clean end is refused, and no text leaves spar until the turn has ended clean. For these two the event check detects a call; prevention rests on the launch flags and the pass. The pass must be for the installed version for all three, Claude too, and spar asks again before every launch. The first call of any other tool ends the player at once, denied or not. A stopped turn is not tried again, its text is not kept and the exit code is not 0. With `--no-history`, Claude Code and Codex are told not to save their own transcript (a CLI that cannot is refused, exit code 44 with `--solo`), and Gemini runs in a home of its own that spar removes. Attached files go in as text, so a file that is not text is refused. `--code`, `--web`, `--use-api-keys` and `spar image` cannot be used with it.

Grok cannot be used with `--no-tools` or `tools: false`, because its web search cannot be switched off and its other tools are not proven off. spar refuses it before anything is sent, also with a current probe pass, so use another player or leave the option out. An always-player of Grok is left out of such a run, and spar says so.

To choose subscription models, use `spar --players 'claude:<model>,codex:<model>' "Review this"` or pass the same IDs in the connector's `players` array. Replace each `<model>` with a name your CLI accepts. Named accounts use `codex@work:<model>` or `claude@work:<model>`. For Gemini, use `gemini:<model>` or `agy:<model>`. Existing Gemini API catalog names and `gemini:<model>@<alias>` stay on the API budget. Use `agy:<model>` to select the subscription for a catalog name.

Two different models of one account can sit in one chat match, debate or plan, for example `claude@work:claude-opus-5-6,claude@work:claude-fable-5-2`. Name both models. They share the account's usage limits. The same model twice is refused, and so is a code match with only those two seats, because one would review the other's changes.

A named model can use more of your plan. Before sending the task, spar checks each explicit choice with a short request that also counts toward usage. Connector checks wait for any required approval. Omit the model to keep the CLI default in matches.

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

An avoid with a model, such as `avoid: claude:opus`, also leaves out a player whose default model spar does not know. Name a model to use it.

Code pieces only ever go to Claude Code or Codex, and images only to Codex. A line that asks for something else is refused, and the plan says why. Paid API players are used only if you list them in `--players` or nobody else can do a piece. `spar plan` exits 3 when a piece has no player or the split fell back to one piece.

When Claude Code and Codex play:

- **Each side keeps its own conversation.** Claude continues one Claude conversation and ChatGPT one ChatGPT conversation, so each remembers what it said and only gets what's new.
- **You see what each one is doing as it happens:** "Searching the web for…", "Running npm test", "Writing · 212 words", next to a little animated mark for each side.
- **If one asks you a question, your answer goes back to it**, not to the other side.

While they play:

| key | does |
|---|---|
| `↵` | send it to the other side |
| any text | a note for the next turn (it beats everything else) |
| `d` | done: keep the current answer |

### OpenRouter players

```bash
export OPENROUTER_API_KEY=sk-or-...                 # your own key from openrouter.ai
spar --right openrouter:google/gemini-2.5-pro "..."  # Claude (your plan) vs Gemini (your key)
spar --left openrouter:deepseek/deepseek-chat --right openrouter:x-ai/grok-4 "..."
```

If you set `OPENROUTER_BASE_URL`, use HTTPS without a username or password. HTTP is allowed only for local proxies on `localhost`, `127.0.0.1` or `[::1]`. Connector runs always use the official OpenRouter address.

OpenRouter models can play either side when their [model listing](https://openrouter.ai/models) includes prices and a maximum output length. Set a positive credit limit for your key at [openrouter.ai/settings/keys](https://openrouter.ai/settings/keys). spar checks the key before each OpenRouter turn and stops if the remaining credit cannot cover the estimated maximum for that turn.

Before play, spar shows likely and maximum estimated costs at 4,000 input tokens. The likely estimate assumes up to 1,500 output tokens. The maximum uses OpenRouter's advertised model output limit. The per-turn check includes the prompt and conversation so far. You pay OpenRouter directly. spar shows the reported cost at the end. Web search is off unless you pass `--web` and can add provider charges.

### Claude API budget

Add a Claude API key under an alias and give it its own budget.

```sh
spar keys add anthropic studio
spar keys budget anthropic@studio --amount 10 --expires 2027-01-01
spar keys auto anthropic@studio on
spar --right anthropic:claude-haiku-5-5@studio "What should I build next?"
spar keys list
```

The add command hides terminal input and also accepts `--stdin` and
`--from-file PATH`. Existing single-key setups keep their original secret and
budget. The first key becomes the default. Unqualified terminal and connector
players use the default when its auto-pick setting is on. Pass
`--key anthropic=studio` to choose a key for every unqualified Claude API slot
in a match. See [Claude API keys](docs/API-KEYS.md) for storage and commands.

The plain name `fable`, in the terminal and in chat apps, means Claude Fable 5.2
on your Claude subscription, on the account with more room (an account not read
yet comes after those with a reading). With no room spar refuses and names each
reset time. It never switches to the paid API player;
name `anthropic:claude-fable-5-2` in full for that.
The plain name `astra` means the model `gpt-6.3-astra` on your ChatGPT
subscription, unless a local player of yours already has that name.

The Claude API budget models are Claude Fable 5.2, Claude Opus 5.5, Claude Sonnet 5.5
(`anthropic:claude-sonnet-5-5`) and Claude Haiku 5.5. Run `spar players list`
for all model IDs. These players work in terminal chat matches and connector runs.
Each supported model has a 128,000-token output allowance per request. When a
request reaches that limit after producing visible text, spar asks the model to
continue and joins the replies. If a continuation fails, spar returns the text
received so far with a warning. Opus and Sonnet use adaptive thinking.

Each request, including a continuation, reserves its estimated input and its full
output allowance: before input, $5.12 for Fable, $2.56 for Opus, $1.28 for
Sonnet and $0.064 for Haiku, or $6.35, $3.19, $1.61 and $0.425 with web enabled.
When less than that is left, spar still plays: it asks for the longest answer
that what is left pays for, never reserves more, and tells you how many tokens
that was. Only below 4,000 output tokens is the request refused, which is at
$0.16 for Fable, $0.08 for Opus, $0.04 for Sonnet and $0.002 for Haiku, or
$1.39, $0.71, $0.37 and $0.115 with web enabled, plus estimated prompt cost.
Long Haiku prompts can use a higher price tier. OpenAI and Gemini API players and
the credit limit of your OpenRouter key follow the same rule.

The budget must have at least 90 minutes left when a request starts, matching the
total request timeout. Two minutes without data ends the request. Connector
runs can have shorter turn deadlines. If a stream breaks or is cancelled, spar
uses final usage when available. Otherwise the request keeps its full
reservation, because streamed text and summarised thinking can be far shorter
than the tokens billed. Any partial reply is still shown. Changing or disabling the budget
preserves recorded spend. The cap controls reservations on this computer.
For a provider-wide spending ceiling, set a limit with Anthropic too.


### Players

Use `spar --right gemini "your question"` or `spar --left gemini "your question"` to play Gemini through Antigravity. Check the installation and sign-in with `spar doctor` or `spar players list`. If Gemini is busy, automatic picks skip it and named runs wait unless you pass `--no-wait-for-busy` or set `wait_for_busy` to `false` in chat. The terminal names the process that holds Gemini, when it is known. Gemini uses your Google AI sign-in even if the other side uses `--use-api-keys`. Gemini has two sign-ins: agy's own for terminal matches, and spar's private one for connector runs, `--no-tools`, and `--solo` with `--no-history`. Both commands show each.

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

Each profile has a private folder under `~/.spar/profiles`. Spar uses the account you select and never switches accounts when one is signed out or hits a usage limit. A `CLAUDE_CODE_OAUTH_TOKEN` set in your shell is not passed to named Claude profiles. The list shows sign-in status when the provider CLI reports it.

### Player usage

Run `spar usage` or `spar players list` to see the last reported limits. The terminal and chat tools show the age and account of each reading. For example, `93% used, read 11 h ago, Max, may be out of date`. Claude shows the plan reported at sign-in. Readings without a recognized label, including older profile names, say `account unknown`.

Only readings up to two hours old with a verified account match affect player choice. Claude checks the plan and organization. Gemini checks the plan and account ID when its CLI reports both. Codex and Gemini readings without a verified account stay visible and do not affect picks. Older readings say `may be out of date`. Successful turns refresh reported limits. API players without a percentage show unknown and keep their separate key budgets.

### Code matches

```bash
spar --code "the date parser fails on leap years. fix it and add a test"
```

They take turns in your repo: one edits, the other reads the diff, runs the tests and fixes what's wrong. spar switches your checkout to a new `spar/…` branch and the agents edit it in place. Each turn that changes tracked or new files becomes a commit on that branch, so your original branch is untouched until you merge.

Claude can run the project's own test command, whole or for one test file. spar finds it in `package.json` or the usual Python, Rust, Go and Make files without running any project code. Name your own with `--test-command "python3 -m unittest"`, and repeat the flag for more, such as `--test-command "npm test" --test-command "npm test -- --grep lake"`. Each line is allowed exactly as written, flags included, and your lines replace what spar found. Both players are told which lines are allowed. It runs in Claude's sandbox without network. If spar finds none, the match says so at the start.

Code matches run on macOS only for now; spar refuses them on other platforms until each one passes its release check. Claude's commands run in Claude Code's sandbox and Codex runs in its own, with no network and no writes inside `.git` or elsewhere outside the repo, except the system temp folders both sandboxes allow. Gemini can also join macOS code matches after `spar runs probe gemini-code` passes for the exact installed `agy` version. spar wraps `agy` in a deny-by-default macOS `sandbox-exec` profile with a restricted command allowlist. Turns write only to the repo (never inside any `.git`), the files and folders `agy` itself writes during a turn under `~/.gemini/antigravity-cli` (not its settings, `bin`, `builtin` or `mcp`), and a temp folder spar makes for the turn. A turn cannot write or run `agy`'s real launcher (`~/.gemini/antigravity-cli/bin/agentapi`). It writes its launcher in a private home folder that spar removes after the turn. That folder holds links to the `agy` state files and folders that already exist and to your login Keychain. A link leads to the real file, so it lets `agy` read more but never write more. spar checks and repairs the real launcher for the `agy` launches it makes, at startup after a crash, and in `spar doctor`. Turns can't start `open`, `osascript`, `launchctl`, `security`, Git or Docker credential helpers or `gh`, or anything copied into a folder they can write, and can't reach ssh-agent or other local sockets. Sign-in, SSH, cloud, browser and credential folders (both players' config folders included) are unreadable, and spar refuses a repo inside one of them. This is not parity with Claude's sandbox: `agy` itself reaches four Google hosts (Gemini's model service, Google sign-in and the account check) through a proxy spar runs for the turn, and nothing else on the internet, your local network or this Mac. spar allows `www.googleapis.com` because `agy` checks your account there at every start. That host also serves Google Drive and other upload services, so `agy` itself could send readable data to storage controlled by someone else if it has suitable authorization. spar checks the listed CONNECT host, its public address and the matching clear outer TLS name, not the encrypted requests or any hidden TLS name. Under decision 42 an allowed tunnel already reached the Google API discovery service using a different HTTP host name; we did not establish whether uploads were possible that way. Allowing this fourth host directly, including with ECH, may expose additional services. Commands run by `agy` still have no network. For Gemini, only the clear outer TLS name is checked: `agy` sends an Encrypted Client Hello (ECH) extension, which can carry a second, hidden server name. spar accepts it for Gemini code turns alone and cannot tell a filler value from a real one. Claude and Codex connections with ECH are refused. The macOS certificate services can contact certificate hosts for `agy`. An `agy` that is a script is refused, so put the folder of the real program first on your PATH. The commands and tests it runs have no network, no DNS and no listening port. `agy` must listen to start, and the macOS sandbox can't hold it to localhost, so `agy` itself could open a port other devices on your network can reach. Most of your home folder is readable, apart from the denied folders. A turn can read `agy`'s Google sign-in token (`antigravity-oauth-token`), which `agy` needs. What `agy` reads goes to Google with the turn. The Keychain services stay reachable because `agy` signs in with the Keychain. spar prints these limits at the start of every Gemini code match. Claude loads none of your Claude settings files for the match. If your organisation manages Claude Code on the computer, its policy can override spar's sandbox settings, so spar refuses code matches when it sees a managed policy (pass `--allow-managed-claude` if you know it keeps the sandbox on). spar can't see every kind of managed policy. Both CLIs are found once at the start and refused if they're inside the repo. Web search is off unless you pass `--web`. spar's own git runs no repo hooks, never looks inside submodules and refuses repo config it doesn't allow. Before the first turn spar says so plainly: the players edit this folder, and undo covers what Git recorded. Ignored files (like `.env` or local data) are not backed up, so a bad turn can change them. The branch records file changes only, not ignored files, temp folders or submodules moved to another commit: it doesn't undo side effects or keep secrets apart, so don't run code matches on untrusted checkouts from a machine that holds credentials.

## Grok (via Cursor)

On macOS, install `cursor-agent`, then do these three steps once:

1. Run `spar players signin grok` and open the link it shows. This sign-in is separate from the one Cursor uses elsewhere on your Mac. Cursor does not renew it, so repeat this step when Spar says that Cursor is signed out. A new sign-in can be another account, so it removes the two answers below, and they cannot be recorded before it. One that is cancelled or fails changes nothing.
2. Turn off or cap on-demand charges on the [billing page](https://grok.com/dashboard/billing), then record the setting with `spar players limit grok off` or `spar players limit grok capped`. Spar cannot check or change billing. If you change the setting, confirm it again before using Grok.
3. Run `spar runs probe grok`. This safety check uses at least five short Grok turns. Grok is refused without a pass, and a new `cursor-agent` version or a change to spar's sandbox needs a new one.

Cursor can pay for a turn from three places: the plan's included allowance, credits (promotional or purchased) and on-demand charges. Spar keeps them apart. Record which credits the billing page shows with `spar players credits grok none`, `promotional`, `purchased` or `both`. Cursor does not tell Spar how much allowance is left or which of the three paid, so Spar says unknown there. See the [acceptance list](docs/GROK.md).

Run `spar players limit grok` to see your recorded answer and when it expires (UTC). After 30 days, check the billing page and confirm again. Older confirmations without a date also need to be renewed.

Try `spar --auto --players claude,grok "Review this idea"` or `--left grok:grok-4.7-medium`. Spar uses that model when listed, otherwise the first Grok that Cursor lists. An explicit model must be listed. Usage is unknown. A quota or billing error stops the match without retrying or switching models. Grok turns run one at a time on a Mac, so a second match waits for the first one's turn.

Grok gets no tools and no web search. If it starts a tool anyway, or Cursor reports something spar does not know, spar stops the turn, discards the whole reply and refuses Grok until the probe passes again. Spar cannot prove that web search stays off inside Cursor's service, so it refuses Grok in a `--no-web` match.

Grok also writes code, as a proposed diff:

```sh
spar --code --auto --players grok,claude --write-scope 'src/**' "Fix the parser"
```

It gets the task and the tracked text files inside `--write-scope`, up to about 250 KB, except private and generated ones. Files whose names can hold secrets, such as `.env`, `mcp.json` or `secrets/a.txt`, are left out, and Spar lists them before the first try. If another one looks like it holds a password or key, nothing is sent and Spar names the file. It never touches your folder. Spar checks the diff, applies it to a copy, runs `npm test` there offline and asks Claude or ChatGPT to review it. A refused diff gets one second try: Grok then reads its diff, the reason and up to 6,000 characters of what the failed test printed, unless that looks like it holds a password or key. When Grok needs a file it was not shown, Spar tells you which. Only an approved diff reaches your branch. See [docs/CODE.md](docs/CODE.md#grok). Web search is normally off in code matches, but Spar cannot turn it off for Grok, so the match says so. Add `--no-web` to refuse Grok instead.

In the second seat Grok reviews what another player wrote: `spar --code --auto --players codex,grok "Fix the parser"`. It reads the diff and the changed files as text, sends findings back to the writer, and the match ends when it approves. Commit or stash your own changes first: it reviews only a match that started in a clean project. Changes to private, generated or binary files are never sent, so the review stops there.

In `spar plan`, name Grok to use it: `spar plan --players claude,grok "..."` lets it take writing, research without web search and reviews, and `--planner grok` lets it split the task. Code pieces stay with Claude Code and Codex.

In a chat app, on your phone, on the web or through a remote connection, ask for `grok` or `xai` by name, for example "ask Grok about this". It is the same turn in the same sandbox on your Mac, with the same sign-in, confirmation and probe. The first run on each connection waits until the notice that the text goes to Cursor and xAI was returned to the chat. After that, runs start at once for 30 days. Recalled text and attached files in the prompt go there too. The terminal says so before the first turn. Here and in the terminal, a file that looks like it holds a password or key, or is kept in a folder such as `.aws` or `.ssh`, stops Grok before anything is sent. Spar knows common shapes, not every secret, and in a terminal chat does not check your own words. Grok is refused when web search is turned off for the run. Spar never picks Grok on its own. To add it to every run with another player, use `spar runs always-player grok`. Chat apps cannot start code matches with any player yet.

Grok runs only on a Mac. Another computer reaches it through the Spar connector of that Mac. On Windows and Linux every command, chat app and phone run refuses it with that sentence, because Spar has no sandbox there that contains Cursor. `spar doctor` shows what is still missing.

Every turn starts fresh in an empty folder with a private home, inside a macOS sandbox that denies everything not listed here:

- **Programs:** Cursor's own `node` and `/usr/bin/security`, which Cursor uses to read its sign-in. No shell, `curl`, `ssh`, `open`, `osascript` or `launchctl`.
- **Files it can read:** the Cursor install, the turn's own folders, Grok's keychain folder, `/usr/lib`, `/usr/share`, `/System/Library`, macOS system libraries, time zones, `/etc/hosts` and `/etc/resolv.conf`. Not your home folder, `/Library`, `/Applications`, `/opt/homebrew`, `/usr/local` or shared temp folders.
- **Files it can write:** the turn's own folders, which spar removes afterwards, and Grok's keychain folder.
- **Network:** Only spar's temporary proxy on this Mac. It connects only to a public address for `api2.cursor.sh` on port 443. Cursor cannot make direct connections or DNS lookups. Spar never uses your own proxy settings for Grok, so a Mac behind a required company proxy cannot use it.

Your login keychain stays out of reach. Grok's Cursor sign-in is in its own keychain, `~/.spar/grok-account/grok.keychain-db`. Spar locks that file with a random password kept in your login keychain and unlocks it before each turn. What remains: anything that got past Cursor's rules and spar's event check during a turn could read Grok's own Cursor sign-in and send it to the Cursor API. To end that sign-in, sign out on Cursor's website.

Errors show a fixed message and a file path. The five newest files in `~/.spar/grok-errors` hold the kind of error, exit code and sizes, never Cursor's output. Files with raw output from earlier versions are deleted at the next error.

## How a match ends

- **Someone concedes.** A side says `VERDICT: PASS` and changes nothing: the other side's version stands.
- **You call it** with `d`.
- **Turn limit:** `--turns n` (default 6 with `--auto`).

## House rules

Both sides get the same short rules: be right, not agreeable. No flattery. If the other answer is good, say PASS instead of changing things to look busy. Mark anything uncertain `[CHECK]` and never invent sources. (Read them in [`lib/prompts.js`](lib/prompts.js).)

For coding work, spar asks players to keep the full scope across the terminal, chat connector, phone or remote, and PC, for every applicable account and provider. The spec lists each surface as an acceptance criterion, and any work that cannot be done now is named as the next change. Players must avoid stubs, placeholders, shipped TODOs, hard-wired fallbacks, terminal-only versions, and skipped tests. They must verify work before claiming it is done, fixed, or passing. Reviewers mark missing surfaces, stubs, terminal-only versions, and skipped tests as BLOCKING.

## FAQ

**Is this allowed on my Claude, ChatGPT and Gemini plans?**
spar runs the official Claude Code, Codex and Antigravity CLIs with your sign-ins. Usage counts toward your provider plans. Check each provider’s terms for your plan. For pay-as-you-go models, see [Claude API budget](#claude-api-budget) and [OpenRouter](#openrouter-players).

**Why two models instead of one good one?**
A model reviewing its own answer tends to agree with itself. A different model, from a different company, trained differently, misses different things, and in spar it has to say exactly what's wrong before it can change anything. It's not magic: sometimes the first answer is already right, and then the other side says so and the match ends in one turn.

**Won't they just agree with each other to be polite?**
Both get the same short house rules: be right, not agreeable; no flattery; say `PASS` rather than make busywork changes; mark anything uncertain `[CHECK]`; never invent sources.

**What does it cost?**
spar is free. CLI turns count toward your provider plan. Paid extra usage for Claude is off in spar until you allow it with `spar players overage claude on --amount 5`: spar then stops Claude after that many dollars in total. The amount is for the subscription you are signed in to, and its profiles share it. If Claude resets your plan limit early, `spar players overage claude clear` tells spar. A turn that is already running when your plan limit runs out is stopped at once, and what it wrote is kept. If Claude reports zero or no cost for a paid turn, spar counts the remaining amount as spent. A turn that is stopped this way usually reports no cost, so expect to set a new amount after it. The match or run ends there too. If money is left, the next one starts with that limit. A match is usually 2 to 6 turns. OpenRouter terminal matches require a key with a credit limit and display likely and maximum turn estimates. Claude API players reserve each request against the local budget you set.

**How is it different from other "make the models debate" tools?**
It's a single `npx` command, it runs on the subscriptions you already have (no API keys needed), CLI players can resume their own sessions, it works for everyday questions as well as code, and code matches commit file changes after each turn on a separate match branch. Apache 2.0.

**Something's not working.**
Run `npx github:spar-ai-app/spar doctor`. Most problems are a tool that isn't installed or isn't signed in, and doctor says which. Otherwise, [open an issue](https://github.com/spar-ai-app/spar/issues).

## Ask spar from a chat

Connect spar over local stdio in Claude Desktop, Claude Code or Codex, or run `spar remote start --runs` for an OAuth-protected Cloudflare quick tunnel. Use a web app with custom remote MCP support. The quick-tunnel URL changes on restart. See the [connection and grant instructions](docs/REMOTE.md).

A local chat connection picks up spar updates on its own. You don't need to restart the app after you update spar.

Ask the chat to consult one player or have up to four answer in parallel or take turns. The app receives a run ID and polls for the answer. Runs started from a chat use Claude Code, with your default sign-in or a named Claude profile, supported Claude API players with a local budget, and any capped OpenRouter player you enable. CLI players need a local lockdown probe pass. For Codex and Gemini, the pass must match the exact installed CLI version. Gemini needs that pass on Windows too, and it may search the web even when web is off. Its model-written search queries go to Google and may include prompt text. Claude is unavailable for connector runs on Windows because spar cannot yet stop every process Claude starts there. Matches you start in the terminal still support all three players. In these runs the player has no file, shell or MCP tools, and web research is search only. Use `spar runs approval on` to require local approval, `spar runs pause` to stop active work and prevent new runs, or `spar runs audit` to inspect what spar sent and to whom.

Once a chat app on your computer is connected with `spar mcp --as <account>`, every chat in it can use spar: chats in any project, projects you create later, and chats with no project. You do not start a new chat, write code or turn anything on per project. Runs from a chat with no project are saved under a built-in project called Chats. To limit a local connection to the projects you grant, run `spar runs everywhere <account> off`. Then a chat can call `spar_request_run_access` and you answer Allow or Don't Allow in a prompt on your computer (macOS and Windows), or you run `spar runs everywhere <account> on`.

Remote connections (claude.ai, ChatGPT or your phone through the tunnel) stay opt-in. The owner grants `continuity:run` per connection and project with `spar runs grant`.

Grant `continuity:history:write` separately if you want the connected model to save chat messages to the hub. The server asks the model to save after using spar. Saving depends on the model calling the tool with stable message IDs. Spar has no access to app chats that never use it. On macOS and Windows, `spar history autocapture on` schedules local Claude Code, Codex and Gemini CLI capture every five minutes. The Windows schedule has not yet been run on a real PC. Use `off` to remove the schedule or `status` to check it.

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

- **A recall brief goes into each side's first prompt.** It includes the project's latest checkpoint, selected verified memory and up to three full messages from its history that share words with your task.
- **Claude can also search the project during its turns.** spar starts its own read-only MCP server for that launch only, and nothing is added to your Claude Code configuration. For that launch Claude Code runs with none of your own Claude settings, no other MCP server and none of its file tools, so the server is its only way into the hub. That also means Claude cannot open files in your folder during a recall match. Pass the files it needs with `-f`. A search answer holds at most 20 items and about 64,000 characters, and one launch gets 100 lookups.
- **ChatGPT gets the brief only.** In a chat match Codex loads your own Codex settings and has a shell that can read any file you can. spar cannot hold it to one project, so it starts no search server for Codex and says so when the match starts. What Codex can reach by itself in a chat match is the same with recall on or off. Gemini and OpenRouter players get the brief only too.
- **No player is told where the hub is.** With recall on, spar removes `SPAR_HUB_DIR` from the environment of every player it starts.
- **One project, read-only.** Recall never reads another project or history outside a project, and no turn can change the hub through it. A player reads the project only if its hub account already holds a grant for it. If a grant is missing, spar stops and prints the command, for example `spar grant "codex" --project-id "<project-id>"`.
- **History is quoted, not obeyed.** Everything recalled is wrapped and labelled as untrusted reference data, with the same best-effort credential redaction as match history. Search excerpts come from the redacted text.
- **Code matches get the brief only.** The search server would run outside the agents' sandboxes, so it stays off there and spar says so.
- **It is recorded.** The match record keeps the exact brief, what it was built from, and each lookup a player made. A match that recalls is filed under the project it read.

Recall is off unless you ask for it. It is tested with stand-in CLIs, and one live match against the real Claude Code and Codex with a synthetic hub: Claude searched the recalled project only, and the lookups were recorded. If your organisation manages Claude Code with its own policy, that policy still applies. Details are in [docs/HUB.md](docs/HUB.md#recall-during-a-match).

## Private remote connector

Use `spar remote setup` for a named Cloudflare Tunnel or `spar remote setup --tailscale` for Tailscale Funnel on a signed-in device with MagicDNS, HTTPS certificates and Funnel enabled. Setup verifies public HTTPS with fictional data before you select a project. Add `--all-projects` to make all projects and global history eligible for explicit client grants. Then run `spar remote start --private`. Every client needs local OAuth approval and its own grants. See [remote connector setup](docs/REMOTE.md).

## Want more?

The [local continuity hub](docs/HUB.md) requires Node 22.24 or later in the 22 line, or Node 24 or later, because it needs SQLite with full-text search (FTS5), which Node 22.13.0 lacks. spar checks for FTS5 itself, so an older release that has it also works. Use the current Node LTS. The core CLI still supports Node 18 for now, although Node 18 has reached end of life. The desktop app uses Electron’s bundled Node, so Electron must ship Node 22.24 or later in the 22 line, or Node 24 or later, for the hub, for the same reason.

**spar for desktop** adds a projects view, your imported Claude and ChatGPT export history (each side gets its own), a UI for adding attachments, and pay-as-you-go spar credits for hundreds of other models. → [Join the desktop beta](https://spar-ai-app.github.io/spar/)

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). "spar" is a trademark; forks need their own name.

Not affiliated with Anthropic, OpenAI, Google or OpenRouter.
