# AGENTS.md

The rulebook for every AI agent working in this repo: Claude Code, Codex and Cursor all read this file. Keep it short. Detail lives in `docs/`.

## About this project

**spar** (`npx github:spar-ai-app/spar`): have Claude, ChatGPT, Gemini or OpenRouter models check each other's work until the answer is right. An open-source, dependency-free Node CLI (Node 18 or later, macOS, Linux and Windows) that runs the official Claude Code and Codex CLIs on the plans people already pay for. In `--code` mode the two agents take turns editing a git repo, each turn committed on its own `spar/…` branch. Public repo: <https://github.com/spar-ai-app/spar>. The maintainer makes the product decisions.

## Commands

- `npm test`: the whole suite (`node test/test.js`). Uses stand-in CLIs from `test/fakes/`, no accounts needed. Creates temporary fixture repos only.
- `node scripts/lint.js`: the code style rules (also the first check in `npm test`). Coding rules are in `docs/CODING.md`.
- `node bin/spar.js doctor`: checks the real Claude Code and Codex on this computer.
- `node bin/spar.js --code --auto --turns 4 "<task>"`: a real code match, run inside a throwaway git repo. Uses the real plans.

## Before you start

1. Read your local, git-ignored `PROGRESS.md` (if present): what's done, what's next, known issues.
2. Run `node scripts/log-entries.js lessons`: mistakes already made here. Don't repeat them.
3. Before changing architecture, the code-mode security design or a past decision, read `docs/DECISIONS.md`.
4. Read any open review in `docs/reviews/` and deal with BLOCKING and HIGH findings first.

## How work flows

Each step has a skill file in `.claude/skills/<name>/SKILL.md` (copied to `.agents/skills/` for Codex). Claude Code loads them automatically. Codex and Cursor: open and follow the file when the step applies.

| When | Do | Skill |
|---|---|---|
| New feature, flag, player, security change, or anything touching more than ~3 files | Plan first, in `docs/DESIGN.md` | `plan-feature` |
| Something is broken or a test fails unexpectedly | Find the root cause before fixing | `investigate-bug` |
| You changed terminal output, prompts or the site in `site/` | Look at it running before calling it done | `verify-ui` |
| Feature or fix finished, before committing | Review your own diff | `review-changes` |
| End of a session, or the maintainer says done | Update the docs and commit | `wrap-up` |

Small fixes (a typo, a one-line bug) skip planning. Use judgement.

**Two vendors, always.** One AI authors, the other reviews (Claude Code authors, Codex reviews with `codex exec --sandbox read-only`, or the other way round). Write the pass condition before each step and show the raw output after. At most two rounds of disagreement, then put both positions to the maintainer. A review of new code is not a disagreement round.

**Security reviews (see DECISIONS 9).** Give Codex one named defensive property per pass, with the diff, the relevant caller and tests, and ask for the code citation, a fix and a regression test. Never send an open-ended "find an escape" brief. Claude does the open-ended adversarial pass in a fresh context. If a reviewer can't complete a pass, mark it incomplete, don't rerun or reword it, and cover that property with the other reviewer and the maintainer.

## Definition of done

- `npm test` passes. Run it; never claim it passes without running it.
- Lint passes (`node scripts/lint.js`).
- New behaviour has a test. Bug fixes get a test that failed before the fix (run the new test against the old code and say so).
- Code-mode changes keep the exact-argument tests for both CLIs (`claudeCodeArgs`, `codexCodeArgs` in `test/test.js`) in step with `lib/agents.js`.
- Anything that depends on real Claude Code or Codex behaviour was checked with the real CLIs, with the raw output saved, or you say plainly that it wasn't.
- Still works on Node 18. No new runtime dependencies.
- Local, git-ignored `PROGRESS.md` is updated for session handoff; add a changelog entry for user-visible changes.
- Add one file per entry in `changes/changelog/`, `changes/bugs/` or `changes/lessons/`. See [changes/README.md](changes/README.md) for the format.

## Never

- Never weaken, skip or delete a test to make it pass. Fix the code, or explain why the test is wrong.
- Never present a stub, mock or hard-coded result as a working feature.
- Never commit secrets, `.env` files, tokens or match transcripts. The pre-commit check blocks these.
- Never bypass this repo's checks (`--no-verify`, disabling hooks) unless the maintainer explicitly says to. (spar's own commits inside a user's repo during a code match use `--no-verify` on purpose; that's product design, see DECISIONS.)
- Never make the maintainer's decisions: naming, licensing, pricing, paid services, anything sent to other people, anything published.
- Never push, merge to `main`, open a PR, tag or publish to npm without the maintainer's yes for that specific action.
- Never add AI attribution to commits or PRs (no `Co-Authored-By`, no "Generated with" lines).
- Never read private material kept outside this repo, and never touch signing keys.
- Never add a runtime dependency. Node built-ins only.

## spar rules that must never break

- **Subscriptions, not API keys.** The CLIs run on the person's own sign-in. Strip API-key variables when spawning them unless the person passes `--use-api-keys`. Never read, store or send credentials.
- **Code mode is sandboxed and pinned.** Claude: OS sandbox on, no network, no unsandboxed fallback, fail if unavailable, no settings sources, file tools denied in `.git`. Codex: `workspace-write`, no network, no approvals, `--ignore-user-config`. Web is off unless `--web`. Both CLIs are resolved once and refused inside the repo. Code matches are refused where the sandbox release check hasn't passed (macOS only today) and when a managed Claude policy is present without `--allow-managed-claude`.
- **spar's own git is hardened.** No repo hooks, fsmonitor, signing or submodule inspection; bound to the checked `.git`; repo config outside the allowlist is refused before the match and before every add and commit; submodule pointers are never committed.
- **The house rules in `lib/prompts.js` are the product.** Changes there need a before/after example.
- **Calm terminal output.** One line per event, color only where it means something.
- **Plain language, no em dashes** in anything user-facing (README, messages, docs, PR text).

## Automatic checks (already running, nothing to do)

- **Claude Code:** when you finish after editing code, a hook runs `npm test`. If it fails you'll be told to keep going and fix it.
- **Every tool:** `git commit` runs the same check plus a secret scan (enable once per clone: `git config core.hooksPath .githooks`).
- **Cross-model review:** after enough committed code changes, Codex reviews the diff in the background (configured as the reviewer because commits here carry no AI attribution, so the kit can't tell who wrote them). Findings land in `docs/reviews/` and show up at the start of the next session.

## Keeping usage low

Both plans have usage limits. Don't paste huge logs or whole files into replies; read only what you need. Prefer one focused pass over many speculative ones.

## Running spar from a chat

- A shell offered by a cloud chat linked to a desktop (for example `device_bash`) is a Linux VM, not the host Mac or PC. It cannot run the host's signed-in Claude Code, Codex or Antigravity CLIs, so spar matches cannot be started from it.
- Do not pass `--no-history` unless the owner asks: matches should be archived in the hub.
