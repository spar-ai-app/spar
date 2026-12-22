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

The local player proposes one fenced unified diff. It sees the task, scope and
tracked text that fits its context window, with files named in the task first.
A note marks truncated context. Its local endpoint receives no tools. Its key
settings control thinking and generation. The subscription reviewer must have a verified offline
connector recipe on this machine. Run `spar runs probe claude` or
`spar runs probe codex` to verify it. Gemini currently requires web search,
so spar refuses it before asking the writer for a diff.

Use `--- a/path` and `+++ b/path`, or `/dev/null` for creation or deletion.
Use plain paths. Checks exclude links, submodules, binary data, mode changes,
private settings and generated folders. Put explanations outside the fence.
The host checks the patch with Git and applies it in a temporary copy of
tracked regular files. The writer and reviewer share the same private path
exclusions. Local diffs cannot change any `.npmrc` file.

Local writers require a nonempty npm test script in the base commit's
`package.json`. Otherwise the host refuses before asking for a diff.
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
and index entry including flags, then verifies the restore. If it detects new\ncontent or index changes after applying the patch, it preserves them and\nreports the affected paths.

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
