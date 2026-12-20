# Adding a log entry

Create one Markdown file per entry. Pick a short, unique name using lowercase
words separated by hyphens, such as `faster-startup.md`. Write in plain
language without em dashes. Leave the older archives alone so separate pull
requests can merge without editing the same lines.

- `changes/changelog/` describes a change that users will notice.
- `changes/bugs/` records one open problem per file. Use
  `what | where | why it matters | source`.
- `changes/lessons/` records one mistake and how to avoid it. Start with a
  dash and keep the advice short and specific.

Create the folder if it is missing. From the project root, run
`node scripts/log-entries.js changelog`, replacing `changelog` with `bugs`
or `lessons` as needed. Pending entries come first, then committed entries
by date added, then the archive. Without Git history, file times set the order.

Code matches group all LATER findings from one match in
`changes/bugs/<timestamp>-later.md`, one finding per line. If the name is
taken, spar adds a number before `-later.md`. Keep the empty `.gitkeep` so
Git retains the folder after the last issue closes. Projects without this
folder still use `BUGS.md`. Linked folders are refused.
