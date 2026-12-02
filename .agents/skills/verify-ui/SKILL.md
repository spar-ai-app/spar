---
name: verify-ui
description: Use after any change to what people see: spar's terminal output (lib/ui.js, messages, the match report), the prompts in lib/prompts.js, or the website in site/. Runs it for real and looks at the result before saying the work is done.
---

# Look at it before calling it done

Unit tests don't catch a garbled line, a message that makes no sense, or a broken page.

## Terminal output and prompts

1. **Run it.** `node bin/spar.js --auto --turns 2 "<a short task>"` for chat, and `--code` inside a throwaway git repo for code mode. Stand-in CLIs (`PATH=test/fakes/bin:$PATH`) are fine for layout; use the real CLIs when the change depends on what the agents actually say.
2. **Read every line you changed** in a real terminal: colors, indentation of multi-line messages, wrapping at 80 columns, and `NO_COLOR=1`.
3. **Check the failure paths** your change touches: signed out, missing CLI, usage limit, refused code match.
4. **No em dashes, plain language,** one line per event.
5. For a change to `lib/prompts.js`, put a before/after example in the PR.

## The site (`site/`)

1. Open it in a browser tool (built-in browser, Claude in Chrome or Playwright) at desktop and about 390px wide, light and dark.
2. Click every link you changed. Read the console for errors.

If you couldn't look at it, say plainly what you didn't check. Never say you verified something you didn't see.
