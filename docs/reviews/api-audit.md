# Quality and security review, 2026-12-04

A read-through of everything in `lib/` and `bin/`, looking for data loss in the hub, grant or
authorization bypass, secret leakage, process leaks, Windows problems and weak error handling.

Each bug fixed here has a regression check in `test/audit.js`. Every check was run against the
code before its fix and failed for the reason it tests. `npm test` went from 106 to 117 passing
checks.

An independent review of these nine fixes followed the same day. Its findings and what was done
about each are under "Review of the fixes" below. `npm test` now passes 127 checks.

Severity: **High** can expose something to the internet or lose data. **Medium** breaks a command
or leaves something running until the owner cleans up by hand. **Low** is a rough edge.

## Fixed

### 1. High: a tunnel started through a launcher stayed up after spar stopped it

`lib/remote/tunnel.js`. Setup verification, `spar remote stop` and Ctrl-C signalled only the
process spar started. When `tailscale` or `cloudflared` on the PATH is a launcher script or a
package-manager shim, the launcher ended and the real client kept running. For Tailscale this is
the Funnel left running after setup: the public HTTPS route stayed up with no bridge behind it,
and anything that later listened on the local port would have been reachable from the internet.

Fix: the tunnel runs in its own process group. spar signals the whole group (SIGTERM, then
SIGKILL after 1.5 seconds). When a launcher ends during a stop, the client it started keeps the
rest of those 1.5 seconds. When the tunnel ends on its own, the group is swept at once. After the
group is gone nothing is signalled again. On Windows it uses the existing `taskkill /T /F` helper.

Check: "stopping a tunnel also stops the client a launcher script started". Before the fix: "the
Funnel client kept running after spar closed the tunnel".

### 2. Medium: a tunnel outlived a spar process that exited without closing it

`lib/remote/tunnel.js`. Nothing stopped the tunnel when spar ended through an uncaught error or a
plain exit. Fix: an exit hook stops the tunnel's process group.

Check: "a tunnel never outlives a spar process that exits without closing it". Before the fix:
"the Funnel kept running after spar exited".

### 3. Medium: a closed terminal or Ctrl-\ ended private mode without cleanup

`lib/remote/tunnel.js`, `lib/remote/cli.js`. `spar remote start` and `spar remote setup` handled
only Ctrl-C and SIGTERM. A closed terminal killed them where they stood. During setup that left
the setup lock in place, and every later `setup` or `reset` answered "Another remote operation is
in progress." until someone deleted the folder by hand. Fix: SIGHUP and Ctrl-\ (SIGQUIT, POSIX
only) now stop the bridge, the tunnel and the setup the same way Ctrl-C does. With the tunnel in
its own process group this is required, because the terminal's signal no longer reaches it.

Checks: "closing the terminal ends a private session and stops its tunnel" (before: "the session
was killed where it stood instead of shutting down") and "closing the terminal during private
setup frees the setup lock" (before: "the setup lock outlived the closed terminal").

### 4. Medium: a remote lock left by a dead process blocked every later command

`lib/remote/state.js`. A lock was an empty folder, so a lock whose holder had died looked the same
as one in use. Fix: the folder holds a record of its owner: the PID, the computer (and on Linux
the PID namespace) where that PID means something, and a token made for that one acquisition. A
lock is cleared only when its record names a process on this computer that has ended. One process
clears at a time, and it reads the token again right before it removes anything. A holder signs
the folder with an exclusive create and releases only a folder that still holds its own token.

Every other lock stays in place: one with no record or an unreadable one (its age proves nothing,
so the first version's rule that took such a lock after 10 seconds is gone), one taken on another
computer, and one whose PID is running or cannot be checked. The refusal then names the lock
folder and says to delete it by hand if no spar remote command is running. A lock left by an
earlier version has no record, so it needs that one manual step.

Check: "a remote lock left by a process that died is cleared, and a live holder keeps it". Before
the fix: "Another remote operation is in progress." Its last assertion used to expect an old lock
with no record to be taken. It now expects the refusal, because that takeover was finding 3 of the
review below.

### 5. Medium: `--no-history` matches left the agent CLIs running after an interrupt

`bin/spar.js`. The signal handlers were installed only when match history was on. The agent CLIs
run in their own process group, so with `--no-history` a Ctrl-C, SIGTERM or closed terminal ended
spar and left Claude Code or Codex running. In a code match the CLI could keep editing the
checkout. Ctrl-\ had the same effect in every match. Fix: the handlers are always installed, and
Ctrl-\ is handled too (exit code 131).

Checks: "Ctrl-C with --no-history still stops the agent CLI it started" and "Ctrl-\ with
--no-history still stops the agent CLI it started". Before the fix, both: "the agent CLI kept
running after spar was interrupted".

### 6. Medium: a stale bridge record could break every remote command

`lib/remote/cli.js`. After a crash or power loss the state file keeps the old bridge PID. If that
PID later belonged to another account's process, every `spar remote` command, including `stop`
and `reset`, failed with a raw `kill EPERM`. Fix: a PID spar may not signal is not the bridge.

Check: "a recorded bridge PID that now belongs to another account counts as stopped". Before the
fix: "kill EPERM".

### 7. Low: a prompt at the end of input ended spar silently

`lib/ui.js`. Ctrl-D, or piped input that ran out, closed the prompt without an answer. The match
never continued, and spar exited with code 0, with no report and no final history record. Fix: the
end of input counts as no answer, the same as Ctrl-C at a prompt.

Check: "a prompt that reaches the end of input answers like Ctrl-C instead of ending spar without
a report". Before the fix: "the prompt never answered".

### 8. Low: an OpenRouter reply cut off by a provider error was used as the answer

`lib/openrouter.js`. OpenRouter reports a failure after the reply has started inside the stream,
because the HTTP status is already 200. spar ignored it and passed the half reply to the other
side as if it were complete. Fix: the turn fails with the provider's message, and the match stops
early like it does for any failed turn.

Check: "an OpenRouter reply cut off by a provider error is reported, not passed on as the
answer". Before the fix the match carried on without any error. The first version of this check
also expected exit code 1. spar's rule for a turn that fails once an answer stands is "Stopped
early" with exit 0, so the check now asserts that instead.

### 9. Low: the remote connector received local folder paths

`lib/hub/mcp-tools.js`. Search results, messages, segments and resume context carry
`imported_from`, the absolute path of the file a conversation was imported or captured from. A
remote client saw the full path, including the account name in it. Fix: remote tools return the
file name only. Local tools are unchanged.

Check: "the remote connector names a source file without the folder it sits in". Before the fix:
"the connector received a local folder path".

## Review of the fixes

An independent review of the nine fixes raised nine findings. Each was checked against the code.
Each real one got a check in `test/audit.js` that failed before its fix, for the reason it tests.

1. **High, fixed: clearing a dead lock could take a live one.** Between reading the old record
   and checking its PID, the lock could be released and taken by a live process, which then lost
   it. A release also removed whatever folder was there. Fix: the token, the second look before
   removal and the release of one's own lock only (fix 4 above). Checks: "a lock that changes
   hands while its old holder is being checked stays with its new holder" (before: "a lock held
   by a live process was cleared and taken") and "a holder releases only its own lock, not one
   that another process has taken since" (before: "the release removed a lock that belonged to
   another live process").
2. **High, fixed: a PID from another computer was checked here.** With the remote folder on a
   shared home or mounted into a container, a live holder elsewhere looked dead. Fix: the record
   names where its PID is valid, and a lock from anywhere else is never cleared. Check: "a lock
   taken on another computer is never cleared from here" (before: "a PID from another computer
   was checked here, and the lock was cleared").
3. **Medium, fixed: a holder that stalled before signing lost its lock after 10 seconds, then
   signed over the next holder's record.** Fix: no lock is taken because of its age, and signing
   is an exclusive create. A failed signing removes the folder it made. Check: "a lock is never
   taken from a holder that has not signed it yet, and a holder never signs over another record"
   (before: "the lock of a holder that was still starting was taken").
4. **Medium, fixed, not run on Windows: a record that could not be read, or a folder that could
   not be removed, stopped the command with a raw file error.** Fix: both count as a lock in use,
   so the retry loop keeps working. Check, with the errors injected: "a lock whose record cannot
   be read, or whose folder cannot be removed, counts as in use" (before: "reading the record
   failed with EBUSY and the command stopped with that error").
5. **Medium, fixed: a stop killed the real client the moment its launcher ended, and a later
   close signalled a process group that was already gone.** Fix: see fix 1 above. Checks: "a
   graceful stop gives the client behind a launcher its grace period, and ends a client that
   ignores it when the period is over" (before: "the client was killed as soon as its launcher
   ended, without its grace period") and "closing a tunnel that already ended on its own sends no
   signal to its old process group" (before: the closer sent SIGTERM to the old group ID).
6. **Medium, fixed with stand-ins: Windows teardown.** A `taskkill` that
   could not start ended spar with an unhandled error. Now the child is killed directly instead.
   The exit hooks started `taskkill` and exited at once, which on Windows can end `taskkill` too.
   They now wait for it, for at most 3 seconds. Check: "on Windows a taskkill that cannot start
   does not end spar, and an exit waits for taskkill (stand-ins)" (before: the script died on the
   unhandled error). Neither ran on Windows.
7. **Low, not real: the SIGHUP handler was said to break `nohup spar remote start --private`.**
   Node resets an inherited ignored signal to its default when it starts, so `nohup` never kept a
   Node process alive. A probe in the suite confirmed it on Node 25: a plain Node script started
   with `nohup` was ended by SIGHUP. Before fix 3 a bridge under `nohup` was killed where it stood
   when the terminal closed. Now it stops its tunnel and exits cleanly. No code changed. To keep a
   bridge up after the terminal closes, use `tmux`, `setsid`, launchd or systemd.
8. **Low, fixed: three more shapes of a reply cut off by an error were missed.** A finish reason
   of `error` with no error object, an error that is plain text, and an error on a last line with
   no line break. Check: "an OpenRouter reply cut off without an error object, with a plain text
   error or on an unfinished last line is reported too" (before: "a reply that ended with
   finish_reason "error" was used as the answer").
9. **Low, fixed: a source recorded with a separator at its end reached the connector as an empty
   name.** Check: "the remote connector names a source recorded with a separator at its end"
   (before: "the source name came out empty").

The suite itself changed too. It used to hand the real home folder to what it started, and
`players list` and the hub's queue replay listed folders under `~/.spar` when they existed. It now
gives everything a throwaway home.

## Checked and found sound

- Private mode scopes grants through temporary views over the real tables, and allows the global
  grant only with `--all-projects`.
- OAuth: approval is bound to the owner's local command, PKCE with S256, CSRF protection on the
  consent form, single-use codes, refresh rotation with replay detection, and revocation.
- Every MCP tool checks the current grant on each call.
- Project files stay inside their registered folders, and reads verify the stored sha256.
- The match ledger's revision guard and the replay of queued snapshots.
- Redaction runs before text reaches SQLite, the search index or the pending queue.
- Imports and captures run inside transactions.

## Not verified

- Nothing here ran on Windows, or against the real Tailscale, cloudflared, Claude Code, Codex or
  Antigravity CLIs. The tunnel checks use a stand-in launcher script on POSIX, and the private
  mode checks use the fake runtime. The Windows path of fix 1 (`taskkill /T /F`) is untested.
- Checks 1, 2, 3 and 5 need real signals and are skipped on Windows. So are the two tunnel checks
  from the review of the fixes.
- The Windows changes from the review of the fixes (file errors around the lock, `taskkill`) were
  checked with injected errors and a stand-in platform only.
- The first round ran `npm test` with the real home folder. The runs for the review of the fixes
  used a throwaway home. Nobody read `~/.spar` by hand.
