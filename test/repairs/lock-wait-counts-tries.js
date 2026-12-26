'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { privateJson } = require('../../lib/private-json.js');
const { lockScope } = require('../../lib/anthropic-budget.js');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
try {
  const spar = path.join(home, '.spar');
  fs.mkdirSync(spar, { mode: 0o700 });

  const t0 = Date.now();
  const wrote = privateJson(home, 'usage').update(data => {
    data.count = 1;
    return data.count;
  });
  assert.strictEqual(wrote, 1);
  assert.ok(Date.now() - t0 < 2000);
  assert.deepStrictEqual(privateJson(home, 'usage').read(), { count: 1 });

  const lock = path.join(spar, 'usage.json.lock');
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(
    path.join(lock, 'owner'),
    JSON.stringify({ pid: process.pid, scope: lockScope(), token: 'x' }),
    { mode: 0o600 }
  );

  const lib = path.join(__dirname, '..', '..', 'lib', 'private-json.js');
  const child = spawnSync(process.execPath, ['-e', `
    const { privateJson } = require(${JSON.stringify(lib)});
    const real = Atomics.wait;
    Atomics.wait = (a, i, v) => real(a, i, v, 150);
    const start = Date.now();
    try {
      privateJson(${JSON.stringify(home)}, 'usage').update(() => {});
      process.stdout.write(JSON.stringify({ threw: false, ms: Date.now() - start }));
    } catch (err) {
      process.stdout.write(JSON.stringify({ threw: true, message: err.message, ms: Date.now() - start }));
    }
  `], { encoding: 'utf8', timeout: 8000 });

  assert.strictEqual(child.signal, null);
  assert.strictEqual(child.status, 0);
  const outcome = JSON.parse(child.stdout);
  assert.strictEqual(outcome.threw, true);
  assert.match(outcome.message, /still held/);
  assert.ok(outcome.ms < 4000);

  fs.rmSync(lock, { recursive: true, force: true });
  const again = privateJson(home, 'usage').update(data => {
    data.count = 2;
    return data.count;
  });
  assert.strictEqual(again, 2);
  assert.deepStrictEqual(privateJson(home, 'usage').read(), { count: 2 });
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
