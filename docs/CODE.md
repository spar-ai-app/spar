# Code matches

On a Mac, start a match in a clean Git checkout with at least one commit.
A linked worktree made by Git works too.

```sh
git worktree add -b notes ../notes
cd ../notes
spar --code --write-scope 'src/**,test/*.js' "Fix the parser and add tests"
```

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
The chat connector, including phone, remote and PC connections, currently
starts chat runs only. It cannot start a code match and takes no `write_scope`
option.
`spar plan --code` plans work without launching a code match.
