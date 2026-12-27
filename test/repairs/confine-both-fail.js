'use strict';
if (process.platform === 'win32') { console.log('skipped: confined players run on macOS only'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
let stopStatus = 0;
const origSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = (command, args, options) => {
  const action = args && args[1];
  const status = action === 'stop' ? stopStatus : 0;
  return { status, stdout: '', stderr: '', pid: 1, signal: null, error: undefined };
};
const owner = require('../../lib/ct6c/owner.js');
function makeSite() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const launcher = path.join(tmp, 'launcher');
  fs.writeFileSync(launcher, '#!/bin/sh\n', { mode: 0o555 });
  fs.mkdirSync(path.join(tmp, 'runs', '_sparclaude1', 'in'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'runs', '_sparclaude1', 'out'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'cli', 'claude'), { recursive: true });
  const pinFile = path.join(tmp, 'cli-src');
  fs.writeFileSync(pinFile, 'x');
  const site = {
    root: tmp,
    launcher,
    locks: () => path.join(tmp, 'locks'),
    command: () => ({ command: 'fake', prefix: [] }),
    env: () => ({}),
  };
  return { tmp, site, pin: { digest: 'd1', files: [pinFile] } };
}
async function attempt(site, pin, launch) {
  try {
    const done = await owner.run({ provider: 'claude', pin, stage: () => [], launch, options: {}, outputs: [], site });
    return { done };
  } catch (error) { return { error }; }
}
(async () => {
  // 1 Dual failure
  {
    const { tmp, site, pin } = makeSite(); stopStatus = 1;
    const boom = new Error('launch boom');
    const { error } = await attempt(site, pin, async () => { throw boom; });
    assert.equal(error, boom);
    assert.equal(error.message, 'launch boom; the player user _sparclaude1 could not be stopped, so it was retired');
    assert.equal(fs.existsSync(path.join(tmp, 'locks', '_sparclaude1.retired')), true);
  }
  // 2 Stop-only failure
  {
    const { tmp, site, pin } = makeSite(); stopStatus = 1;
    const { error } = await attempt(site, pin, async () => ({ ok: true }));
    assert.equal(error.name, 'NotReady');
    assert.equal(error.message, 'the player user _sparclaude1 could not be stopped, so it was retired');
    assert.equal(fs.existsSync(path.join(tmp, 'locks', '_sparclaude1.retired')), true);
  }
  // 3 Try-only failure
  {
    const { tmp, site, pin } = makeSite(); stopStatus = 0;
    const { error } = await attempt(site, pin, async () => { throw new Error('launch boom'); });
    assert.equal(error.message, 'launch boom');
    assert.equal(fs.existsSync(path.join(tmp, 'locks', '_sparclaude1.retired')), false);
  }
  // 4 Valid
  {
    const { tmp, site, pin } = makeSite(); stopStatus = 0;
    const { done } = await attempt(site, pin, async () => ({ ok: true }));
    assert.deepEqual(done.result, { ok: true });
    assert.deepEqual(done.files, {});
    assert.equal(fs.existsSync(path.join(tmp, 'locks', '_sparclaude1.retired')), false);
  }
  childProcess.spawnSync = origSpawnSync;
})();
