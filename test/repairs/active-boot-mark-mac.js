'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const cp = require('node:child_process');
const origSpawn = cp.spawnSync;
const origUptime = os.uptime;
const origRead = fs.readFileSync;
const origPlatform = process.platform;
function load(platform, spawnImpl, uptime, readImpl) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  cp.spawnSync = spawnImpl;
  os.uptime = () => uptime;
  fs.readFileSync = readImpl || origRead;
  delete require.cache[require.resolve('../../lib/active.js')];
  return require('../../lib/active.js');
}
try {
  const linux = load('linux', origSpawn, 100, (p, ...a) =>
    p === '/proc/sys/kernel/random/boot_id' ? 'id-A\n' : origRead(p, ...a));
  assert.strictEqual(linux.predatesBoot({ pid: 1, boot: 'id-A', uptime: 100 }), false);
  assert.strictEqual(linux.predatesBoot({ pid: 1, boot: 'id-B', uptime: 100 }), true);
  const darwinCalls = [];
  const darwin = load('darwin', (file, args) => {
    darwinCalls.push([file, args]);
    return { status: 0, stdout: 'BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB\n' };
  }, 500);
  assert.strictEqual(
    darwin.predatesBoot({ boot: 'darwin:AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA', uptime: 5 }), true);
  assert.strictEqual(
    darwin.predatesBoot({ boot: 'darwin:BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB', uptime: 5 }), false);
  assert.strictEqual(darwin.predatesBoot({ uptime: 5 }), false);
  assert.deepStrictEqual(darwinCalls, [['/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']]]);
  const failed = load('darwin', () => ({ status: 1, stdout: '' }), 500);
  assert.strictEqual(
    failed.predatesBoot({ boot: 'darwin:AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA', uptime: 5 }), false);
  assert.strictEqual(failed.predatesBoot({}), false);
  const errorCalls = [];
  const errored = load('darwin', (file, args) => {
    errorCalls.push([file, args]);
    return { status: 1, stdout: 'error' };
  }, 500);
  assert.strictEqual(
    errored.predatesBoot({ boot: 'darwin:AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA', uptime: 5 }), false);
  assert.strictEqual(
    errored.predatesBoot({ boot: 'darwin:BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB', uptime: 5 }), false);
  assert.deepStrictEqual(errorCalls, [['/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']]]);
} finally {
  cp.spawnSync = origSpawn;
  os.uptime = origUptime;
  fs.readFileSync = origRead;
  Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
  delete require.cache[require.resolve('../../lib/active.js')];
}
