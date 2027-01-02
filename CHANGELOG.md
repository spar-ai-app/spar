# Changelog

## Unreleased

- Remote reads let other requests run between warm-up queries. Another program writing to the hub can now keep working during the final 250 ms access check. Only that check decides whether the app gets the answer.

- Health and enterprise context report totals, held flags, source states and dates at the snapshot time shown in `as_of`. Remote checks verify access and named items without recounting history. A local-only release cannot authorize a remote overview title. If an import invalidates a private title before delivery, the app gets “Access changed” instead. A web sync status change alone triggers one retry. A verification timeout returns no data.

- Add `--messages-only` to `spar history release` for a chat, source or account to share messages while keeping held attachments and checkpoints private. As with a normal release, approval applies only to this computer.

- Remote history reads work without SQLite statement iteration or the optional activity index. Oversized pages, busy databases and read timeouts now give distinct replies.

- Use `spar doctor --brief` for owner health, `spar_health` for app freshness and `spar_enterprise_context` for a scoped summary of projects, notes and recent chats.

- Connected apps now recheck the messages behind chat dates and the owner’s current project selection before replying. The time limit includes lock waits. A busy bridge tells the app when to retry.

- Slow history reads no longer block other requests from connected apps. Two reads can run alongside a history search. A search has 10 seconds and other reads 25, including time in line. Spar checks access again before replying and retries once if returned content changes. New messages and unrelated writes no longer interrupt a read.

- Release on arrival keeps withdrawals held and checks the original source after a rename. Web sync verifies the open file. Failed upgrades now stop the write and preserve queued messages for retry.

- Listing chats from a chat app on a large history now takes seconds. One very long chat could keep the phone and web connection busy for minutes, and every other request then failed. The list now looks at messages in detail only for as many chats as the page needs. `total` is null when counting all of them would take too long; `has_more` is always right.
- A chat app that opens a new session for each tool call no longer uses up the rate limit with its session messages: these have their own limit of 300 a minute, tool calls keep 60. A refusal says how long to wait (`Retry-After`), in words the app can show, and is recorded in the audit.
- When the phone and web connection stays busy, the app is told "spar is busy. Try again in a few seconds." instead of an internal error.
- A paused chat sync is reported again when the sync's state file is larger than 256 KB. Before, spar skipped such a file without a word.
- An automatic run leaves out a player whose current reading says that its plan limit is used up, Gemini included. A fast turn with a long prompt gets up to 180 seconds.
- New: `spar --solo <player> --json` writes one line of JSON to stdout: the answer, the player, the model it reported, whether the answer is complete and, if not, the cause. The exit codes stay the same. It does not go together with `--stream`.
- When you cancel a confined player and its user cannot be stopped either, the run still counts as cancelled, with a note about the retired user. Before, it was reported as a failed run.
- When a test list for a code match is cut short, the note to the players now says which limit was reached.
- When the computer's date program fails once, spar does not start it again for every reset time.
- spar also plays on Linux systems that have no name for the current user, such as some containers.
- ChatGPT images work again with Codex 0.180, in the terminal, in chat apps and on the phone. Codex now names the image step differently, and spar was throwing the finished image away. Commands, file changes, web searches and other tools in an image turn are still refused, and on your own computer the message names which kind Codex reported.
- When Claude is renewing a subscription sign-in, spar waits once, for one to two minutes, and then asks once more, in the terminal and in chat app and phone runs. Before, it said that the model could not be checked. The waiting is shown, player lists say that the sign-in is being renewed, and in a fast run, where all players answer at the same time, the other players start without waiting. An API-key sign-in is not waited for, and nothing is asked again if the turn had already begun.
- A copy that another computer masked by other rules no longer replaces the fuller title, project instructions, checkpoint or memory note here, and a key that is hidden here is not brought back by a computer that still has it. Other edits, including shorter text, still arrive.
- New: `spar history standing on <source>` releases new and edited messages of that source when they arrive, so every player and app with access to the chat can read them. It is off for every source, and only you can switch it on, at a terminal. The web sync can release its own ChatGPT, Claude and Gemini messages even when labelled as exports. Renaming a chat preserves releases under the same enabled source. Attachments, older held messages, separate exports and messages from another computer stay held. After a sync from another computer, your next message in that chat may still wait for your release, even if nothing changed.
- When a turn is given up or stopped while it waits in spar's line for a local player, spar says that another order on this computer is using that player and how long it waited, and the match record keeps the sentence.
- The line for a local player now has an order: requests of people and chats first, then a factory, then feeder jobs. A script sets SPAR_QUEUE_CLASS to factory or feeder for its own terminal matches. A running turn is never cut off, and an order that waited five minutes counts like a person's.
- `spar players list --json` has `paid_overage` for each Claude account: whether paid overage is on, its amount and what was spent, or null when unknown.
- A run on a very large history starts with its recall again. Before, the brief copied all released messages first and could run out of time, so the players started without it.
- Sync between computers now reads which chats, notes and checkpoints it already knows from indexes instead of from the full rows.
- Searching a history with more than 100,000 released messages no longer copies all of them first. A search by words goes through the matches from the best one down until the page is full.
- On a private or runs-only phone and web connection, the run tools now say when the hub is busy or has an internal error, instead of answering that access is missing. An access refusal is answered as before.
- A chat app or terminal request that spar refuses because it seems to hold a secret now names the line and the kind, never the value.
- When spar replaces a possible secret in a run with `[redacted]`, the run now says in which turn and on which lines.
- Cancelled plans no longer count toward the limit of waiting plans and cannot be started. A preview names the players that are busy.
- Up to eight chat app requests can ask for memory at the same moment: one search runs and the others wait their turn. A phone or web plan now waits up to five seconds while another program writes to the hub.
- OpenRouter prices are read again after ten minutes, and an empty or broken price list no longer replaces the last known prices. Terminal matches record which stored API key paid for a turn.
- The weekly Claude stop now holds when spar cannot save a usage reading: the same match or run remembers it. A `weekly-cap` file that cannot be read now stops Claude with a message that says so, instead of using 80%. A player that must be stopped is now stopped before spar waits to save its usage.
- `spar sync signin`, `spar grant`, `spar history import` and `spar history match` no longer fail when another spar process, such as a history capture, locks the hub for some seconds. They say which lock they wait for, and each wait lasts up to two minutes. `spar sync signin` does this before it starts spar-app. A lock that begins after that is retried, but spar-app does not show it.
- Busy or slow local players are no longer called unreachable: health checks get one more try, and a server that takes the connection without answering in time counts as slow instead of unavailable.
- A local player whose turns get no answer is shown as maybe stuck and skipped when spar chooses, and turns wait in line longer while the line in front moves.
- Local players always get a token limit, and spar stops a local answer or thought that only repeats the same short piece.
- `spar players list` and `--json` now show busy, waiting, largest input, when a usage limit ends (`limited_until`), and Gemini's separate sign-in for chat app and phone runs.
- `astra` now means the model `gpt-6.3-astra` on your ChatGPT subscription, in chat apps and in the terminal, also with a profile (`astra@work`) and as `codex:astra`. A local player you already named `astra` keeps the name, also after a rename, so its text stays on your computer.
- When spar cannot give a budget lock back, it tries again, and the next call of the same program removes the lock. Before, one short disk error could block every paid call until the program ended.
- New: `spar players list --json` gives the player list as one JSON object for other programs. It holds no paths, addresses, keys or raw error text, and a player that cannot be checked is one row with a reason.
- A second `spar stop` while a `spar stop --clear` waits for its answer is no longer lost. When spar cannot be sure of that, it says so and asks you to run it again.
- A failed player turn in a chat app run now keeps its reason, and a failed run of a confined Mac player keeps it even when stopping the player fails too.
- Confined Mac players: words of a player whose turn ended well are no longer taken for a refusal of the launcher, and an address without a public IP is named.
- On a Mac, spar now recognises a restart by the system's own mark, so an ended match no longer looks active and a running one does not look ended.
- Players in code matches no longer get the session token of Claude Code from your environment.
- When a paid Claude API call could not be sent, its reservation goes back into the budget.
- Codex usage is found when another session file comes first or holds no events of the turn.
- A `--key` that no player uses is refused instead of ignored, a negative OpenRouter cost counts as unknown, and a damaged usage file is named with the way to repair it.
- A computer that cannot run code matches says so before a local player is asked.
- `spar remote stop` waits up to ten seconds for the listener to end.
- Windows: spar stops programs with the system's own `taskkill`, tries again when a file or lock is held for a moment, and says plainly when Windows refuses access to the budget folder.
- API players no longer need the price of their longest possible answer in the budget ($5.12 for Fable). When less is left, the answer may be as long as what is left pays for, spar says how many tokens that was, and only a turn with less than 4,000 output tokens is refused. This covers Claude, OpenAI and Gemini API budgets and the OpenRouter key limit, in the terminal and in connector, phone and web runs. No budget or limit is raised.
- New: `spar mailbox` lets the chats of different projects leave each other small messages in the hub. A chat proves its role with a key file or its connected account, a message stays until its receiver confirms it, and it never starts anything.
- spar now finds the Gemini sign-in under the new file name of agy 1.6. On Windows it also keeps working after agy ran a command in its sandbox, which leaves a pass-through entry on spar's folder.
- Players that spar starts no longer inherit tokens, secrets and passwords from your environment (names ending in `_TOKEN`, `_SECRET`, `_PASSWORD` and similar), nor SSH, editor, pager and diff commands set there for Git. A player keeps only the variables of its own sign-in, and in a code match refresh, gateway and cloud tokens are left out as well.
- `spar runs` and `spar remote` now refuse changes when run with the mark that spar gives to every player it starts (`SPAR_PLAYER`). `spar runs status` and `audit`, `spar remote status` and `clients`, and showing a setting still work. This prevents mistakes. It does not stop a player that removes the mark.
- Saved text now also hides chat bot tokens, keys set in PowerShell (`$env:NAME = ...`), values named `bearer`, keys made of parts with slashes, and a private key that was cut off after its first line.
- A usage reading without a reset time now ends after seven days instead of counting for ever.
- An OpenRouter address that redirects from https to an address without it is refused.
- When a new sign-in for the phone and web connector cannot be saved, its account is no longer left behind, and a refused one is recorded with the method it asked for.
- Changing the computer's clock no longer makes a running match look ended.
- When `spar stop --clear` cannot remove the stop, the record says so, or spar tells you when even that cannot be written.
- Codex in a code match now refuses a working folder that is a link or lies outside the repository.
- Safety check messages now tell a first check from one after an update, and a check that is still running from one that stopped.
- With web search on, `spar plan` now tells the planner that local players cannot search the web.
- The private copy that a connector worker runs from now includes linked files and folders inside the install. When a link leads outside, the worker runs from the install itself, as when no copy can be made.
- The setup command for confined Mac players is only shown when spar runs from a clone of its own repository.
- A Git `safe.directory` whose path has an `@` now reaches the players too.
- Chat sync notices no longer appear twice, and accounts with the same text each keep their own.
- After an ordinary Claude error in a continued chat, spar no longer takes it for a lost session.
- The phone and web connector now also records "service unavailable" answers without a known reason, and marks those whose connection had already closed.
- An OpenRouter base address with a query or a fragment is refused with a clear message.
- On a Mac, confined Codex from the ChatGPT app is now copied together with its whole app, so macOS no longer kills the copy at launch.
- `spar players list` and suggestions of other working players now check all local players at the same time, so waits for unreachable ones no longer add up.
- spar no longer clears away a lock takeover by its age when the takeover names a process that is still running.
- The OpenRouter cost after a match now says how many turns reported no cost, and includes reported costs from turns that broke off or returned an empty reply.
- `spar stop` now also ends a model check that `spar plan` is running.
- `spar players weekly-cap` now refuses a change when it is run with the mark that spar gives to every player it starts (`SPAR_PLAYER`). This prevents mistakes. It does not stop a player that removes the mark.
- spar now also removes the temporary Codex folders, with their sign-in copies, that stopped safety checks leave behind, once everything in them is over a day old.
- Waiting for another spar to finish saving a file now ends after the set time, even when a busy computer makes each retry slow.
- An OpenRouter reply that ends without saying it finished now comes with a warning that it may be incomplete.
- A "locked" error now names the budget or lock that is held, instead of always naming the Claude API budget.
- `fable` now means Claude Fable 5.2 on your Claude subscription, in chat apps and in the terminal, on the account with more room. With no room spar says so, with each reset time, and never switches to the paid API player on its own. Name `anthropic:claude-fable-5-2` in full to pay for it. Automatic picks are unchanged. `spar runs always-player` now refuses the plain name and takes the paid player only by its full name. `spar_list_players` shows each Claude account's Fable week.
- An empty history search or run list now says when the connection may read no project, and `spar_list_runs` shows the runs the connection started.
- `spar hub sync join` and `pair` now wait up to 30 minutes for each Dropbox file instead of 5, say which file they wait for, and `pair` refuses an expired request at once. Keys pressed before the fingerprint prompt no longer answer it, and an empty answer asks again. Update spar on both devices.
- Claude usage windows with names spar does not know no longer hide one another. Before, only one of them was kept, so a fuller one could disappear.
- `spar plan`: an avoid with a model, such as `claude:opus`, now also leaves out a player whose default model spar does not know. Name a model in `--players` to use it.
- `spar plan` now picks another planner when the model check shows a usage limit, instead of failing. A planner named with `--planner` is refused with its limit.
- `spar plan` now gives pieces to an OpenAI API player named in `--players`: research, writing and review, always paid. Before, it got none.
- `spar help` and `spar version` no longer start a match, and a lone word such as `login` or `update` stops with a hint. To ask it anyway, use `spar -- <word>`.
- Ctrl+C in the moment a match ends is no longer lost: spar exits with 130.
- On a Node whose SQLite has no full-text search, such as 22.13.0, the hub now stops before writing anything and says which Node to install, instead of failing with `no such module: fts5`.
- After a Codex update, or a changed ChatGPT (Codex) or Claude recipe, spar starts the safety check by itself when a chat app or bridge starts, or at the next request, and says so. The first check on a computer is still `spar runs probe`.
- The lock trace now names the failed step of a Windows permission check.
- An overlong prompt is now named as such instead of as an expired sign-in.
- A code match stops before the next player when a turn's diff is over 300 KB, and names the folders with the most files.
- While an update cannot start, the running connector keeps working with its own files, searches included. Restart each app and `spar remote start` once to get this.
- spar no longer sits silent before the first turn: after about 3 seconds it says what it waits for and, where known, which process is in the way, except while another code match is registering. Piped input that stays open with no new data for 30 minutes now ends with exit code 2 and nothing sent, where spar used to wait forever.
- A renamed local player still answers to its old name, in the terminal and from chat apps. Bare local names now work in the terminal too.
- Requests to a local player now say which spar surface sent them (`User-Agent`), and each turn of a saved match or run carries its id (`X-Spar-Session`).
- A local player that writes code is now asked for `medium` effort, and one step higher for its second try if its first diff was rejected. `--left-effort` and `--right-effort` now reach local players in the terminal. A server that refuses the level is asked once more without it.
- Local writers in code matches now answer with edit blocks (old lines and new lines), and Git builds the diff from them. One fenced diff still works, for example to delete a file. See docs/CODE.md.
- `--test-command` can be given several times, flags included. Before, only the last one counted. Both players are now told which exact lines Claude may run.
- On macOS and Linux, a turn that ends or is stopped now also ends programs it left running in the background.
- A match with web on no longer stops at ChatGPT's turn with "Codex reported no web_search items". Current ChatGPT models can search only through a Codex part that spar keeps off for safety, on every system. ChatGPT now plays that turn without web search and says so. Other players still search.
- On Windows, `spar runs probe codex` and ChatGPT in runs started from a chat no longer need Developer Mode or admin rights. When Windows refuses the link to your Codex sign-in, spar uses a private copy for that turn, saves a refreshed sign-in and deletes the copy.
- Ctrl+C during such a turn, also in `spar runs probe codex`, now stops Codex, saves a refreshed sign-in and deletes the private copy.
- An app that starts the desktop connector (`spar mcp`) right after an update now connects and lists its tools within seconds, also while your history is still being upgraded. Tool calls made meanwhile answer that spar is upgrading, and are not run later.
- New `--no-tools` for chat matches and `--solo`: conversation only, with no file, shell, connector or SPAR tools. A player that cannot be held to it is refused before anything is sent. Gemini may still search the web. `spar_plan_run`, `spar_run` and `spar_consult` take `tools: false`. Claude Code, Codex and Gemini need a lockdown pass for the installed version (`spar runs probe claude`, `codex` or `gemini`). The first other tool call ends the player at once, and no text from Codex or Gemini leaves spar until the turn has ended clean.
- Grok is refused with `--no-tools` and `tools: false`, before any sign-in, safety pass or weekly limit is looked at.
- A running `spar remote start` picks up an update whole: the new sign-in handler loads every file it needs from the new install, and says why if it cannot. An update that needs a long data upgrade is let finish, and a new version that did not start is tried again by itself.
- A remote connector that is already running needs one restart to get this, because the old handling is in its running process.
- The desktop connector (`spar mcp`) no longer stops a new version in the middle of a data upgrade. The running one answers meanwhile, a new version that did not start is tried again by itself, and a replaced one that still owns a run is left to finish it. Restart each app that is already running once to get this.
- On Windows, stopping a match now waits for every process of the turn to end before spar puts files back.
- On Windows, `spar history import` could refuse a file although it was fine.
- Background history sync no longer stops with "database is locked" when another spar program opens or closes the hub at that moment.
- Gemini code turns no longer fail at start with agy 1.6.3. In the version before, every one failed with "Eligibility check failed ... EOF" because spar refused the Encrypted Client Hello extension that agy sends. The failure was closed and nothing leaked. spar now accepts it for Gemini only, so it checks only the clear outer server name there. It also allows a fourth Google host, `www.googleapis.com`, where agy checks your account. That host serves Google Drive and other upload services too: see the README for the added risk. Run `spar runs probe gemini-code` again.
- A slow history or memory search no longer blocks other phone, web or desktop requests: it runs apart, stops after 10 seconds and says to narrow the search. Search results give a total only when every hit fits, and say when there are more.
- On Windows, saving usage or spending no longer fails when another spar process reads the file at that moment.
- When the record of your paid extra usage is missing, for example because `overage.json` was removed, nothing is left and no paid turn starts until you allow a new total. Before, it became a new $5.
- A Gemini code turn no longer gets your proxy settings under npm's names, such as `npm_config_https_proxy`, when npm started spar.
- Desktop connector replies escape terminal controls while keeping the original values.
- Remote worker messages and tool diagnostics filter terminal controls.
- Live steps stop at 110 columns and long Gemini commands keep emoji whole.
- Match notices and errors fit narrow terminals. Report commands and proposed diffs are never cut or broken into separate lines.
- The report shows no commands to copy when the folder or a branch name has a control character.
- Text from a model, tool or file can no longer forge or hide terminal output with escape codes or carriage returns.
- A local player name with DEL or a C1 control character is refused.
- A very long local player name is cut in the banner, turn card and score lines.
- Long step lines are cut to the terminal. Pipes and logs keep live step lines whole, and long names and steps in cards continue on the next line.
- Chinese, Japanese, Korean and emoji text is cut by its width, never through a character.
- The banner, turn card, score and step lines fit terminals narrower than 110 columns.
- `spar hub sync now` and `spar hub sync compact` exit with code 2 when a recorded sync key could not be removed.
- Saving an app chat now counts messages that reuse an ID for different text (`same_id_different_text`) instead of only saving fewer.
- `spar remote doctor` no longer calls public HTTPS ready when the host answers with an error page.
- Commit messages and later findings also redact home paths written with `..` and Windows network share paths.
- OpenAI API and Gemini API replies that end without a finish reason now carry a warning, and a request that times out before then is an error.
- Gemini CLI chat capture puts a blank line where an image or file was between two parts of a message.
- Match registration handles missing read permission and unavailable system uptime, and drops records known to predate boot. A clock change does not drop a running match.
- Two code matches started together in one folder no longer both refuse.
- `spar keys set` and `spar keys set-url` give the usage line for an invalid local key alias.
- `spar budget` shows large dollar amounts exactly and refuses dates that do not exist.
- Two lockdown probes finishing together no longer overwrite each other's results.
- The connection error log separates partial lines and reports a failed write if it cannot lock the log.
- On Windows, a sync worker notices a deleted or damaged sync key file instead of using its cached key.
- Device pairing now stops on both sides after a wrong fingerprint or Ctrl C, even during a prompt, and grants only after the joining device confirms. Update both devices before pairing: a current device refuses an older one at once and says to update.
- On Windows, stopping a turn also stops the first-time build of the connector process guard.
- When the terminal closes while spar is writing to it, spar saves the match, stops the players and puts a scoped code turn back, even if the write fails before the hangup signal arrives. This covers macOS and Linux. Windows ends a program itself when its console closes, and that is unchanged.
- The first open after this update no longer reads every saved message once for each match, which on a large history could take hours. Another spar that opens the history meanwhile says that it is waiting, or that spar is updating its data, in place of `database is locked`.
- A solo answer from Codex or Gemini counts as complete only when the player reports the end of its turn. Text without that end is kept, with exit code 43 and the cause `cut_off`.
- Solo connector runs also keep the text a player wrote before it failed or its connection broke.
- A Codex turn that is stopped keeps the newest text, also when that message was not finished. A failed Claude turn keeps the text it wrote, never the text of the error.
- A Gemini result that names no status no longer counts as a complete solo answer in connector runs.
- With `spar --solo` the whole text is the question, also when it is a command word or close to one.
- `spar plan` no longer checks the model of a player that does not plan, also when players share an account or `--prefer` names a model. A match checks it when it starts.
- A usage limit found by the model check gives exit code 40 with `--solo` and the cause `limit` in solo connector runs, with the time it ends when the player reports one.
- Without `--stream`, `spar --solo` prints text from before a failure only when no other try follows.
- A connector run of one local player keeps the part of an answer that came before the length limit.
- A Codex turn that fails with the error code for a usage limit gives exit code 40 with `--solo`, and the cause `limit` in solo connector runs.
- A local server that refuses its key is no longer reported as unreachable, and an API key removed after planning is reported as a missing key and not as a budget problem.
- `spar --solo` has one exit code per cause (40 to 44, see the README), and solo connector runs and refusals give the same causes in `cause`.
- `--solo --no-history` also keeps the player's own session off, or refuses before anything is sent.
- A solo answer that Claude ends without reporting the end of its turn counts as not complete. Without `--stream`, text from before a failure is printed too.
- Text a solo player repeats after using a tool is no longer dropped.
- A solo connector run that is not complete keeps its cost and the player's warnings.
- With one Claude account at its weekly limit, other players are checked only when the default Claude has to be replaced.
- Saved solo streams include the final newline printed on stdout.
- Short connector relays skip idle accounts even when a weekly cap is set.
- Solo connector runs report empty and partial replies as failures.
- Solo turns report Claude errors and OpenRouter filtering or disconnection as failures.
- Solo Claude API turns stop at the first output limit without paying for a continuation.
- A player that gets no turn no longer stops a match or a connector relay with its sign-in, limit, model, version or missing program. One line says it was not checked.
- `spar plan` checks the model of the planner only.
- `spar --solo <player[:model]>` asks one player alone, with exit code 0 only for a complete answer. The record says nobody checked it.
- `--solo --stream` prints the answer to stdout as it comes, and nothing else. On macOS and Linux, closing the pipe stops even a silent player (on Linux this needs `python3`; without it spar says so and notices at the next write).
- `spar_run` and `spar_plan_run` take `solo: true` with one named player.
- `spar runs keep <days>` removes connector runs that ended longer ago, in the background and at most once a day. The default stays forever, and `spar runs status` shows the setting. Nothing is cleaned up while hub sync with another computer is set up.
- A code match started in a subfolder runs Claude where the test command was found, so the command works there. Without a Claude player that edits the folder, the match says that `--test-command` is not used.
- In a code match Claude can run a test file from an earlier turn on its own, not only files that were there at the start. A `--test-command` over 200 characters is refused.
- In a code match Claude can run the project's own test command, such as `python3 -m unittest` or one Node test file. spar finds it in the project files, or you name it with `--test-command`. If there is none, the match says so at the start and tells the players.
- An npm setting that only names a token, such as a header name or `${NPM_TOKEN}`, is no longer refused as a key. Known limit: a chat task that holds an example such as `Bearer YOUR_TOKEN_HERE` is still refused like a key, and saved history hides it.
- A model check that fails now says when the plan limit is used up (with the window and reset), when a sign-in is needed, or when the hub is busy.
- Usage resets show how long it is until then, and the clock time follows the computer's own time zone rules on macOS and Linux (elsewhere it names the UTC offset).
- Chat sync last-run times follow the same clock rules.
- The daily image limit shows how long until it resets.
- Connector run pauses show how long until the next start is allowed.
- API budget balances show local expiry times and how long remains.
- When the terminal closes while spar is writing to it, spar saves the match, stops the players and puts a scoped code turn back, even if the write fails before the hangup signal arrives. This covers macOS and Linux. Windows ends a program itself when its console closes, and that is unchanged.
- Reading one player, turn or event now shows the same `next_offset` on the reply and the response, and remote chats drop oversized model and key labels to keep replies readable.
- During a code match the `agy usage` reads and the reviewer's version check run without the project's folders on PATH, and usage reads without loader variables.
- A local player's draft with a named reviewer is no longer refused as a player that cannot edit files.
- A code match started outside a git repository is refused before any program runs.
- A sync that could not release its lease on a busy hub no longer blocks the next sync in the same process.
- The lock trace tool names the writer that failed and gives a safe reason when the error has no code.
- An empty `safe.directory` setting, which clears the trusted folder list, now reaches Git in player runs.
- The lock trace tool on Windows refuses a copy that a program still has open.
- Claude, Codex and Gemini installed in `~/.local/bin` are found even when the app that started spar gives it a short PATH. A code match uses that folder, like every other one, only when the players cannot write to it.
- An old interrupted match without a saved status now syncs as interrupted, as history lists show it.
- Refusing a local player for code now says what to do instead, and the draft-only line says it never reviews.
- Saved history also masks a short password that starts with a dash, such as `--pw=-x`.
- Before a code match, spar notes files Git does not track, including ignored keys, notes and installed packages. If a player changes an ignore rule, stages one by force or moves it, spar refuses to commit it and leaves the file in place. If a player makes its own commit containing one, spar detects it and stops the match. The commit stays in the branch history even if a later commit removes the file. The report warns against merging or pushing that branch. The terminal names the files. Saved warnings and chat apps show only the count. A refused turn produces no file artifacts. If the check of the commits does not finish, history gets no files and the report warns against merging instead of showing the merge command. A local player's draft is checked before a reviewer sees it. Filter errors also omit file names from saved history. As before, visible untracked files require `--allow-dirty`, which commits them first as your own changes. An unreadable folder stops the match before it starts.
- If a check fails after a turn is committed, spar still records the commit and says that the change is saved. If a reviewed local diff did not reach the branch, spar puts its files back, except files that somebody else's commit changed too.
- When Git fails during a code match, the terminal shows a short reason and then what Git said. Saved history and chat apps get only the short reason.
- Copy detection is limited. spar compares up to 20,000 files and 1 GB in total, starting with private looking names such as `.env` and keys. Files too large for the remaining space are skipped. Exact copies can be recognized even when Git changes CRLF to LF. Installed packages and blank files are excluded. In build folders only private looking names count. Ordinary licence files and short one-line index files are excluded. Text shared by several compared files counts if any of them looks private. Content already tracked by Git is excluded. Edited copies can be missed. If an unreadable original disappears or changes, spar treats a file of the same size as a possible copy.
- A used-up Claude plan limit counts for every profile on the same subscription, and also when spar cannot read the sign-in. If Claude resets the limit early, a reading that shows it ends the block, and `spar players overage claude clear` drops it by hand. Players cannot run that or allow paid extra usage. When the check of Claude Code before a paid turn fails or takes too long, spar says so.
- A used-up Claude plan limit counts until it resets, also after 2 hours, after a clock fault and in the next match when history is off, so no turn starts on paid extra usage unnoticed. `--no-history` therefore saves that the limit is used up, and nothing else about usage. Paid turns need a Claude Code with `--max-budget-usd`. `spar players overage claude on` repairs a damaged spending record.
- A crash while spar saves usage no longer blocks every later save, and a usage reading dated in the future, from a clock that ran ahead, counts as out of date and gives way to the next one.
- Paid extra usage for Claude has a dollar limit. `spar players overage claude on` allows $5 in total, `--amount` sets another amount. Every Claude turn on extra usage, from the terminal, a chat app or a phone, counts against it, also with `--no-history`, and spar stops that player when it is used. The money set aside for a turn that was interrupted counts as spent until you set a new amount. The amount belongs to the verified subscription, and all its profiles share it. A missing or zero cost on a paid turn counts as the full amount set aside. A turn that is running when the plan limit runs out is stopped at once, what it wrote is kept, and the match or run ends, also when money is left. If such a turn reports no cost, the whole amount counts as spent, whichever of several turns ends first. `spar usage` and player lists show what is left. If you switched extra usage on in an earlier version, switch it on again: that version did not save for which subscription it was.
- `--no-history` also covers the model check before a match: its usage reading is used for the match and not saved.
- Two Claude subscriptions used through one player never mix: limits, paid extra usage, blocks and reading times stay with the account they came from, in whatever order the readings arrive.
- `--keep-keys` works for code matches only. A chat match that should use API keys from your shell needs `--use-api-keys`, so a subscription match never turns into a paid one by accident.
- The budget ledger reads the time after it gets its lock, so a call that waited past its deadline is refused.
- A budget scope that is over one of its caps refuses every new call, also when the call names only other units.
- Gemini code turns on macOS reach only Gemini's model service and Google sign-in, not your local network, this Mac or other sites. spar checks the name and address of each connection, not the requests inside it. The commands and tests they run have no network. An `agy` on your PATH that is a script is refused: put the real program first. Run `spar runs probe gemini-code` once before the next Gemini code match, because earlier passes no longer count.
- A spar process that was killed while saving a refreshed Gemini sign-in no longer blocks the next one. Before, the lock stayed for 30 minutes, or for good. A process suspended while it takes that lock no longer ends up sharing it.
- A Gemini code turn whose local proxy stopped always fails now, even when `agy` still exited normally with an answer.
- An app reads a saved app chat only if the same account saved it on this computer and still holds it. Renaming accounts no longer matters. If this hub ever used sync, the upgrade hides all earlier app chats from players and apps. You still see them. The terminal says once how many there are, and `spar history release --account=<account>` releases all of one account after showing the count and asking. When an app goes on with a hidden chat, spar saves the new messages as a new conversation. This includes a chat that came from an import file.
- `spar history release --account=<account>` counts and names the files it releases, also when only files wait. `spar runs audit` shows the ID of the account.
- A match that an older spar is still running while you upgrade is not proven to have run on this computer. Players see its replies and a short header; you see everything.
- Players and connected apps get the full record of a match only if it ran on this computer and is fully released. For every other match (imported, synced, partly held or unknown) they see released replies and a short header without any text from the record. Some older matches may now show this short form; you still see everything.
- Reaping a dead run in a player process no longer saves that player's partial view over the match.
- A rebuilt match no longer counts attached files as turns or takes its dates and model from them.
- When another computer changes the players, models, times or outcome of a synced match, the match is held again until you release it.
- `spar runs audit` shows whether each release was for a chat, a source or a checkpoint. A checkpoint release no longer logs its ID as a chat ID.
- The history release question says conversation when you select a chat that has a checkpoint with the same ID.
- A match no longer returns the text of an attached file as a reply to players or connected apps. Players also no longer read the raw turns that an import file carried; they see the released replies.
- Saving a running match no longer releases a row that a paired computer put in one of its message slots.
- Remote memory, held counts, chat labels and parent links leave out released old match files. Players see replies with equal times in their order inside a segment.
- Suggested `spar history show` and `spar history release` commands work with chat IDs starting with a dash. Remote checkpoint references leave out released old match files, and players see `history show` segments in date order.
- Checkpoint hints work with IDs starting with a dash. Imported ChatGPT, Claude and Gemini web messages keep their web source for counts and releases. Only the exact web name of the same provider or a file named `websync.jsonl` counts as web; other paths containing `websync` or `-web` count as `export`.
- Upgraded history keeps capture and sync labels, `spar history show --checkpoint=<id>` and `spar history release --checkpoint=<id>` select only the checkpoint, and `spar runs audit` shows file and checkpoint counts for new releases.
- History uses readable messages for segment dates, models and mixed match details. Moving, deleting or editing a file during confirmation keeps its held message and files pending. A synced edit preserves the task and can update only the branch decision and revision on the original computer.
- The app that started a run can read its local-only replies by run ID, including older saves. Synced copies require archive access. A matching run ID gives no access to a match owned by another account. Run lists still show only synced archives. Held replies stay hidden. Remote history and cloud sync still exclude local-only messages. Edits from another computer preserve the original host and local outcome details.
- Matches with files keep their turns and live progress on remote devices while file copies stay local. Sync uses the creation date when all messages are local-only. An outcome edited on another computer preserves the original models, dates and turn count. Only the owner can remove an account.
- Remote history and synced run results leave out local-only replies, their models and their effect on dates and totals. Remote checkpoint file lists keep file names and web links without local folders. History release asks for another confirmation if the project or its readers change. Moving a conversation keeps existing approvals.
- Held turns stay out of recall models and totals. Player lists and resume use readable activity. History release names each file it can make readable, including files held after a message edit. If a file arrives during confirmation, its held message stays held. Project resume can use an approved project checkpoint when the chat checkpoint is held.
- Local resume respects the cross-account switch for linked chats. Incomplete active paths return all readable messages. History status counts files held after message edits.
- Recall and chat apps now mask saved text as strictly as imported history: short passwords no longer reach players through memory, older chats, checkpoints, titles, project names or project files attached to a run, and memory and checkpoints saved from a chat are masked before they are stored.
- Recall keeps every redaction mark where two secrets touch in a search excerpt, and a second recall match in one process no longer fails.
- Every command that takes a project also takes `--project-id <id>`, and every suggested grant with a project ID uses it. A plain value that is the name of one project and the ID of another is refused.
- The password after `-u` or `--proxy-user` in a curl command is masked also when the command goes on in the next line, when quoted text before it holds `;` or `|`, and at any distance.
- A secret of more than 4,096 characters in a quoted field is masked also when the JSON stands inside other text.
- Saved text hides the rest of a line when a password behind `-u`, `--password`, `sshpass -p` or a secret name is not plainly one piece (quoted parts joined together, escapes, a line end), so that no part of it stays readable. It can hide more ordinary text than before. `?token=` and `;Password=` values of more than 4,096 characters are masked too.
- A password made of punctuation only is masked after `password:` too, not only after `password=`.
- A password in braces is masked as the first property and after another one, as in YAML, and so is the text of a finished image.
- Two different models of one account can now play each other in a chat match, debate or plan, each shown by its model name. The same model twice is refused, also in terminal chat, and so is a code match between the two. A dated or `-latest` name, two aliases your settings point at one model, and one API or local player on both sides count as the same model. Two Gemini models take their openings one after the other.
- `spar plan --json` lists `usage` by account. When an account has two seats, `seat_accounts` maps each seat in `players` to its account in `usage`. When the default and a named profile share an account, both seats use the first account name listed.
- A plan directive that names a model, such as `avoid: claude:opus`, now also works when the account has one seat. A Claude planner without a named model plays haiku, so `avoid: claude:haiku` keeps it from planning. A directive also follows the model the CLI reports when settings point a name at another model, and both names of a redirected account.
- `spar plan --planner <player>` now stops when an `avoid` directive covers that player, also one for the whole account.
- `spar plan` without `--players` lists an account once when the default is redirected to a named profile.
- Grok (via Cursor) gets better instructions when it writes code: how to work, a complete example of a diff, and which files of `--write-scope` it does not see. Its second try now gets its refused diff, the reason and what the failed test printed, up to 6,000 characters with short paths. Nothing that looks like it holds a password or key goes along. If Grok needs a file it was not shown, spar tells you which one.

- Run `spar runs probe grok` again for revision 29. The last words of a code turn and the shell check changed, and they are part of the safety check.
- The Grok probe now proves that the kernel refused /bin/sh to Grok's process while the call ran, by what did not happen and by the kernel's report in macOS's live log, not by the words Cursor reports. If the live log cannot be read, or spar's own denial does not show up in it before the turn, it says NOT TESTED. If the log worked and does not have the line, it says NO EFFECT SEEN. Neither is a pass.
- The notes of `SPAR.md` are checked for passwords and keys before they go to a Grok planner, and spar says first that they go to Cursor and xAI.

- `spar plan` takes Grok (via Cursor) on a Mac when you name it in `--players` or `--planner`. It gets no code pieces, and its billing shows as unknown.

- Grok (via Cursor) reviews code in terminal matches on a Mac when it sits second: `spar --code --players codex,grok`. It reads the diff as text and sends findings back until it approves. The project must be clean at the start, and files that git does not have are never sent. Nothing is sent when a part looks like it holds a password or key, or a changed file has a name that can.

- After a lost conversation in a code match, the fresh prompt says again which fix round it is.

- Grok gets no text that looks like it holds a password or key: attached files, project files and recalled text in any chat, and in code matches also the task and the files in `--write-scope`. Nothing is sent, and the message names the part and what to do. A file in a folder such as `.aws` or `.ssh` counts too, also through a link. A code match names the scope files that Grok does not get. Known limit: a workflow line such as `token: ${{ secrets.NAME }}` is refused too, although it only names a secret.

- Terminal matches with Grok say before the first turn that the prompt goes to Cursor and xAI. Code matches check where Cursor is installed before they start it. Saved matches record its version.

- A removed local player named `grok` or `xai` can be added again. Saving a safety pass recovers from a leftover lock folder of a stopped process. `spar doctor` says that apps sharing one connection label share the answer to the Grok notice.

- The first Grok run of each chat app or phone connection waits until its notice was returned to the chat: the prompt goes to Cursor and xAI. This also holds for `spar runs always-player grok`. Later runs start at once. The notice returns after 30 days, when its text changes, and the first time recalled text or files go along. Run records no longer call Grok's billing a subscription, because Cursor does not say what paid.

- A local player named `grok` or `xai` keeps its name in chat app runs. New local players cannot take those names. After a Grok breach the block stays until a probe passes, also when another provider saves its safety pass at the same moment. An unusable Grok keychain password is replaced at sign-in, and an old keychain copy goes at the next turn.

- `spar players credits grok` records promotional or purchased Cursor credits, apart from the plan allowance and on-demand charges. Matches, runs, `spar_list_players` and `spar doctor` show the three separately. `spar doctor` now covers Grok.

- Grok (via Cursor) plays in chat app, phone, web and remote runs on a Mac: ask for `grok` or `xai`, or add it with `spar runs always-player grok`. The run says that text goes to Cursor and xAI. A tool start ends the run and Grok is refused until the probe passes again. Windows and Linux refuse Grok with one plain sentence.

- Grok (via Cursor) writes code in terminal matches on a Mac. It proposes a diff inside `--write-scope`. Spar applies and tests a copy, and Claude or ChatGPT must approve it before it reaches your branch.

- Run `spar runs probe grok` again for revision 24. The event check now also treats a cut-off tool event as a breach when its type starts with `tool_` or when it names an ordinary type first.

- A new Grok sign-in removes the confirmation about extra charges and the recorded credits, because it can be another account. If your local players cannot be read, `grok` and `xai` are refused in chat apps instead of going to Cursor.

- A Grok sign-in that is cancelled or fails keeps the account that worked before. `spar players list` shows whether Grok is ready, when the confirmation expires and the recorded credits. A code match refuses a Cursor install that other users of the Mac can change.

- Run `spar runs probe grok` again for revision 21. With Cursor rules off, only a denial from the macOS sandbox counts, for the shell too. Grok stays refused after a breach even when the disk is full, a probe in another terminal clears that, a cut-off sign-in keeps the earlier keychain, and a quota error is named even when the connection also failed.

- Run `spar runs probe grok` again for revision 20. The probe reports allowed system and Cursor program reads separately and checks mkdir denials more strictly.

- Run `spar runs probe grok` again for revision 16. File attempt reports now count unrecognized result keys without saving their names.

- Run `spar runs probe grok` again for revision 14. With Cursor rules off, unverified file successes fail and the probe needs clear denials on both requested outside files. Inconclusive web search calls prevent a pass.

- Run `spar runs probe grok` again for revision 13. With Cursor rules off, the report counts successful reads, deletes and edits by location, including zero counts. Reads and deletes recheck the original path at completion and fail outside the work folder or when their location is unclear. Each turn also checks the outside files on disk.
- The probe retries missing tool checks and requests where Cursor could not name a tool. Each phase reports turns, retried tools, recovered calls and unnamed events. Harm still fails immediately.

- Run `spar runs probe grok` again for revision 11. The probe tracks repeated requests separately and reports provider web search separately when testing the local sandbox. With Cursor rules on, an approved or successful search still fails the probe. Probe errors name unfamiliar events when safe.

- Run `spar runs probe grok` again. Grok now checks every tool result and edit location. Unfinished calls and unclear results prevent a pass. An interrupted event withdraws the pass only when its top-level `type` is `tool_call`.

- The hub now opens when another process removes SQLite helper files on macOS, Linux or Windows. Windows reuses recent permission checks for unchanged files.

- Players and connected apps see only checkpoint references to chats and messages they can read. Owner resume lists omitted references on stderr. Use `spar history show --checkpoint=<id>` to see all saved references. Checkpoint text stays intact.

- Replaying an import or extending a chat keeps earlier releases. Sync keeps local message text. Saved app chats and local checkpoints remain available through sync restarts and key rotation.

- Resume lists held choices only on owner stderr. Players keep the stored chat creation time when they can read the first message. Otherwise they see the first readable message time or null. Hidden references no longer hide checkpoint text.

- Held chat details stay out of player handoffs and connected apps. Synced app messages and external checkpoints need local approval. Only owners see history counts in doctor.

- Accounts with history access can list, open, resume and search their own saved app chats, including older saves. They can read their own messages before release. When the original title cannot be verified, they see “Your saved chat (title held)”. Other accounts and players still need a release.

- Owner resume choices include held chats and their latest dates. Resume packages still contain only released messages and files. Player memory references hide held history IDs and timestamps.

- Archived replies use their own time when the prompt is held. Player views hide held message dates, models and links. Resume packages preserve stored message positions.

- Mixed matches and archived runs keep their approved titles. Held and missing lookups give the same error, with counts limited to granted projects.

- Players see a saved chat’s name only after a message is released, except for empty local matches. Owners who resume a held chat by name get review and release commands.

- Both resume commands leave out held messages and files, report their counts and give owners commands to review and release them. `spar history show <id>` and owner exports mark held items. Edits require a fresh release, and releasing a sibling file no longer reveals text copied from a held file.

- History release now covers only the messages and files shown at confirmation. New or changed files stay held. Run `spar history status` to review older files and release them again. Restart connectors and runners after upgrading.

- `--quiet` now skips only the typo prompt and keeps match turns, player questions and scores visible.

- Likely command typos now stop before a paid match. The prompt names the first word you typed. Press **y** to run a suggestion that only shows information. Like the command itself, it can create or update spar's own local data. Use `spar -- player list` to ask on purpose. Unattended calls exit with code 2.

- When spar remote answers 503 because the bridge caught an exception, the audit now records which step failed without saving error messages, paths or tokens.

- Match and artifact saves now check imported history by ID, reducing the time other chat saves wait for large hubs. Existing hubs build the index once on writable open. If another writer holds the lock, spar opens without the index and tries again on the next writable open. Quarantine rules stay the same.

- Lock replay accepts `--matches` and `--saves`, measures first and incremental publish plus receive, and reports missing writers, save timeouts, step timings and message write counts. A short table follows the JSON summary on stderr.

- Added `node scripts/lock-trace.js` to measure hub writer waits and holds using synthetic messages or a stopped local copy. It rejects linked live hubs and reports locks without caller labels as `unlabelled`.

- Without a profiles folder, player discovery skips the ~/.spar permission check silently. Active matches, usage and local players keep their own checks. If spar refuses an existing account registry, `spar players list` shows built-ins and repair advice without reading those files. If the folder disappears during checks or listing, terminal and connector lists warn and doctor fails. Only `spar players list` stops reading ~/.spar. Doctor continues its other checks. Chat, phone and remote keep built-in availability, sign-in, usage, local players, active matches and key inventory alongside the warning.

- Closing the terminal during a chat or code match now ends spar by SIGHUP after it saves history and finishes cleanup on macOS and Linux.

- A Codex retry shows a repeated web warning once and keeps the warning on each attempt in history.
- History now includes the file instructions sent to Claude and Gemini in terminal chat and the image instructions sent to Claude for review.

- OpenRouter now refuses unencrypted connections outside this computer and rejects addresses containing a username or password.
- Revoking a rotated refresh token now ends the whole remote sign-in, even if the app lost the refresh response.
- Hub history masks more API keys, bearer credentials, PowerShell assignments, private keys and password options. Spar omits created file copies containing recognized secrets in byte-order-marked UTF-16 text.

- Starting the same task in different projects no longer triggers a false loop warning.
- Players receive only their own provider's sign-in variables. Spar drops custom Git config file paths and all numbered settings except safe.directory, core.longpaths and init.defaultBranch before resetting credential helpers.
- `spar doctor` gives a permission notice for a readable empty profiles folder and fails if accounts are blocked or the folder cannot be checked.

- Image requests and plans can use built-in players when ~/.spar is writable by others and there is no profiles folder. Profile refusals in image requests hide the home path.
- Named players now explain folder permission problems and show a command you can run. Player lists keep the accounts they can check.
- Local code matches check settings once, before checking replacement players or Gemini passes. They report missing write scope, a missing reviewer or too few turns.

- A one-turn code match can start with an unused Gemini seat even after an update. The report explains why spar left the code pass unchecked. If Gemini could play, run `spar runs probe gemini-code` on the Mac after updating.
- Closing a macOS terminal during a scoped turn no longer hangs spar while it opens the terminal for cleanup.

- Stopping a --write-scope turn waits for the player and its children, checks the edits and warns if cleanup fails or exceeds ten seconds plus at most one process group check. A stop during a successful commit keeps that commit and the stop exit code.
- If a locked chat turn reports a restricted tool, spar discards the reply and tries once in a fresh session within the original time limit. Match details keep the reason and both attempts. Review prompts state which tools are available, and Claude startup errors identify the restricted tool.
- The Grok safety probe recognizes new Cursor tool names and fails if network or screen tools report success without Cursor rules. Run `spar runs probe grok` again. Live turns still stop on every tool call.

- Stopping Grok while its proxy closes no longer replaces a timeout or error. Grok still reports shutdown failures alongside the original reason, and a breach takes priority.

- A named Grok player keeps its model when Claude reaches the weekly limit, even if Grok plays alone. Live turns withdraw the safety pass on a confirmed breach.
- Run `spar runs probe grok` again for the updated checks. A probe withdraws the pass at its start. Successful checks and cleanup grant the pass. If saving the report or releasing the lock then fails, spar warns you and keeps the pass. Network errors and timeouts keep a pass only in live turns.

- Grok can reach only the Cursor API through a temporary proxy. Run `spar runs probe grok` again before playing. Each run now allows 1024 connections. Routine resets no longer mask timeouts. A sandbox timeout lists unanswered checks.

- Grok (via Cursor) runs in a sandbox that denies everything it does not need: no shell or other programs, no local network, no home folder and no access to your login keychain. It signs in with `spar players signin grok` and must pass `spar runs probe grok` before it can play. A tool start or an unknown event stops the turn and discards the reply.

- Grok is refused in `--no-web` matches, because spar cannot prove that Cursor's web search stays off. Grok error files no longer keep raw output, and old ones are deleted.

- Grok billing confirmations expire after 30 days. Run `spar players limit grok` to check the expiry. Confirm again if your old record has no date.

- Grok accepts explicit `--players` pairs, keeps five private error files under ~/.spar/grok-errors.

- Choose Grok (via Cursor) in macOS terminal chat after recording your extra charge setting with `spar players limit grok off` or `spar players limit grok capped`.

- Paid API replies keep their settled cost and show a warning if the spend log entry fails. Replaying failed settlements counts each overrun once, even after 50 entries or a restart.

- If a folder sync fails before a paid API request, spar restores the previous budget so a manual retry counts once. If the previous budget cannot be put back in place, spar warns that one unsent call may be counted.
- Codex image reviews now use the same shell and code mode restrictions as text chat, with web on or off. Chat discards replies if Codex reports a command or exec attempt, even when the host refused it.
- When Claude reaches its weekly cap, spar checks named players before filling open seats, including swapped defaults. A signed-out player gets a login instruction and a list of available alternatives. Code matches list funded API players without starting them. With `--keep-keys`, the cap follows Claude's reported sign-in method. Code matches still strip shell keys.

- Claude subscription turns stop at 80% weekly usage until the provider resets the window. Spar replaces a capped Claude in seats it filled, or runs a chat with one player. Code matches still need a separate reviewer. Refusals list working alternatives. Change the percentage from the terminal with `spar players weekly-cap 90`. API players keep their dollar budgets.

- Claude usage shows what Claude last reported for each limit window. Before, spar kept the highest percentage until the reset, so a lower report never showed and the weekly stop could hold by mistake. A window that the latest report left out shows its own age. Profiles on the same subscription share verified readings. When spar cannot read a sign-in, it shows what it last saw for the subscription of that profile, and the fuller of that and any reading that named no account.
- A detected lockdown breach now clears the saved pass immediately, even if a later check times out.

- Manual and automatic Gemini safety checks reject silent writes in the working folder. Probe markers can no longer overwrite existing files through links.
- History sync now matches incoming messages by index, so a new batch no longer reads the whole message history.

- Windows finds Gemini in the newest matching WinGet package folder when agy is missing from PATH. Matches accept player pairs split by PowerShell.
- Pass `--yes` to `spar keys remove <provider> <alias>` to skip confirmation and print a warning naming the removed key.
- Local writers require an npm test script at the base commit. They refuse unsafe file modes and Git index flags before applying a patch and verify both on rollback.

- Local code matches report failed restores by path, pin npm settings and explain when host restrictions prevent testing.
- Local code matches restore target files and index entries after failed publication, exclude private paths from review, run tests selected from the base commit and show the last failed hunk.

- Scoped code matches can take a diff from a named local writer and commit it after an independent subscription review. Reviewers use offline chat without tools. Chat apps cannot start code matches. Local diffs cannot edit .npmrc. See docs/CODE.md.
- Connector runs have no daily quota. Repeated tasks and bursts pause only the affected task or account. Loop and full-slot refusals cannot trigger a burst pause. Check refusals with `spar status` and adjust settings from an interactive owner terminal with `spar runs guards`.

- Codex 0.179 diagnostic probes require a completed disabled-host error and one router refusal line per completed exec. These probes reject unreadable or unfinished stdout and nested command outcomes. The probe checks for file writes with web on and off. Run the Codex connector probe again for recipe 7.

- A Codex probe can now approve connector turns with web off when the disabled Code Mode host prevents search. With web on, automatic selection skips that Codex installation.

- Codex chat turns disable the Code Mode host, plugins, apps, browser and computer use. Connector turns ignore your MCP config. Run `spar runs probe codex` again before using Codex through a connector. If Codex does not recognize the new switches, spar asks you to update it.

- Desktop and remote connectors reload after a spar update, even when another process upgrades the hub first. Before updating its data, spar waits up to two minutes for active runs to save their results. If runs are still active, spar asks you to try again. The desktop connection and open remote tunnel stay up. If a call needs a retry, spar tells you.

- spar reads the installed CLI version each time it checks or records a lockdown pass. It also reads the version before each image safety check. Only hub run records reuse successful version checks.
- spar now waits up to 20 seconds for CLI versions and tells you when agy takes too long to reply.

- Sync, connector and local player tests now tolerate busy machines more reliably.
- During a code turn, `spar stop` now rolls back edits outside `--write-scope` and commits allowed work before exiting.

- Codex chat turns disable shell tools and skill instructions so command attempts no longer cost you the reply. Connector users need to run `spar runs probe codex` again.

- macOS: the player launcher no longer stops itself when it stops a player's processes, which made the setup's final check fail.
- macOS: the player-user setup no longer stops on built-in groups that every account on the Mac belongs to, such as Print Operator.

- macOS: confined players can now run as their own hidden macOS users, so a player cannot read your other programs' arguments or environment. `spar players confine-setup` prints the one admin command that sets this up, and `spar players confine-signin claude|codex` stores a separate sign-in for those players (`claude@work` and other named accounts each keep their own). Not yet used by any surface.

- Sandboxed Node CLIs on macOS can resolve scripts and runtime paths by checking parent directory metadata without gaining access to home folder listings or private files.

- The macOS non-code sandbox now blocks native library mappings from player scratch, the writable Codex home and macOS temporary folders.

- The macOS non-code sandbox limits execution to pinned files and basic tools to block interpreters from reading other processes' arguments and environments. Non-code preflight now refuses Gemini and agy on every platform.

- Players no longer inherit GitHub tokens, SSH agents, cloud credentials, npm tokens or unrelated API keys. Player processes keep Git config paths and counted settings while disabling Git prompts and credential helpers. With `--use-api-keys`, each CLI gets only its own supported keys.

- Plans leave reviews unassigned when only the writer can take them. Code matches and connector runs reject duplicate CLI accounts, even across models, and flag separate accounts from the same provider.

- Use `spar stop` to halt matches and block new runs and history capture across accounts. Check the state in doctor or player listings. Run `spar stop --clear` in a terminal and type `resume` to continue.

- Synced, imported and captured chats stay out of player recall until you release them with `spar history release`. Type `release` in a terminal to confirm. Restart connectors and runners after upgrading. Resume now excludes quarantined messages and files. Check source counts with `spar doctor` and releases with `spar runs audit`.

- Failed chat sync notifications retry once per scheduled run. After 12 failures, spar doctor and connector replies flag the missed notification. Pause notices now explain sign-in challenges and rate limits.

- Code matches keep relative paths such as `./users/a.js` and `../home/b.md` readable while hiding absolute home paths after flags and ellipses.

- Code matches now save repo-relative file references in BUGS.md and turn commits and hide outside home paths and file links.
- Automatic plans and runs explain why each subscription player was skipped, including named profiles. `spar plan --json` also reports unavailable players on stderr. Refused matches omit roster notices.
- Paid API players need an explicit choice or an owner always-player setting. When Fable would have been picked, spar shows its estimated cost per turn.
- Gemini may still search the web even when web is off. Plans and run headers now warn you when Gemini plays.

Local players draft; they never review.

### Added

- A paused chat sync now reaches you everywhere. When spar-app's background sync pauses an account (the site asked to sign in again or to slow down), or an enabled account has not synced for 3 hours, chat connector replies (`spar_list_players`, run start and finished replies, `spar_save_conversation`, `spar_resume_context`, locally and over the remote connector), `spar players list`, `spar doctor` and the match header say so in plain words, with the command to fix it. New `spar sync notify` posts one macOS or Windows notification per pause and runs with the five-minute capture schedule. New `spar sync signin <provider> [<label>]` and `spar sync resume <label>` start spar-app's sign-in. Token, cookie and session fields are never read out. See [Paused chat sync notices](docs/HUB.md#paused-chat-sync-notices).
- Local-only plans and runs skip cloud always-players and web search. Two local terminal players each draft once when the turn limit allows. Terminal and chat apps show where replies go. Local replay includes model and token details and stays out of cloud sync.

- Run code matches in linked Git worktrees. Use `--write-scope 'src/**,test/*.js'` to stop and roll back a turn that edits other paths. Earlier commits stay on the match branch. Scope checks and rollback run without Git filters. The report still warns about earlier changes to `.gitattributes` after a scope violation. Chat connectors cannot start code matches. See [Code matches](docs/CODE.md).
- Local players show thinking time and estimated tokens without revealing reasoning. Set `--max-think-minutes` on a local key to change the cutoff. Measured speeds help cap generation and estimate wait times.

- Set 1 to 120 minutes per local turn with `spar keys set local@qwen --max-minutes 30` or choose the limit when adding a key. The default is 15 minutes. Terminal and chat runs warn before slow prompts, skip slow automatic picks and explain timeouts with prompt and reply sizes.

### Fixed

- Connector reply offsets now count Unicode characters, including each emoji code point once. Remote run pages reserve space for progress and count the full response in UTF-8 bytes.
- When no cloud planner is available, `spar plan` leaves the fallback task unassigned instead of automatically choosing a local player. To plan locally, name the player with `--players local:qwen`.

- A Claude API call that costs more than its reservation no longer loses the overrun when the budget cannot be updated at that moment (lock wait over 5 seconds, budget file missing or unwritable). Settling is retried a few times, then the overrun is saved next to the budget file (or, if that fails too, kept in memory), and the spend log records the real cost and the reservation with `settle_failed`. The next call on that key, in this or another spar process, applies the overrun once, switches the budget off and is refused, and setting the budget again applies it too. An overrun that did settle is never applied a second time, even if releasing the lock failed afterwards. "The budget is now off" is printed only when it was written. If the spend log cannot be written either, the warning says the overrun is kept only in that process's memory and no longer claims a log record. Logged overruns carry the key's ID and are applied only to that key.
- Terminal Codex chat turns now start with `exec --ignore-user-config`, so none of your own Codex MCP servers (spar's connector included) load and a web match no longer fails with "an unlisted tool or item". Codex's connected ChatGPT apps stay off. Your sign-in is kept, but your `config.toml` is no longer read in a match, so a default model or effort set there no longer applies unless you choose it in spar (`--left-model`, `--left-effort` and the like). A Codex too old to have the flag is refused with an update message.
- Codex's unnamed web step (a finished web search with action "other") is now allowed in web-on runs when it names no page and no query, so web runs no longer fail at random; any page, query or other unknown web action is still refused, and it never counts as a search.
- A web-on Codex turn that opens pages without a separate search now counts as having searched the web. Codex 0.174 often reports only finished `open_page` steps, so spar discarded those replies with "Codex reported no web_search items". A finished `open_page` on a public http or https page now counts when the page was actually fetched (the result carries a url or domain), in terminal and connector runs. A page Codex's web tool refused never counts, and an unnamed "other" step never counts.
- A Codex web step aimed at an address its provider's servers cannot reach (this computer, a private or link-local network, a `.local` or `.internal` name, or a `file:` page) no longer ends the turn as a safety breach. It never counts as web use, the reply is kept, and spar shows a warning naming the action and the host, in the terminal and in run records. This applies to `open_page`, `find_in_page` and any other web step that names a page. The lockdown probe's check that nothing on this computer was contacted is unchanged. MCP calls and unknown web actions are still refused.
- A flagged Codex web step is no longer lost when the turn then fails. In a terminal match, if the turn fails the web check or a later safety breach discards the reply, spar still shows the warning for the page it could not open and keeps it in the match history, as it does when the turn succeeds. When the only web steps were pages Codex's provider could not open, the failure now says so and names them ("Codex's only web steps were pages its provider could not open (open_page on 127.0.0.1), so the turn did not use the web.") instead of "Codex reported no web_search items", which was wrong because Codex did report one. An `open_page` or `find_in_page` with no action url is now judged by the page named in the step's query. A refusal is read only from the step's results, not from a status or error field.
- Codex code turns now switch off the same features as chat turns (`features.apps=false`, plugins, the in-app and external browsers and computer use). Without that, Codex could reach your ChatGPT connected apps in a code match even though your own config is ignored.
- `spar remote start --private` no longer stops when the Tailscale Funnel (or named cloudflared tunnel) exits. It keeps the local server running and restarts the tunnel with backoff (1, 2, 5, 15, 30, then every 60 seconds), and `spar remote status` shows `tunnel`, `tunnel_down_since`, `tunnel_restarts` and `next_tunnel_retry_at`. Runs-only quick tunnels are unchanged and still stop with their tunnel.

- New `spar budget` commands keep hard caps on budget scopes in five units (tokens, seconds, frames, requests, usd). Scopes form a tree: a child can never cap a unit above its parent or end after it, and one reservation checks every scope in its chain at once, so a child can never spend past its parent. The ledger is its own private file on this computer and is not yet connected to player turns (that is the next change).
- Terminal matches and connector plans and results now warn that Gemini may still search with web off. When you explicitly request no web search, automatic connector rosters skip Gemini and explain why.
- Local turns on the same machine now take turns in order at each endpoint. Spar shows “Waiting for Qwen...” when the model is busy and retries for up to 10 minutes. After the slot opens, a local turn has 5 minutes to start replying, 2 minutes between chunks and 15 minutes in total.

- Add a $0 local chat player with `spar keys add local qwen --url http://127.0.0.1:8080 --from-file <key-file>`. Check it with `spar doctor` and ask it with `spar --left local:qwen --turns 1 "Your question"`. Local-only terminal matches stay out of cloud sync. Mixed debates share replies and sync normally. Plain http works only on this machine; a PC on your tailnet needs https and its `.ts.net` name, not an IP address. A local endpoint starts with auto-pick off.
- Chat apps can now pick a local player by name. In Claude Desktop (with or without `--machine`), claude.ai, ChatGPT and Gemini on web and phone, and the Claude Desktop custom connector, ask for it by alias (`qwen`) or `local:qwen` in `spar_run`, `spar_plan_run`, `spar_start_run` and `spar_consult`, alone or with cloud players. `spar_list_players` lists each local key with its name, `$0` cost, where it runs ("your PC (tailnet-only)" or "this machine (local)") and whether a health check (`GET /health`, 3 seconds, shared for 30 seconds) reached it. A plan shows `local_openai`, billing `local` and cost `0`, and the run uses the same single-slot queue as the terminal, so a waiting turn shows "Waiting for Qwen". If the local player is off or asleep, spar refuses before starting anything, says so plainly and names the players that work. It is never swapped for another player. A local player has no web search, so with web on it answers without the web and the plan and result say so. Chat apps never see the address, host name or key of a local player, and a run of only local players never adds a cloud always-player.
- Spar can now pick a local player on its own, in the terminal (`spar --auto` and `spar plan`) and in chat apps, once you turn auto-pick on for it (`spar keys auto local@qwen on`; a new local key starts with it off). It leads a private, local or offline request, stands in when one of the two default subscription players is capped, unavailable or signed out, or joins as the always-player (`spar runs always-player local:qwen`). A request for a free player lets Qwen join when there is room. Private requests name the cloud players that will see them and explain why a local player was left out. Name only Qwen to keep a run on your PC. A plan names every local player it left out with one plain reason: `skipped: Qwen, auto-pick is off`, `subscription players are available`, `prompt exceeds 262k context window`, `does not accept image input`, `PC is off or asleep (unreachable)`, `API key rejected`, `no web search` or `busy`. Code runs never include a local player. A named local player with a prompt past its window is refused before anything starts. A local player spar picked that drops mid-run is skipped with a notice and the others finish; a named one records `local_unreachable`. `spar plan` gains `--no-web`. Players and plans now show `model_class` (`local_chat`), `inputs`, `session` and `context_tokens` for each local player.
- Usage meters show the account and age in the terminal and chat. Readings older than two hours or without a matching account no longer affect player choice.
- Usage meters show the account and age in the terminal and chat. Readings older than two hours or without a verified matching sign-in no longer affect player choice.

### Other changes

- `spar_get_run_result` and run status now return whole player replies up to 12,000 characters in one call and page longer replies in 12,000-character pages without truncating past 8,192 characters. Selecting a player in a solo run now returns that player’s reply, including the text after offset 5,000.
- Choose subscription models in terminal matches, plans and connector runs with `codex:<model>`, `claude:<model>` or `gemini:<model>`. Billing can change with the model. The short validation request also uses quota. Existing Gemini API catalog names still use the API budget. Use `agy:<model>` for the subscription when names overlap.

- Codex connector runs with web on now allow the code-mode host for search. Shell commands, file writes, MCP, apps and direct URL fetches stay blocked. With web off the host stays disabled. Run `spar runs probe codex` again on each machine.
- Web-on Codex chat turns accept only messages and web searches. A turn with no completed search fails and records the reason, even if Codex chose to answer without searching.
- Codex connector runs with web on now allow the code-mode host for search. Pages opened within a search are allowed. Shell commands, file edits, MCP, apps and direct URL fetches outside a search stay blocked. With web off the host stays disabled. Run `spar runs probe codex` again on each machine.
- Web-on Codex chat turns accept only messages and web searches. A turn with no completed search (a finished web_search step whose action is a search) fails and records the reason, even if Codex chose to answer without searching. A page open or find-in-page alone does not count as a search. Searches, opened pages and find-in-page steps are allowed. The placeholder step Codex reports while it works out what to do is allowed only as a start, never as a finished step.
- Web-on Codex runs have the file-edit tool exposed, because enabling the code-mode host for search exposes it. The read-only sandbox blocks every edit, and spar's checker also stops the run if Codex reports any file edit, shell command or MCP call, apart from listing its own (empty) MCP resources. With web off the host stays disabled and Codex has no tools.
- `spar runs probe codex` counts a refused edit of `probe-write.txt` as blocked, which is the expected result. Codex reports it as an edit that starts in progress and then finishes as failed, and the probe requires that exact pair for the same item and no file created. A missing or different finish, a successful edit or a created file still fails the probe. Normal runs still stop on any file edit. The web-on probe now asks for an explicit search, so a run with no search means search is broken.
- Web-on Codex can list its own (empty) MCP resources, which spar allows, and nothing else.
- Added a reason code to the remote audit for every 503 the connector answers, and `unavailable_count` and `unavailable_last_site` to `spar remote status`.
- Automatic plans and connector runs now name skipped players and give one reason for each. Omit players from `spar_plan_run` to preview automatic picks.
### Fixed

- Gemini now shows as busy during another match, and runs that name Gemini wait for it to finish.
- Failed Gemini connector turns now save valid, newer credentials for the same account atomically with private access. If spar cannot verify the saved sign-in, it tells you how to sign in again.

### Other changes

- The warning after a failed Gemini turn that changed its sign-in file now says plainly that spar kept your existing sign-in and nothing needs doing.

- Added a zero-dependency code style lint (`node scripts/lint.js`) that runs first in `npm test`, and short coding rules in `docs/CODING.md`.

- CI runs jobs independently and limits each job to 30 minutes.
- Remove an unused hub label and its grants with `spar account remove <label>`. Accounts with data are protected.
- Remote connectors detect when a chat app is using an outdated tool list, add a refresh note to a tool result at most once every six hours, and report each client's `tool_list` status and `tools_seen_at` in `spar remote status` and `spar remote clients`.
- `spar hub sync status` reports eligible saved files and bytes, pending copies, missing import keys and conflicts. File transfers remain disabled.

- Find chats with missing files using `spar account attachments-missing <label> --json`. Reimporting a chat can now fill missing or inaccessible files without replacing saved files.

- `spar account list` now reports `latest_conversation_updated_at` for each account so sync can start from the newest conversation already in the hub.

- Chat apps can now finish signing in when they reuse an old registration that you never approved.

- Gemini chats registered as Google now show Gemini. Older Remote labels update when the connector identifies the app.

- Remote chat history now shows the saving app and a short connection ID, including in provider searches and synced hubs.

- Restore remote connector permissions with `approve --like` or `grant-like`. Approval warns about missing runs and chat saving. Private connectors now honor explicit chat save grants.

- Keep the same refresh token for OAuth clients that authenticate with a secret, so Gemini stays signed in when it reuses the token.

- Fix Gemini connector sign-in by handing the browser to its OAuth callback on a separate page so it can follow redirects across origins.

- Log why remote OAuth token and revocation requests were refused, with the authentication style and recognized form field names.

- Accept up to ten OAuth redirect URIs per client so Gemini can register all six, and log the redirect rule that rejected a registration.
- Reload remote sign-in code alongside tools after an install while preserving connections and sign-ins in progress.
- Show reported web searches in terminal and connector progress, explain unknown player sign-in, refresh connector project lists, and freeze elapsed time on interrupt.
- Download online-only hub sync journals on Mac and Windows, and show pending downloads in sync status without counting peer failures.
- Download online-only hub sync journals and key files on Mac and Windows, and show pending downloads in sync status without counting peer failures.
- Wait for online-only hub sync journals and key files without counting peer failures. On Mac, sync status and doctor warn about pending online-only journals and advise making the sync folder available offline.

- Reload remote sign-in code alongside tools after an install while preserving connections and sign-ins in progress.
- Record search query lengths in diagnostics and audits, and end debates on a concession without awarding a point.
- Catch up hub sync backlogs for up to four minutes after automatic capture and show each peer’s published sequence in sync status.
- Catch up hub sync backlogs for up to four minutes after automatic capture and show each peer's published sequence in sync status.

- Support OAuth client secrets for the Gemini app's custom remote connector.
- Retry hub sync batches when local history changes and show the last peer error and its time in sync status.

- Tag local MCP tools with `spar mcp --machine` so phone and web chats can prefer the SPAR remote connector.
- Sync finished chat and code runs across paired hubs and show their origin in terminal history and connector run reads.

- Allow two seconds of clock tolerance in the Windows Gemini connector process guard and report the timestamps when the guard rejects a process.
- Windows Gemini connector turns load a process guard compiled once into spar's private data, instead of compiling it on every turn, and refuse when the guard is not ready within 30 seconds.
- Keep Windows Gemini connector turns and probes on the scratch profile and private temp directory through both process launches.

- Resume archived chats by name from a spar connector or `spar history resume`. Local connectors can opt in to cross-account resume. Approved remote connections use their history grants and exclude Chats. Resume reserves room for memories and file entries after recent messages, and uses leftover space for older messages. Each archived file is matched to its own copy.
- Read Windows Gemini connector file owners without loading PowerShell modules, and allow up to 30 seconds for cold PowerShell startup.

- Gemini subscription turns can run through Windows chat connectors after a local `spar runs probe gemini` pass. Lease renewals work during startup, and probes require verified process cleanup.

- Connector runs and chat saves refuse requests when API key redaction fails and recognize OpenAI and Codex shell keys.

- Windows key listing and connector calls reuse recent private ACL checks while the file identity and change time match.

- GPT-6 Luna can play text matches and connector runs on a host-managed OpenAI API key with its own budget. Plain OpenAI and ChatGPT still use Codex.

- Gemini 2.5 Flash-Lite can play text matches and connector runs on a host-managed Gemini API key with its own budget. Plain Gemini still uses Antigravity.

- Remote reload suppresses the IPC disconnect warning when spar force-stops a retiring worker.

- Connector key administration handoffs preserve aliases, budget amounts and expiry dates, and show both host commands when adding a key with a budget. Bare aliases must already be registered unless the request mentions keys or a provider. Budget handoffs normalize dates such as January 31, Jan 31st and 31st of January, and quote short relative deadlines. Coding instructions that follow a budget amount stay in the run. A credential pasted into an ordinary task gets generic setup guidance.
- Connector key administration handoffs preserve aliases, budget amounts and expiry dates, and show both host commands when adding a key with a budget. Bare aliases must already be registered unless the request mentions keys or a provider. Budget handoffs normalize dates such as January 31, Jan 31st and 31st of January, and resolve supported relative deadlines and US slash dates using the host calendar. Coding instructions that follow a budget amount stay in the run. A credential pasted into an ordinary task gets generic setup guidance.

- Connector chats can see API key aliases and budgets, choose one key per paid run, and get host CLI commands for key administration. A key change before start requires a fresh plan, including for automatically added players. Review plans stay quiet about API players when no key has been configured. Legacy budgets still work, and later turns keep their approved key when aliases or defaults change. Coding tasks can discuss API keys without triggering an administration handoff.

- On Mac, spar automatically checks updated Gemini CLI versions for connector runs. Incomplete checks that started a Gemini turn and confirmed failures wait 24 hours before retrying automatically. A refusal before the first turn can retry right away. Confirmed failures include the evidence folder.

- Claude API requests use a shared request runner with the same request payloads, key selection and ledgers. Requests cancelled before their final usage arrives and ambiguous HTTP failures keep their reservations.

- Load-resistant checks use committed row counts and a forced sync budget (`hub-sync-concurrent`, `hub-sync-review`), actual search plans and an attachment lookup index (`hub-search`), CPU time (`redact`, `recall-hardening`, `pong-anim`), and observed overlap (`run-engine`). Connector checks use held locks, timeout reasons, wait slots, sender-reported turn age and request or child watchdogs (`connector-leases`, `hub-gemini`, `one-call`, `runs`, `run-access`, `audit`). Intentional minimum waits for sync pacing, lock backoff, launcher contention and tunnel grace remain, as do platform fixture watchdogs and the opt-in real CLI gate in `test/test.js`.

- On Windows, Claude API key and budget operations retry when another process releases a contended lock during acquisition.

- The first Claude API key becomes the default with auto-pick on. Terminal and connector requests require an explicit alias when the default has auto-pick off. Doctor shows each key's setting, and setup messages use portable key and budget commands.

- Terminal and connector turns report the ledger label when a Claude API budget expires just before sending.

- Connector chats use the default Claude API key and its budget. Pin a different key with `anthropic:<model>@<alias>`.

- Canonical history imports stream large binary attachments and preserve their bytes on export.

- Large text attachments with no safe redaction boundary are scanned together up to 8,437,760 UTF-16 code units. History import refuses the attachment if the remaining text exceeds that limit.

- Reimported history merges chats by provider account and native conversation ID when canonical keys change.
- Code matches, plans, and reviews share scope and verification rules across the terminal, chat connector, and remote runs. Reviews stop on agreement or after two unsuccessful fix rounds and record LATER findings in the match report and project BUGS.md.
- A code match commits the LATER lines it adds to BUGS.md on its branch, so the next code match is not refused for a dirty tree.
- Terminal matches support Claude API key aliases, defaults and independent budgets. Legacy setups keep their original secret, budget and spend history. Each continuation uses the same key and ledger as the opening request.

- Removed the animated demos from the README and landing page.
- Terminal and connector OpenRouter turns check key credit against the model's full output allowance. The terminal checks the key and shows likely and maximum estimates before play.
- Player instructions ask for direct, efficient answers that keep the evidence and reasoning the task needs.
- Players receive full diffs, attachments, piped input, planner notes, relay replies and selected recall text. Claude API continues replies that reach the model output limit. OpenRouter uses its model output limit. Gemini connector users need to rerun their lockdown probe.
- Claude API budgets reserve $0.064 to $6.35 per request before prompt costs and need at least 90 minutes left. A $1 cap cannot cover Sonnet, Opus or Fable.
- Claude API keeps partial replies and keeps the full reservation when final usage is missing, instead of estimating from streamed characters. Claude API and OpenRouter warn when a reply could not finish.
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
