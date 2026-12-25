'use strict';

const { spawn } = require('node:child_process');

// runCli starts this supervisor as the POSIX process-group leader. Losing the
// MCP server closes IPC even after a hard kill and ends all the provider started.
if (typeof process.send !== 'function') process.exit(2);
const argv = process.argv.slice(2);
const windowsJob = argv[0] === '--windows-job';
if (windowsJob) argv.shift();
// The last ID is this launch's own. Earlier ones belong to the turns this spar runs inside.
// A CT-6c launch has none: its root launcher ends what the player started.
const turnId = (process.env.SPAR_TURN_ID ?? '').split(',').pop();
const tracker = windowsJob || process.platform === 'win32' || !turnId ? null :
  require('./turn-processes').turnProcesses(turnId);
tracker?.start({ pid: process.pid }, { sample: false });
let player;
const terminate = () => {
  if (windowsJob) process.exit(1);
  // Freeze the player first. This process cannot freeze its whole group, because it is in it.
  try { if (tracker) { player?.kill('SIGSTOP'); tracker.end(); } }
  finally { process.kill(-process.pid, 'SIGKILL'); }
};
process.once('disconnect', terminate);
if (!process.connected) terminate();

if (argv[0]?.startsWith('--lease-until=')) {
  // This process keeps running when the MCP owner is suspended. Use the last
  // confirmed hub heartbeat to end the player before its profile can be acquired.
  let timer;
  const renew = deadline => {
    if (!Number.isFinite(deadline) || deadline <= Date.now()) terminate();
    clearTimeout(timer);
    timer = setTimeout(terminate, deadline - Date.now());
    timer.unref();
  };
  renew(Number(argv.shift().slice('--lease-until='.length)));
  process.on('message', message => {
    if (!windowsJob || message?.start !== true) renew(message?.deadline);
  });
}

const launchOptions = windowsJob ? JSON.parse(argv.shift()) : { windowsHide: true };
const [file, ...args] = argv;
const start = () => {
  // A Windows job inherits the prepared environment passed to this supervisor.
  const child = spawn(file, args, { ...launchOptions, env: require('./run').playerEnv(), stdio: 'inherit', shell: false });
  player = child;
  child.once('error', () => process.exit(1));
  child.once(windowsJob ? 'exit' : 'close', code => process.exit(code ?? 1));
};
if (windowsJob) {
  const onStart = message => {
    if (message?.start !== true) return;
    process.removeListener('message', onStart);
    start();
  };
  process.on('message', onStart);
} else start();
