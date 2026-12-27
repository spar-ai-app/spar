'use strict';
if (process.platform === 'win32') { console.log('skipped: needs a shell script as launcher'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
process.env.HOME = home;
const binDir = path.join(home, 'bin');
fs.mkdirSync(binDir);
const agyPath = path.join(binDir, 'agy');
fs.writeFileSync(agyPath, '#!/bin/sh\necho 1.6.1\n');
fs.chmodSync(agyPath, 0o755);
process.env.PATH = binDir + path.delimiter + (process.env.PATH || '');
Object.defineProperty(process, 'platform', { value: 'darwin' });

const { cliVersion } = require('../../lib/run.js');
const agents = require('../../lib/agents.js');
const origEnsure = agents.ensureAgentapi;

assert.strictEqual(cliVersion('agy'), '1.6.1');

let eexistCalls = 0;
agents.ensureAgentapi = function () {
  eexistCalls += 1;
  if (eexistCalls === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
  return null;
};
assert.strictEqual(cliVersion('agy'), '1.6.1');

agents.ensureAgentapi = function () {
  throw new Error('launcher is a folder');
};
let stderr = '';
const origWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = function (chunk) {
  stderr += Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
  return true;
};
assert.strictEqual(cliVersion('agy'), null);
process.stderr.write = origWrite;
assert.ok(stderr.includes('launcher is a folder'));

agents.ensureAgentapi = origEnsure;
fs.writeFileSync(agyPath, '#!/bin/sh\nexit 1\n');
fs.chmodSync(agyPath, 0o755);
assert.strictEqual(cliVersion('agy'), null);
