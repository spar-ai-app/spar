# Coding rules

For every player who writes spar code: Claude, Codex, Gemini and API models. AGENTS.md has the wider rulebook; this page is the short list for the code itself. `node scripts/lint.js` enforces the mechanical parts and `npm test` runs it first.

## Code

- **Node 18, CommonJS.** `require` and `module.exports`. No syntax or built-ins newer than Node 18 in the core CLI. The hub is the exception: it loads `node:sqlite` lazily and needs a newer Node.
- **Built-ins only.** `bin/` and `lib/` may require Node built-ins (with or without `node:`) and relative files. spar has no dependencies and no dev dependencies, so do not add one. The lint refuses anything else.
- **Start every CommonJS file in `bin/` and `lib/` with `'use strict';`** (after a shebang or comments if there are any).
- **Small, focused functions.** One job each and a clear name. Match the style of the file you are in: two-space indent, single quotes, semicolons.
- **No leftover markers.** No `TODO`, `FIXME`, `XXX` or `HACK` in `bin/` or `lib/`. If something is a known limit, write a plain comment that states the limitation.
- **Clean files.** No trailing whitespace, no tabs for indentation, one newline at the end of the file.
- **No em dashes** in code, comments, messages or docs. Use a comma, a colon or a full stop.

## Errors and output

- **Error messages are one plain line.** Say what went wrong and what to do next. Never put a secret, a key, a token or any file contents in a message or a log line.
- **Calm terminal output.** One line per event. Color only where it means something.
- **Plain language** for anything a person reads: no jargon, no blame.

## Security

- **Never weaken** a security, privacy, redaction, permission, sandbox or budget check to make something work or pass. Fix the cause, or stop and ask the maintainer.
- **No caps on user data.** Do not add a size limit or truncation to what players send or receive without the maintainer's yes.
- **Subscriptions, not API keys.** Do not read, store or send credentials outside the existing key handling.

## Tests

- **Every bug fix starts with a failing test.** Write the test, run it against the old code, see it fail for the right reason, then fix.
- **Every new behaviour has a test.** Tests use the stand-in CLIs in `test/fakes/`, so no accounts are needed.
- **Never skip, weaken or delete a test** to make it pass.
- **No `debugger` and no `.only(`** in `test/`. The lint refuses both.
- **Made-up names in fixtures and tests**, for example "Blue Lake Supply". No real names, emails, keys or transcripts.

## Running the checks

```
npm test               # the whole suite; the lint runs first as "lint: code style rules"
node scripts/lint.js   # only the lint; prints one line per problem as path:line rule message
```

The lint checks every `.js`, `.mjs` and `.cjs` file under `bin/`, `lib/`, `scripts/` and `test/` (not `node_modules` or `test/fixtures`). Fix the code, never the rule. If a rule seems wrong, tell the maintainer.

Before you finish, run both and quote the result. Never say a check passed without running it.
