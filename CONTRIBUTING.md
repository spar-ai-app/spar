# Contributing

Thanks for helping. spar is small on purpose: one dependency-free Node package that runs the official Claude Code and Codex CLIs.

**Run it from source**
```
git clone https://github.com/spar-ai-app/spar && cd spar
npm test                 # uses stand-in CLIs, no accounts needed
node bin/spar.js doctor  # checks your real Claude Code / Codex
```
To also run one short chat match with your real `claude` and `codex` (uses your plans, never runs in CI): `SPAR_REAL_CLI=1 npm test`.

**Working with AI agents:** read `AGENTS.md` first (Claude Code also loads `CLAUDE.md`). Turn on the commit checks once per clone with `git config core.hooksPath .githooks`.

**Ground rules**
- Add one file per entry in `changes/changelog/`, `changes/bugs/` or `changes/lessons/`. See [changes/README.md](changes/README.md) for the format.
- No runtime dependencies. Node built-ins only.
- Never touch people's credentials. spar runs the CLIs people already signed in to; it never reads or stores tokens.
- The house rules in `lib/prompts.js` are the product. Changes there need a before/after example in the PR.
- Keep the terminal output calm: one line per event, color only where it means something.

**Private-material check:** every pull request is checked by `.github/workflows/private-material.yml`, which runs `scripts/check-private-material.js` on the PR's commits. In public CI it compares the added lines and new file names against a synthetic canary list (`.github/private-material/canary-fingerprints.txt`). That shows the mechanism works on every pull request; it doesn't check for the real private material. The real list of fingerprints (one-way hashes) of the maintainer's private presets and their names never leaves the maintainer's computer, not even as a CI secret; there the agent kit's pre-commit check uses it, from `~/.config/spar/private-fingerprints.txt` (or the path in `SPAR_PRIVATE_FINGERPRINTS_FILE`), and blocks any commit that stages matching lines or file names. You only see a count and PASS or FAIL, never what matched. If it fails and you think it's wrong, say so in the PR and the maintainer will look.

**Good first issues:** new commentary lines in `lib/ui.js`, Windows quirks, more stand-in tests.

By contributing you agree your work is licensed under Apache 2.0.

PR authors must accept the [spar Contributor Agreement](./CONTRIBUTOR_AGREEMENT.md).
