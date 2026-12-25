'use strict';

require('./in-copy');
const fs = require('node:fs');
const path = require('node:path');
const child = require('node:child_process');
const net = require('node:net');
const store = require('../../lib/api-key-store');
if (process.platform !== 'win32') store.newRef = () => 'file';
require('./windows-dpapi');
const deny = () => {
  fs.writeFileSync(path.join(process.env.HOME, 'cloud-call'), 'unexpected call');
  throw new Error('Unexpected cloud call');
};
global.fetch = deny;
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options?.host !== '127.0.0.1') deny();
  return connect.apply(this, args);
};
const named = process.argv.indexOf('--players');
const localPlan = named >= 0 && process.argv[named + 1]?.split(',').every(id => id.startsWith('local:'));
const localMatch = process.argv.includes('--left') && !process.argv.includes('claude');
for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const launch = child[method];
  child[method] = (file, ...args) => {
    if ((localMatch || localPlan || fs.existsSync(path.join(process.env.HOME, 'local-only'))) &&
        /^(claude|codex|agy)(\.exe|\.cmd)?$/i.test(path.basename(file))) deny();
    return launch(file, ...args);
  };
}
