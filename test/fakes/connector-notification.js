'use strict';

const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const original = childProcess.spawn;
childProcess.spawn = (file, args, options) => {
  if (file !== '/usr/bin/osascript') return original(file, args, options);
  fs.appendFileSync(path.join(process.env.FAKE_STATE, 'notice.log'), JSON.stringify(args) + '\n');
  const child = new EventEmitter();
  child.unref = () => {};
  return child;
};

if (process.env.FAKE_PROGRESS_WRITE_FAILURES && process.env.SPAR_MCP_WORKER === '1') {
  const write = process.stdout.write;
  const failed = new Set();
  process.stdout.write = function (line, callback) {
    if (typeof line !== 'string' || !line.includes('notifications/progress')) return write.apply(this, arguments);
    const message = JSON.parse(line);
    const token = message.method === 'notifications/progress' && message.params.progressToken;
    if (!['write-throw', 'write-error'].includes(token) || failed.has(token)) return write.apply(this, arguments);
    failed.add(token);
    fs.appendFileSync(path.join(process.env.FAKE_STATE, 'progress-write-failures.log'), token + '\n');
    const error = new Error('Simulated stdout failure');
    if (token === 'write-throw') throw error;
    queueMicrotask(() => {
      callback(error);
      this.emit('error', error);
    });
    return false;
  };
}
