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

A local player such as Qwen (`spar keys add local qwen --url ...`) costs `$0` and has no budget. Chat apps can pick it by name: ask for "Qwen" and the app passes `qwen` or `local:qwen`. It is listed with the other players. Name it to use it. With `spar keys auto local@qwen on` (off by default) spar may also pick it for a private, local or offline request, to join as a free player, or to stand in when a subscription player is capped, unavailable or signed out. It never replaces two healthy subscription players, and a plan names each local player it left out and why (for example `skipped: Qwen, auto-pick is off`). Its address and key stay on your computer and are never shown to a chat app. If the PC is off or asleep, the app is told to start it or pick another player. See [Ask a local player from a chat app](REMOTE.md#ask-a-local-player-from-a-chat-app).
