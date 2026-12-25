'use strict';
// Notices that nobody reads stdout any more while nothing is being written to it. Node reports a closed
// pipe only at the next write, so a silent player would keep running.
const fs = require('fs');
const childProcess = require('child_process');

// Linux accepts a write of nothing on a closed pipe, so a helper asks the kernel. POLLERR on the write end
// of a pipe means that no reader is left. The helper writes one word to its own pipe to spar (fd 3), never
// to stdout, and ends on its own when spar is gone.
const POLL = `import os, select, sys
spar = int(sys.argv[1])
p = select.poll()
p.register(1, 0)
p.register(3, 0)
while os.getppid() == spar:
    for fd, event in p.poll(500):
        if fd == 1 and event & select.POLLERR:
            os.write(3, b'closed')
        os._exit(0)
`;
const UNWATCHED = 'spar cannot watch stdout here: a silent player is stopped only at its next write.';

// Calls onClosed once when the reader of a piped stdout is gone. Returns a function that ends the watch.
// Only a sure sign counts: a helper that fails or ends unclear stops nothing. warn gets one line when no
// helper can watch. Windows is not watched: an empty write there can look like the end of the text to the
// reader. The other options stand in for the system in tests.
function watchOutput(onClosed, { warn = () => {}, platform = process.platform, spawn = childProcess.spawn,
  exists = fs.existsSync, stat, pythons = ['/usr/bin/python3', '/bin/python3'], tails = ['/usr/bin/tail', '/bin/tail'] } = {}) {
  if (platform === 'win32') return () => {};
  try { stat ??= fs.fstatSync(1); } catch { return () => {}; }
  if (!stat.isFIFO() && !stat.isSocket()) return () => {};
  let helper, timer, stopped = false;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    process.off('exit', stop);
    const child = helper;
    helper = undefined;
    child?.kill('SIGKILL');
  };
  const closed = () => {
    if (stopped) return;
    stop();
    onClosed();
  };
  // A write of nothing fails on a closed socket, and on macOS on a closed pipe too. It sends nothing.
  timer = setInterval(() => {
    try { fs.writeSync(1, ''); }
    catch (error) { if (['EPIPE', 'ECONNRESET'].includes(error.code)) closed(); }
  }, 200);
  timer.unref();
  process.on('exit', stop);
  if (platform !== 'linux' || !stat.isFIFO()) return stop;

  const unwatched = () => { if (!stopped) warn(UNWATCHED); };
  // Keeps a helper, and calls next once when it ends or cannot be started.
  const keep = (child, next) => {
    let over = false;
    const end = (...how) => {
      if (over || stopped) return;
      over = true;
      next(...how);
    };
    helper = child;
    child.on('error', () => end());
    child.on('close', (_code, signal) => end(signal));
    child.unref();
  };
  // GNU tail watches its output too, and ends with SIGPIPE when the reader is gone. Only that signal counts:
  // other versions of tail end normally.
  const watchWithTail = () => {
    const tail = tails.find(file => exists(file));
    if (!tail) return unwatched();
    try {
      keep(spawn(tail, ['-f', '--pid=' + process.pid, '/dev/null'], { stdio: ['ignore', 1, 'ignore'], env: {} }),
        signal => (signal === 'SIGPIPE' ? closed() : unwatched()));
    } catch { unwatched(); }
  };
  const python = pythons.find(file => exists(file));
  if (!python) watchWithTail();
  else {
    try {
      const child = spawn(python, ['-I', '-S', '-c', POLL, String(process.pid)], { stdio: ['ignore', 1, 'ignore', 'pipe'], env: {} });
      let said = '';
      child.stdio[3]?.on('data', data => {
        said += data;
        if (said.startsWith('closed')) closed();
      });
      child.stdio[3]?.on('error', () => {});
      child.stdio[3]?.unref?.();
      // 'close' comes after everything the helper wrote has been read, so the word cannot be missed.
      keep(child, watchWithTail);
    } catch { watchWithTail(); }
  }
  return stop;
}

module.exports = { watchOutput };
