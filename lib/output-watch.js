'use strict';
// Notices that nobody reads stdout any more while nothing is being written to it. Node reports a closed
// pipe only at the next write, so a silent player would keep running.
const fs = require('fs');
const { spawn } = require('child_process');

// Calls onClosed once when the reader of a piped stdout is gone. Returns a function that ends the watch.
// Windows is not watched: an empty write there can look like the end of the text to the reader.
function watchOutput(onClosed) {
  if (process.platform === 'win32') return () => {};
  let stat;
  try { stat = fs.fstatSync(1); } catch { return () => {}; }
  if (!stat.isFIFO() && !stat.isSocket()) return () => {};
  let helper, timer;
  const stop = () => {
    clearInterval(timer);
    process.off('exit', stop);
    const child = helper;
    helper = undefined;
    child?.kill('SIGKILL');
  };
  const closed = () => {
    stop();
    onClosed();
  };
  // A write of nothing fails on a closed socket, and on macOS on a closed pipe too. It sends nothing.
  timer = setInterval(() => {
    try { fs.writeSync(1, ''); }
    catch (error) { if (['EPIPE', 'ECONNRESET'].includes(error.code)) closed(); }
  }, 200);
  timer.unref();
  // Linux accepts a write of nothing on a closed pipe. GNU tail watches its output for this and ends with
  // SIGPIPE. It prints nothing, and it ends with this process.
  const tail = process.platform === 'linux' && stat.isFIFO() && ['/usr/bin/tail', '/bin/tail'].find(file => fs.existsSync(file));
  if (tail) {
    helper = spawn(tail, ['-f', '--pid=' + process.pid, '/dev/null'], { stdio: ['ignore', 1, 'ignore'], env: {} });
    helper.on('error', () => {});
    helper.on('exit', (_code, signal) => { if (helper && signal === 'SIGPIPE') closed(); });
    helper.unref();
  }
  process.on('exit', stop);
  return stop;
}

module.exports = { watchOutput };
