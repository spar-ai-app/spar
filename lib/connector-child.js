'use strict';

const { spawn } = require('node:child_process');

// runCli starts this supervisor as the POSIX process-group leader. Losing the
// MCP server closes IPC even after a hard kill and ends the provider's group.
if (typeof process.send !== 'function') process.exit(2);
const terminate = () => process.kill(-process.pid, 'SIGKILL');
process.once('disconnect', terminate);
if (!process.connected) terminate();

const [file, ...args] = process.argv.slice(2);
const child = spawn(file, args, { stdio: 'inherit', windowsHide: true });
child.once('error', () => process.exit(1));
child.once('close', code => process.exit(code ?? 1));
