# Design

## 2026-12-02: Contributor agreement

Require express acceptance of the current agreement before merging a PR.
Use a dependency-free Node checker with GitHub-shaped author and comment inputs,
a login-to-acceptance registry, and a maintainer list. Fetch all comment pages
and load the checker and registry from the PR base commit via the GitHub API.
API and input errors fail the check. The comment event runs on the default
branch, so rerun the PR check after acceptance to refresh its result.
Test missing, exact, third-party, recorded, maintainer, bot, stale and later
acceptance. Require safe integer versions in both comments and the registry.
After the workflow lands on the base branch, require Contributor Agreement
Acceptance in GitHub. Use a ruleset that requires the workflow from a trusted
ref where available, since a pull request can change its own workflow file.


## 2026-12-01: Code-mode sandbox and git hardening (task 1.1, branch `fix/code-mode-sandbox`)
**Goal:** a code match can't write outside the repo or into `.git`, reach the network, run the repo's hooks or filters, or swap in its own tools, with either agent, on fresh or resumed turns.
**Not doing:** Linux and Windows code mode (refused until their release checks pass); recording submodule changes; parsing managed Claude policy.
**Approach:**
- `lib/agents.js`: pinned code-mode arguments for both CLIs (see DECISIONS 3 and 4); Claude settings JSON with exact keys.
- `lib/run.js`: `pinCli` (CLIs resolved once by realpath), `agentEnv` (no API keys; in code mode no relative or in-repo PATH folders), `gitSafe` (one pinned git, bound to the checked `.git`, no hooks, fsmonitor, signing or submodule inspection), `checkRepoConfig` (allowlist, no `commondir`, git 2.26+), `managedClaudeSources`.
- `lib/match.js`: refuse pending operations and staged submodule changes; branch via `git branch` plus `symbolic-ref`; config checked before every add and commit; submodule entries reset after staging; managed policy rechecked before each Claude turn.
- `bin/spar.js`: platform refusal first; CLI pinning and in-repo refusal; managed-policy refusal and `--allow-managed-claude`; web off by default in code mode.
**Tests:** exact argument lists for all four turn types; hooks never run; config refused at start and mid-match; commondir; git or CLI inside the repo (including `..tools` and other letter cases); submodule filter never runs; staged and nested submodule pointers never committed; pending merge; broken HEAD; subfolder launch; managed policy at start, in `CLAUDE_CONFIG_DIR` and mid-match.
**Also in scope (frozen):** spar's git reads no global config; Git LFS through a pinned git-lfs, other filters refused (git check-attr); attribute rules a turn added are listed before you merge; a warning line before the first turn.
**Evidence:** real-CLI release checks and review notes are kept with the maintainer, outside the repo.
