'use strict';

const { spawn } = require('node:child_process');

// runCli starts this supervisor as the POSIX process-group leader. Losing the
// MCP server closes IPC even after a hard kill and ends the provider's group.
if (typeof process.send !== 'function') process.exit(2);
const terminate = () => process.kill(-process.pid, 'SIGKILL');
process.once('disconnect', terminate);
if (!process.connected) terminate();

const argv = process.argv.slice(2);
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
  process.on('message', message => renew(message?.deadline));
}

const [file, ...args] = argv;
const child = spawn(file, args, { stdio: 'inherit', windowsHide: true });
child.once('error', () => process.exit(1));
child.once('close', code => process.exit(code ?? 1));
