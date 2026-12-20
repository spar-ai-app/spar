---
name: wrap-up
description: Use at the end of every working session that changed code, and whenever the user says done, stop, that's it, or wrap up. Updates local PROGRESS.md (git-ignored), lesson entries and DECISIONS.md and commits, so the next session in any tool picks up where this one stopped.
---

# Leave the project ready for the next session

The next agent (maybe a different tool, maybe days later) knows only what's written down.

1. **Checks pass.** Run typecheck and tests. If something is still failing, say so in Known issues; don't hide it.
2. **Update local `PROGRESS.md` (git-ignored):** move finished work to Done, set Now and Next, list known issues, stubs and anything not verified. Keep it short and current; delete stale lines. Never commit it. Add a file in `changes/changelog/` for user-visible changes.
3. **Add a file in `changes/lessons/`** for each correction the user gave or mistake made this session.
4. **Update `docs/DECISIONS.md`** if the user made or approved a decision. Record who decided.
5. **Trim `docs/DESIGN.md`:** for shipped features, cut the plan down to what was built and any deviations.
6. **If a review in `docs/reviews/` was dealt with,** change its `Status: open` to `Status: resolved`.
7. **Commit** with a message that says what changed and why. The commit check will run; fix anything it reports.
8. **Tell the user** in two or three lines: what's done, what's next, anything they need to check or decide.
