'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { isWorker, suite, verify, workers, longestFirst } = require('./shards');
const { ORDER_SHARES, orderCases, orderShare } = require('./history-orders');

const limit = Math.max(1, workers(process.env.SPAR_TEST_WORKERS) - Number(isWorker()));
if (require.main === module && process.env.SHARD_FIXTURE) {
  const isolateDir = process.env.SHARD_ISOLATE_DIR || null;
  const { check, ok, start } = suite(__filename, { timeout: 1500, isolateDir });
  check('healthy', () => ok('completed'));
  if (process.env.SHARD_FIXTURE === 'budget') {
    check('runner', () => {
      console.log('fixture slots ' + limit);
      console.log('runner forked ' + Boolean(process.send));
      ok('self check');
    });
  } else if (process.env.SHARD_FIXTURE === 'missing') {
    check('missing', () => process.exit(0));
  } else if (process.env.SHARD_FIXTURE === 'early') {
    check('early', () => { ok('started'); return new Promise(() => {}); });
  } else if (process.env.SHARD_FIXTURE === 'repeat') {
    check('repeat', () => ok('completed'));
  } else if (['drop', 'order', 'count'].includes(process.env.SHARD_FIXTURE)) {
    check('broken', () => {
      const send = process.send.bind(process);
      process.send = (message, ...args) => {
        if (message.check === 'second' && process.env.SHARD_FIXTURE === 'drop') return true;
        if (message.checks && process.env.SHARD_FIXTURE === 'order') message.checks.reverse();
        if (message.checks && process.env.SHARD_FIXTURE === 'count') message.count++;
        return send(message, ...args);
      };
      ok('first');
      ok('second');
    });
  } else if (process.env.SHARD_FIXTURE === 'fail') {
    check('first', () => { throw Error('first assertion'); });
    check('second', () => { console.log('second output'); process.exit(7); });
    check('empty', () => {});
    check('duplicate', () => { ok('same'); ok('same'); });
    check('hang', () => {
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit' });
      return new Promise(() => setInterval(() => {}, 1000));
    });
    if (process.platform !== 'win32') {
      check('signal', () => { process.kill(process.pid, 'SIGTERM'); return new Promise(() => {}); });
    }
  } else {
    check('another', () => { ok('a', ' took 12 ms'); ok('b'); });
  }
  start();
}

function fixture(mode, count, status, extraEnv = {}) {
  const run = spawnSync(process.execPath, [__filename], {
    env: { ...process.env, SPAR_TEST_NAMES: undefined, SHARD_FIXTURE: mode, SPAR_TEST_WORKERS: String(Math.min(count, limit)), ...extraEnv },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.ifError(run.error);
  const output = run.stdout + run.stderr;
  assert.equal(run.status, status, output);
  assert.match(output, /✓ completed/);
  return output;
}

module.exports = () => {
  assert.equal(workers(undefined, 1), 1);
  assert.equal(workers(undefined, 2), 1);
  assert.equal(workers(undefined, 4), 2);
  assert.equal(workers(undefined, 8), 4);
  assert.equal(workers(undefined, 16), 4);
  assert.equal(workers('', 8), 4);
  assert.equal(workers('1'), 1);
  assert.equal(workers('6'), 6);
  assert.throws(() => workers('0'));
  assert.throws(() => workers('-2'));
  assert.throws(() => workers('abc'));
  // The quarantine-orders parts together run every order exactly once.
  const shares = Array.from({ length: ORDER_SHARES }, (_, share) => orderShare(share));
  assert.equal(orderCases().length, 305);
  assert.equal(shares.reduce((sum, share) => sum + share.length, 0), 305);
  assert.deepEqual(shares.flat().map(String).sort(), orderCases().map(String).sort());
  // Each share has a part of its own.
  const registered = spawnSync(process.execPath, ['-e', `
    require(${JSON.stringify(require.resolve('../lib/hub/store'))}).sqlite = () => ({});
    const shards = require(${JSON.stringify(path.join(__dirname, 'shards.js'))});
    const names = [];
    shards.suite = () => ({ check: n => names.push(n), start: () => { console.log(JSON.stringify(names)); process.exit(0); }, ok: () => {} });
    require(${JSON.stringify(path.join(__dirname, 'test.js'))});
  `], { encoding: 'utf8', timeout: 15000 });
  assert.equal(registered.status, 0, registered.stderr);
  assert.deepEqual(JSON.parse(registered.stdout.trim()).filter(name => name.startsWith('quarantine-orders-')),
    shares.map((_, share) => 'quarantine-orders-' + (share + 1)));

  verify(['a', 'b'], ['b', 'a']);
  assert.throws(() => verify(['a', 'a'], ['a']), /duplicate registration/);
  assert.throws(() => verify(['a', 'b'], ['a']), /missing checks: b/);
  assert.throws(() => verify(['a', 'b'], ['a', 'a']), /duplicate/);

  for (const count of [1, 2]) {
    const out = fixture('pass', count, 0);
    assert.match(out, /✓ a took 12 ms/);
    assert.match(out, /Wall time \d+\.\d+s\. Slowest parts:/);
    assert.match(out, /3 checks passed in 2\/2 parts/);
  }

  // Coordinator launched via fork() (process.send already set) still runs as coordinator.
  const forked = spawnSync(process.execPath, ['-e', `
    const { fork } = require('node:child_process');
    const child = fork(${JSON.stringify(__filename)}, [], {
      silent: true,
      env: { ...process.env, SPAR_TEST_NAMES: undefined, SHARD_FIXTURE: 'pass', SPAR_TEST_WORKERS: '${Math.min(2, limit)}' },
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('close', code => { process.stdout.write(out); process.exit(code ?? 1); });
  `], { encoding: 'utf8', timeout: 30000 });
  assert.equal(forked.status, 0, forked.stdout + forked.stderr);
  assert.match(forked.stdout, /3 checks passed in 2\/2 parts/);

  assert.match(fixture('missing', 2, 1), /missing checks: missing/);

  for (const mode of ['drop', 'order', 'count']) {
    assert.match(fixture(mode, 2, 1), /check report mismatch/);
  }
  assert.match(fixture('early', 2, 1), /missing checks: early/);
  assert.match(fixture('repeat', 2, 1), /duplicate or unexpected check: completed/);
  assert.deepEqual(['lint', 'runs', 'unknown'].sort(longestFirst), ['unknown', 'runs', 'lint']);

  assert.deepEqual(['unknown', 'weekly', 'runs'].sort(longestFirst), ['weekly', 'unknown', 'runs']);

  const isolateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-shards-iso-'));
  try {
    const output = fixture('fail', 3, 1, { SHARD_ISOLATE_DIR: isolateDir });
    const expected = ['first assertion', 'second output', 'no checks: empty',
      'duplicate or unexpected check: same', 'FAILED timeout', 'failed parts ('];
    if (process.platform !== 'win32') expected.push('FAILED SIGTERM');
    for (const reason of expected) {
      assert.ok(output.includes(reason), `expected ${JSON.stringify(reason)} in:\n${output}`);
    }
    assert.deepEqual(fs.readdirSync(isolateDir), [], 'parent cleans up isolated dirs even after timeout SIGKILL');
    const file = path.join(isolateDir, 'names');
    for (const count of [1, 2, 3]) {
      const budget = Math.min(count, limit);
      const out = fixture('budget', count, 0, { SPAR_TEST_NAMES: file });
      assert.match(out, /1 checks passed in 2\/2 parts/);
      assert.match(out, /runner self tests: 1/);
      assert.equal(fs.readFileSync(file, 'utf8'), 'completed\n');
      assert.ok(out.includes('fixture slots ' + Math.max(1, budget - 1)), out);
      if (budget === 1) assert.match(out, /runner forked false/);
      fs.unlinkSync(file);
    }
    for (const count of [1, 2]) {
      fixture('pass', count, 0, { SPAR_TEST_NAMES: file });
      assert.equal(fs.readFileSync(file, 'utf8'), 'a\nb\ncompleted\n');
      fs.unlinkSync(file);
    }
  } finally {
    fs.rmSync(isolateDir, { recursive: true, force: true });
  }

  // Platform-gated parts that would run zero checks on Windows must not register there.
  const winReg = spawnSync(process.execPath, ['-e', `
    Object.defineProperty(process, 'platform', { value: 'win32' });
    delete process.getuid;
    Object.assign(require(${JSON.stringify(require.resolve('../lib/hub/store'))}), { sqlite: () => null, plainSqlite: () => null });
    const shards = require(${JSON.stringify(path.join(__dirname, 'shards.js'))});
    const names = [];
    shards.suite = () => ({ check: n => names.push(n), start: () => { console.log(JSON.stringify(names)); process.exit(0); }, ok: () => {} });
    require(${JSON.stringify(path.join(__dirname, 'test.js'))});
  `], { encoding: 'utf8', timeout: 15000 });
  assert.equal(winReg.status, 0, winReg.stderr);
  const winNames = JSON.parse(winReg.stdout.trim());
  assert.ok(winNames.includes('remote') && !winNames.includes('ledger'));
  assert.ok(!winNames.includes('gemini') && !winNames.includes('anthropic-reservation'),
    'Windows must not register zero-check POSIX-only parts: ' + winNames.join(', '));
};

if (require.main === module && !process.env.SHARD_FIXTURE) {
  module.exports();
  console.log('runner regressions passed');
}
