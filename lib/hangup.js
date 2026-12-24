'use strict';

// Load before installing signal handlers. Node opens these streams lazily and
// opening a TTY for the first time after hangup can block cleanup on macOS.
// Node reports a closed Windows console as SIGHUP too, but Windows ends the process itself.
// So its terminals keep Node's own behavior.
const terminals = process.platform === 'win32' ? [] : [process.stdout, process.stderr].filter(stream => stream.isTTY);

let closed = false;
function closeTerminal() {
  closed = true;
  for (const stream of terminals) stream.write = () => true;
}

const terminalGone = error => ['EIO', 'ENXIO', 'EPIPE', 'ERR_STREAM_DESTROYED'].includes(error?.code);

// A read or write can fail before Node delivers SIGHUP, or SIGHUP may never come.
// Leave the way SIGHUP does, once.
function onError(error) {
  if (!terminalGone(error)) {
    // Node throws an error only when nobody listens. Leave it to any other listener, as before.
    if (this.listenerCount('error') === 1) throw error;
    return;
  }
  if (closed) return;
  closeTerminal();
  if (!process.emit('SIGHUP', 'SIGHUP', 1)) exit(129);
  // The real signal can still arrive after the handlers are gone. It must not cut cleanup short.
  const handled = process.listeners('SIGHUP');
  process.on('SIGHUP', () => {});
  for (const listener of handled) process.off('SIGHUP', listener);
}

// Run first: Node removes a once listener before it runs, and onError must still count it.
for (const stream of terminals) stream.prependListener('error', onError);
// Check the descriptor first, so a piped stdin is not opened here.
if (process.platform !== 'win32' && require('tty').isatty(0)) process.stdin.prependListener('error', onError);

// At a normal end Node sets each terminal back. On Linux that fails for a terminal that is gone, and
// Node 18 and 20 then abort and lose the exit code. Node skips a descriptor that belongs to another
// file, so put the null device in place of the dead terminal. Exit hooks that run later can still
// write to it. The streams above are open by now, because opening one can replace its descriptor.
const { isatty } = require('tty');
const descriptors = process.platform === 'win32' ? [] : [0, 1, 2].filter(fd => isatty(fd)).map(fd => {
  const { dev, ino } = require('fs').fstatSync(fd);
  return { fd, dev, ino };
});
function releaseTerminals() {
  const fs = require('fs');
  const extra = [];
  // Open the null device once first. If that fails, close nothing. It also keeps a place free in the table.
  try { extra.push(fs.openSync(require('os').devNull, 'r+')); } catch { return; }
  for (const { fd, dev, ino } of descriptors) {
    try {
      const now = fs.fstatSync(fd);
      if (now.dev !== dev || now.ino !== ino) continue;
      // On Linux isatty() returns false for a dead terminal, so it alone decides.
      // On macOS it still returns true, so we also check whether we saw a close.
      if (isatty(fd) && (!closed || process.platform === 'linux')) continue;
      // Node has no dup2, so another thread could close or take this number between the check, the close
      // and the open. Nothing else in spar closes 0, 1 or 2, and its worker threads in lib/hub/sync.js
      // open only the hub, which SQLite never puts on these numbers. The timer thread of the search child
      // (lib/hub/search-process.js) runs code that opens nothing, in a process that never loads this file.
      // A test keeps it that way.
      fs.closeSync(fd);
      // Keep lower numbers busy until the null device takes this number.
      for (;;) {
        const opened = fs.openSync(require('os').devNull, 'r+');
        if (opened === fd) break;
        extra.push(opened);
        if (opened > fd) break;
      }
    } catch { /* Already closed. Node skips it too. */ }
  }
  for (const fd of extra) fs.closeSync(fd);
}
// Added now and not when the terminal closes: a hook added while exit hooks run would never run.
// Main thread only: a worker shares the descriptors, and its end is not the end of the process.
if (require('worker_threads').isMainThread && descriptors.length) process.once('exit', releaseTerminals);

// Diagnostics redirected to a file or pipe still work after a hangup.
function report(message) {
  const terminal = terminals.includes(process.stderr);
  if (closed && terminal) return;
  try { require('fs').writeSync(2, message + '\n'); }
  catch (error) {
    if (!terminal || !terminalGone(error)) throw error;
    // Callers are already on their way out.
    closeTerminal();
  }
}

function exit(code) {
  if (code === 129 && process.platform !== 'win32') {
    // Append only when cleanup is finished so even late exit hooks run first.
    // Avoid Node's native terminal reset on a disconnected TTY.
    process.once('exit', () => {
      process.removeAllListeners('SIGHUP');
      try { process.kill(process.pid, 'SIGHUP'); } catch { /* Fall through to exit 129. */ }
    });
  }
  process.exit(code);
}

module.exports = { closeTerminal, report, exit };
