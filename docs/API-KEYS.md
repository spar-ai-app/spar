# Claude API keys

Use aliases to choose which Claude API key pays for a match.

```sh
spar keys add anthropic studio
spar keys add anthropic research --from-file /path/to/private-file
spar keys list anthropic
spar keys budget anthropic@studio --amount 25 --expires 2027-01-01
spar keys budget anthropic@research --amount 25 --expires 2027-01-01
spar keys auto anthropic@studio on
spar --right anthropic:claude-haiku-5-5@research "Compare these approaches"
spar --key anthropic=studio --right anthropic:claude-haiku-5-5 "Review this plan"
```

Budget a key before using it. A date expires at midnight UTC at the start of
that day. The existing `--cap`, `--until` and `--off` syntax still works.
`spar keys budget anthropic` applies to the default key. Budget edits
preserve spend and outstanding reservations.

Aliases have 1 to 31 lowercase letters, digits or dashes and start with a letter
or digit. Aliases and secrets must be unique within Anthropic. The add command
accepts a hidden prompt, `--stdin` or `--from-file PATH`. The first key becomes
the default. New keys start with auto-pick off and need a budget.

- `spar keys rename anthropic studio workshop` changes the alias.
- `spar keys default anthropic workshop` sets the default. Selectors
  without a suffix or a run-level key use it when auto-pick is on.
- `spar keys auto anthropic@workshop on` allows automatic selection. With
  auto-pick off, name the key explicitly. If the default has auto-pick off,
  enable it or set a default with auto-pick on.
- `spar keys remove anthropic workshop` asks for confirmation in a
  terminal, blocks new reservations and deletes the secret. The ledger stays
  available for settlement. If the removed key was the default, set a new one
  explicitly.

A player keeps the key it first reserves against for the duration of the
match. Renaming it and changing the default leave outstanding charges on the
original ledger. Connector chats use the default Claude API key and its budget when auto-pick
is on. Pin any key with a player ID such as `anthropic:claude-haiku-5-5@research`.

Spar keeps the registry and per-key ledgers under `~/.spar/api-keys/` on your
computer. macOS stores new keys in Keychain, Windows uses DPAPI and other
platforms use private files with mode `0600`. Key metadata and ledgers stay
local. Spar sends the secret to Anthropic in the HTTP auth header.

When spar finds an existing `spar-anthropic-api` Keychain item or private
`~/.spar/anthropic-api-key` file, it registers it as `default` with auto-pick
enabled. The key, budget, lock and spend log stay in place and can still be
used by older versions of spar. Removing this key records its removal so spar
does not register it again.

## Local players in chat apps

Local players draft; they never review.

For a local-only plan, try `spar plan --players local:qwen --json "Draft a note"`. For one answer, use `spar --left local:qwen --turns 1 "Draft a note"`. With only local players, Spar skips cloud always-players and web search, makes no cloud model calls and sends any recall brief only to the local model. The local hub keeps the prompts and replies after credential redaction, model names, completion IDs, token counts and timing for `spar history`. These runs stay out of cloud sync. Add a cloud player and the usual sync rules apply.

A local player such as Qwen (`spar keys add local qwen --url ...`) costs `$0` and needs no spending budget. Chat apps can pick it by name: ask for "Qwen" and the app passes `qwen` or `local:qwen`. It is listed with the other players. Name it to use it. With `spar keys auto local@qwen on` (off by default) spar may also pick it for a private, local or offline request, to join as a free player, or to stand in when a subscription player is capped, unavailable or signed out. It never replaces two healthy subscription players, and a plan names each local player it left out and why (for example `skipped: Qwen, auto-pick is off`). Its address and key stay on your computer and are never shown to a chat app. If the PC is off or asleep, the app is told to start it or pick another player. See [Ask a local player from a chat app](REMOTE.md#ask-a-local-player-from-a-chat-app).

### Renaming a local player

After `spar keys rename local glimmer daywalker`, the old name still works: `glimmer` and `local:glimmer` reach `daywalker` wherever you name a player. Key commands (`keys set`, `set-url`, `auto`, `rename`, `remove`, `default`) need the current name. If you give the old name to another player, it moves to that player. Removing a key ends its old names. Paid keys keep no old names.

### What your server sees

Every request to a local player carries `User-Agent: spar/<version> (chat|code|connector)`: `code` for the local player in a `--code` match, `connector` for chat apps through `spar mcp` or remote access, and `chat` for everything else in the terminal. A check shared for 30 seconds carries the label of whoever started it. Each turn of a recorded match or run also carries `X-Spar-Session: <match or run id>`. With `--no-history` there is no saved id, so that header is left out. Neither header holds a task, project, account, host name or key name.

### Time per local turn

Choose a whole number from 1 to 120 minutes. New and existing keys default to 15 minutes. Use `spar keys list local` to see each limit. Change context and minute limits together with one `spar keys set local@<alias>` command using `--context`, `--max-minutes` and `--max-think-minutes` in any order.

```
spar keys add local qwen --url http://127.0.0.1:8080 --max-minutes 30
spar keys set local@qwen --max-minutes 45
spar keys set local@qwen --context 131072 --max-minutes 30 --max-think-minutes 12
```

Before the answer starts, spar shows estimated thinking tokens and elapsed time. The thinking limit defaults to 40% of the turn, rounded up to at least two minutes. Use `--max-think-minutes` when adding a key or run `spar keys set local@qwen --max-think-minutes 8` (1 to the turn limit).

In the terminal, `--left-effort` and `--right-effort` work for a local player (`low`, `medium`, `high`, `xhigh` or `max`). Without the flag, chat sends no level. Chat apps use the server's own level. A server may ignore the field without saying so.

The timer starts after the local slot opens. Waiting for the slot or a busy server has a separate limit: the turn limit plus one minute, at least 10 minutes, and it starts again when the line in front moves. The first response bytes must arrive within five minutes or the total limit, whichever is shorter. After that, a gap of two minutes stops the reply. A timeout names the limit and estimates the prompt and reply sizes.

`spar players list` shows each local player's state (ready, busy with who is writing or waiting, answers slowly, may be stuck, or unavailable) and its largest input. Two turns in a row without any answer mark a local player as maybe stuck. Spar then leaves it out of its own choice for 10 minutes, longer each time up to an hour. A player you name is still asked, and the first answered turn clears it.

Before sending, spar divides the UTF-8 bytes of the messages by three and rounds up to estimate tokens. It adds time for a 256 token reply. Successful turns smooth output speeds and prompt speeds (server timings for at least 256 prompt tokens) in a private file per endpoint under `~/.spar/api-keys/local-slots`. Until measured, spar assumes 20 prompt tokens and 8 output tokens per second and labels the time “estimated”.

If the prompt looks too slow, spar warns you and still runs a player you named. For example, a 21k token prompt may take about 19 minutes on the initial estimate. Raise the limit or pick another player. When spar chooses the players, it skips a slow one and tells you why.
