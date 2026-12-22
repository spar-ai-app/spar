'use strict';

// Load before installing signal handlers. Node opens these streams lazily and
// opening a TTY for the first time after hangup can block cleanup on macOS.
const terminals = process.platform === 'win32' ? [] : [process.stdout, process.stderr].filter(stream => stream.isTTY);

let closed = false;
function closeTerminal() {
  closed = true;
  for (const stream of terminals) stream.write = () => true;
}

// Diagnostics redirected to a file or pipe still work after a hangup.
function report(message) {
  if (!closed || !terminals.includes(process.stderr)) require('fs').writeSync(2, message + '\n');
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
