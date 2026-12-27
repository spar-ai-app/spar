'use strict';
const assert = require('node:assert/strict');
const proxy = require('../../lib/egress-proxy');
const owner = require('../../lib/ct6c/owner');
const { confined } = require('../../lib/confine-mac.js');
const realStart = proxy.start;
const realRun = owner.run;
let current;
proxy.start = async () => ({ port: 12345, close() {} });
owner.run = async () => ({ result: current, files: {} });
async function expectOk(result) {
  current = result;
  let value;
  try {
    value = await confined('claude', {}, [], { web: false }, () => {});
  } catch (error) {
    assert.fail('unexpected throw: ' + error.message);
  }
  assert.deepEqual(value, result);
}
async function main() {
  try {
    await expectOk({ code: 0, stdout: 'ok', stderr: '' });
    await expectOk({ code: 0, stdout: 'ok', stderr: 'spar-player-launch: refused\n' });
    await expectOk({ code: 0, stdout: 'ok', stderr: 'sandbox-exec: denied\n' });
    current = { code: 3, stdout: '', stderr: 'spar-player-launch: refused arguments: x\n' };
    await assert.rejects(
      confined('claude', {}, [], { web: false }, () => {}),
      /player launcher refused the run/
    );
  } finally {
    proxy.start = realStart;
    owner.run = realRun;
  }
}
main().catch(error => { console.error(error); process.exit(1); });
