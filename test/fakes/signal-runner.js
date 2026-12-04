'use strict';
// Starts a command, waits until it is ready (a file has content, or its output matches a pattern),
// sends one signal to that process only, and reports how it ended. For tests that need a real
// signal instead of a simulated one.
const fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');

function main() {
  const { command, readyFile, readyPattern, signal, stdin = 'ignore', wait = 10_000 } = JSON.parse(process.env.SIGNAL_RUNNER);
  const child = spawn(command[0], command.slice(1), { stdio: [stdin, 'pipe', 'pipe'] });
  const pattern = readyPattern && new RegExp(readyPattern);
  let output = '';
  let signalled = false;
  let reported = false;
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const ready = () => {
    if (!readyFile) return pattern.test(output);
    try { return fs.readFileSync(readyFile, 'utf8').trim() !== ''; } catch { return false; }
  };
  const poll = setInterval(() => {
    if (signalled || !ready()) return;
    signalled = true;
    child.kill(signal);
  }, 20);
  const giveUp = setTimeout(() => child.kill('SIGKILL'), wait);
  child.on('exit', (code, ended) => {
    clearInterval(poll);
    clearTimeout(giveUp);
    const report = () => {
      if (reported) return;
      reported = true;
      process.stdout.write(JSON.stringify({ code, signal: ended, signalled, output }), () => process.exit(0));
    };
    // The rest of the output arrives before 'close'. A process the command left behind can hold
    // the pipe open, so the wait for it is short.
    setTimeout(report, 500);
    child.once('close', report);
  });
}

function signalWhenReady(command, { env, cwd, ...options }) {
  const result = spawnSync(process.execPath, [__filename], {
    cwd, encoding: 'utf8', timeout: 30_000, env: { ...env, SIGNAL_RUNNER: JSON.stringify({ command, ...options }) },
  });
  if (result.status !== 0) throw new Error('Signal runner failed: ' + (result.stderr || result.error?.message));
  return JSON.parse(result.stdout);
}

if (require.main === module) main();
else module.exports = { signalWhenReady };
