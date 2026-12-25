# Code matches

On a Mac, start a match in a clean Git checkout with at least one commit.
A linked worktree made by Git works too.

```sh
git worktree add -b notes ../notes
cd ../notes
spar --code --write-scope 'src/**,test/*.js' "Fix the parser and add tests"
```

## Local writers

Name both players, allow at least two turns and give a narrow scope.

```sh
spar --code --auto --players local:glimmer,codex --write-scope 'src/**' "Fix the parser"
spar --code --auto --players local:qwen,claude --write-scope 'test/*.js' "Add parser tests"
```

The local player answers with edit blocks, one per change:

    path/to/file
    <<<<<<< SEARCH
    old lines
    =======
    new lines
    >>>>>>> REPLACE

- The path stands alone on the line above each block. One fence line may stand
  between them.
- The old lines must be whole lines, copied exactly, that occur exactly once in
  the file. All blocks refer to the original file and must not overlap.
- An empty SEARCH creates a new file, with one block and some text.
- An existing file keeps its line endings and its final line break, or the lack
  of one. A file with mixed line endings is refused. Without any lines left, the
  file stays and is empty.
- One bad block rejects the whole draft. The writer gets one repair.

Git builds the diff from the blocks. The terminal and the reviewer see that
diff, never the raw blocks.

One fenced unified diff works too. It is needed to delete a file, to change its
final line break, to edit a file with mixed line endings or to edit text that
contains a marker line. A reply with both blocks and a diff is refused.

The writer sees the task, scope and tracked text that fits its context window, with files named in the task first.
A note marks truncated context. Its local endpoint receives no tools. Its key
settings control thinking and generation. spar asks it for `medium` effort, and
one step higher for the second try if it replied and its first diff was rejected
(`low`, `medium`, `high`, `xhigh`; `xhigh` and `max` stay). A broken or cut-off
reply keeps the level. Choose it with `--left-effort` or `--right-effort`, on the
local player's side. If the server answers HTTP 400, 422 or 500 to the level,
spar repeats the request once without it; if that works, spar warns you and the
player uses the server's own level for the rest of the match. The subscription reviewer must have a verified offline
connector recipe on this machine. Run `spar runs probe claude` or
`spar runs probe codex` to verify it. Gemini currently requires web search,
so spar refuses it before asking the writer for a draft.

In a diff, use `--- a/path` and `+++ b/path`, or `/dev/null` for creation or deletion.
Use plain paths. Checks exclude links, submodules, binary data, mode changes,
private settings and generated folders. Put explanations outside the blocks or the fence.
The host checks the patch with Git and applies it in a temporary copy of
tracked regular files. The writer and reviewer share the same private path
exclusions. Local drafts cannot change any `.npmrc` file.

Local writers require a nonempty npm test script in the base commit's
`package.json`. Otherwise the host refuses before asking for a draft.
Use a cloud writer for other test tools until DAYWALKER-CODE-RUNNERS.
Targets must be absent or regular files with mode `0644` or `0755`.
Special bits, links, submodules and Git's assume-unchanged and skip-worktree
flags prevent applying the patch.

The host runs `npm test` offline with the base scripts,
the base project `.npmrc` (or no project file) and an empty temporary user
configuration. The temporary copy excludes ignored dependencies. A failed
test allows one repair. An unavailable sandbox stops the match.

The reviewer starts in an empty folder with no tools or web access. It receives
the task, attachments, authorized recall brief, scope, full diff, and up to
16 KiB each of the before and after text for every changed file. Cuts are
marked. A review request over 96,000 bytes is refused. The reviewer sees
only the npm test outcome. Test output is not shown. Only passing tests and an exact PASS allow
the host to apply the reviewed diff to the original checkout. The host checks
the branch, base, file modes and staged content before recording one commit.
If publication fails, spar restores each target's original bytes, permissions
and index entry including flags, then verifies the restore. If it detects new
content or index changes after applying the patch, it preserves them and
reports the affected paths.

## Grok

The first seat writes, the second reviews. Grok can take either.

### Grok writes

```sh
spar --code --auto --players grok,claude --write-scope 'src/**' "Fix the parser"
```

Grok (via Cursor) takes the same route as a local writer, with the same checks,
tests and review. It needs `--write-scope`, at least two turns and Claude or
ChatGPT as the reviewer. A Grok turn in a code match is the same as in chat: the
same sandbox, arguments and safety probe, an empty folder and no tools. Cursor must
be installed outside the project and temp folders. The files
are text in its prompt, so they go to Cursor and xAI. Private and generated files
are left out, and so are files whose names can hold secrets, such as `mcp.json` or
`secrets/a.txt`. spar lists those before the first try. If the task, recalled text, an attachment or a file in the scope looks
like it holds a password or key, nothing is sent and the message names it. Take it
out or narrow `--write-scope`. The check knows common shapes, not every secret.

The prompt says how to work, shows one complete diff, marks each file as complete or
cut, and names the files that did not fit or are not text. Private, generated and
secret-looking ones are only counted. If Grok cannot do the task without something it
was not shown, it answers `MISSING: <path or fact> | <why>` instead of a diff. Spar
shows you that line and ends the match without a second try.

A refused diff gets one second try, in a new conversation. Grok then reads its first
answer, the reason, and what the failed test printed on the copy: at most 6,000
characters, with the paths of your computer shortened. Spar checks all of it for
passwords and keys first. If it finds one, or a line of a file such as `mcp.json`, Grok
reads only that the output was held back and why. The first answer is checked for
passwords and keys too. What Git said about the diff is not sent. There is no second try
when the diff would add a file that was in your folder but not in Git. The output can hold text of files outside `--write-scope`.

Any tool start ends the match, discards the reply and removes the
probe pass.

Spar cannot prove that web search stays off for Grok. The match says so, and
`--no-web` refuses Grok.

### Grok reviews

```sh
spar --code --auto --players codex,grok "Fix the parser"
spar --code --auto --players local:glimmer,grok --write-scope 'src/**' "Fix the parser"
```

Any code writer may take the first seat: Claude, ChatGPT or Gemini on any account,
or a local player with `--write-scope`. Grok gets no files and no tools. Its prompt
holds the task, recalled text, attached files, the writer's report, the full diff of
the match, its own earlier review when that had a BLOCKING finding, and the text of
the changed files, up to 96,000 bytes. All of that goes to Cursor and xAI. Files that
did not change are not sent.

The project must be clean at the start: nothing changed, staged or new, also with
`--allow-dirty`. Commit or stash first. Ignored files may be there. The diff and the
files are read from the commits of the match, not from the folder. Spar notes at the
start which files git does not have, ignored ones included. When the change holds one
of them, under its old or a new name, or a file with the same content, nothing is
sent and spar names it. Spar does not recognize a part of such a file that a player
wrote into another file, or a copy it changed. What you change in the project while
the writer works counts as the writer's, so leave it alone until the match ends.

The match ends only when Grok's last line is exactly PASS, with nothing but LATER
findings before it. Every other answer goes back to the writer. After two fix rounds
the match stops, and the report says that Grok did not approve. Spar does not run
the tests in this route, except for a local writer. Grok is told so.

Nothing is sent when the change is too large, when a changed file is generated or
binary, or when its name says it can hold a secret, such as `.env`, `.npmrc`, `.ssh/`
or a key file. Other dotfiles, such as `.github/` and `.eslintrc`, are normal code.
Nothing is sent either when spar's redaction would change the task, an attachment,
the report, the diff, a file or the earlier review: spar names the part that looks
like it holds a password or key. That check knows common shapes and your stored
keys, not every secret. The branch stays, so another reviewer can take over. An
approval does not count if the files changed during the review. Such an edit stays
in the folder, uncommitted.

### Connector and phone requests

Chat apps, phone, remote and PC connector clients cannot launch code matches.
The previous route is saved on `daywalker-connector-wip`. The very next change,
DAYWALKER-CODE-CONNECTOR, will build it on normal run records.
The terminal still requires a supported apply host (currently macOS).

## Where the edits go

spar creates a fresh `spar/...` branch from this checkout's HEAD. Each turn
with changes gets a commit. History records the checkout path. Two worktrees
can run matches at once. The keep and undo commands in the report name this
checkout when there are multiple worktrees. Undo switches back before deleting
the match branch. If another worktree now has your original branch, Git refuses
the switch and the match branch stays in place.

Use a regular repository with its own `.git` folder as the main checkout.
spar checks both directions of the link and refuses submodule gitfiles,
symlinked Git storage and bare repositories. It checks shared and enabled
per-worktree config, hooks and attribute filters before recording edits.
Config includes are refused. Player sandboxes protect the link, worktree
metadata and shared Git directory. Managed Claude policy checks still apply.

## Large changes

The next player gets the whole diff of the last turn, up to 300,000 bytes
(300 KB). A larger diff is never cut: spar stops the match before that player
starts and names the folders with the most files. A large diff on the last turn
is fine. The work of earlier turns stays committed on the branch.

If the files are generated, such as a build folder, remove them from Git, add
them to `.gitignore` and start a new match.

## Limit a writer's changes

Quote the comma-separated list so your shell leaves the stars alone. Paths
start at the checkout root, even when you start spar in a subfolder.
`*` matches within one path component. A component of `**` matches zero or
more directories. For example, `src/**/*.js` includes `src/app.js` and
`src/ui/app.js`. Absolute paths and `..` components are refused.

The header shows the scope. After each turn, including a stopped turn, spar
checks staged, unstaged and new untracked files. Both names of a rename must
match, and so must a deleted path. A review with no edits needs no exception.
If any path falls outside the list, spar stops and rolls back that turn,
including its allowed edits. Earlier commits stay on the branch. With
`--allow-dirty`, spar records your starting changes before applying the scope.

spar checks Git filters before checking paths. Scope checks and rollback run
without filters. If Git config or worktree links fail inspection, spar stops
without running more Git commands. After a scope violation, the report still
warns about attribute rules from earlier turns.

This check runs after edits. It cannot prevent side effects while a command
runs. Git-ignored files, empty folders and changes within submodules are
outside Git's undo coverage. Avoid editing the checkout during a match.

## Where the option works

The terminal and the shared code-match runner use the same scope for all
supported players and accounts. The runner takes the string as `writeScope`.
`spar plan --code` plans work without launching a code match.
