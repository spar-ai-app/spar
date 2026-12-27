'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { privateJson } = require('../../lib/private-json.js');
const { lockScope } = require('../../lib/anthropic-budget.js');

function makeHome(withLockPid) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const dir = path.join(home, '.spar');
  fs.mkdirSync(dir, { mode: 0o700 });
  if (withLockPid !== undefined) {
    const lock = path.join(dir, 'usage.json.lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    const owner = path.join(lock, 'owner');
    fs.writeFileSync(owner, JSON.stringify({ pid: withLockPid, scope: lockScope(), token: 't' }), { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(owner, old, old);
  }
  return home;
}

function readUsage(home) {
  return JSON.parse(fs.readFileSync(path.join(home, '.spar', 'usage.json'), 'utf8'));
}

// Dead-owner lock with attempts: 0: clearing it must lead to a retry that succeeds.
{
  const home = makeHome(2147483647);
  assert.doesNotThrow(() => {
    privateJson(home, 'usage', { attempts: 0 }).update((d) => { d.x = 1; });
  });
  assert.deepEqual(readUsage(home), { x: 1 });
}

// Live-owner lock with attempts: 0: still gives up.
{
  const home = makeHome(process.pid);
  assert.throws(() => {
    privateJson(home, 'usage', { attempts: 0 }).update((d) => { d.x = 1; });
  }, /still held/);
}

// No lock present: ordinary valid update goes through and writes the file.
{
  const home = makeHome(undefined);
  assert.doesNotThrow(() => {
    privateJson(home, 'usage', { attempts: 0 }).update((d) => { d.x = 1; });
  });
  assert.equal(fs.readFileSync(path.join(home, '.spar', 'usage.json'), 'utf8'), '{"x":1}\n');
}
