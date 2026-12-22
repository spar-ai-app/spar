'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRunner } = require('../lib/api-player');
const budget = require('../lib/anthropic-budget');

module.exports = async ok => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-api-runner-'));
  const dir = path.join(root, 'ledger');
  const paths = { dir, windows: true, label: 'Fixture API', command: 'Configure the fixture budget.',
    file: path.join(dir, 'budget.json'), lock: path.join(dir, 'budget.lock'), log: path.join(dir, 'spend.log') };
  const secret = 'fixture-credential';
  const tainted = `Authorization: Bearer ${secret} and sk-ant-api03-fixture00000000000000000000000000`;
  const adapter = {
    provider: 'fixture-api', label: paths.label, catalog: {},
    prepare: ({ model }) => ({ model }),
    bound: () => 100,
    request: (_prepared, key) => ({ url: 'https://fixture.invalid/chat', method: 'POST', headers: { Authorization: key }, body: '{}' }),
    read: async response => ({ text: 'Cedar.', evidence: response.ok ? await response.json() : null }),
    actual: evidence => evidence?.cost ?? null,
  };
  const hook = 'SPAR_TEST_FIXTURE_API_BASE_URL';
  const savedBase = process.env[hook];
  const originalTimer = global.setTimeout;
  const originalError = console.error;
  const state = () => JSON.parse(fs.readFileSync(paths.file, 'utf8'));
  const spent = () => Math.round(state().spent_usd * budget.scale);
  const make = fetch => createRunner(adapter, { paths, keyReader: () => secret, fetch });
  const json = value => new Response(JSON.stringify(value));
  const run = (runner, extra) => runner.run({ model: 'fixture', messages: [], ...extra });
  const expectCharge = async (cost, action) => {
    const before = spent();
    const calls = state().calls;
    await action();
    assert.equal(spent() - before, cost);
    assert.equal(state().calls, calls + 1);
    const log = fs.readFileSync(paths.log, 'utf8');
    assert.equal(Math.round(JSON.parse(log.trim().split('\n').at(-1)).cost_usd * budget.scale), cost);
    assert.ok(!log.includes(secret) && !log.includes('Authorization') && !log.includes('sk-ant-api'));
  };
  try {
    delete process.env[hook];
    require('../lib/api-key-store').directory(dir, true);
    budget.configure(['--cap', '1', '--until', new Date(Date.now() + 2 * 3600000).toISOString()], () => {}, paths);
    await expectCharge(100, () => assert.rejects(run(make(async (_url, options) => {
      assert.equal(options.redirect, 'error');
      assert.ok(!fs.existsSync(paths.lock));
      return new Response(null, { status: 302, headers: { location: 'https://elsewhere.invalid' } });
    })), { message: 'Fixture API request failed.' }));
    await expectCharge(100, () => assert.rejects(run(make(async () => new Response(tainted, { status: 500 }))),
      { message: 'Fixture API request failed (HTTP 500).' }));
    await expectCharge(100, () => assert.rejects(run(make(async () => { throw new Error(tainted); })), error => {
      assert.equal(error.message, 'Fixture API request failed.');
      assert.equal(error.cause, undefined);
      return true;
    }));
    for (const evidence of [{}, { cost: -1 }, { cost: 0.5 }]) {
      await expectCharge(100, async () => assert.equal((await run(make(async () => json(evidence)))).cost, 100));
    }
    for (const timeout of [budget.requestTimeout, 120_000]) {
      let expire;
      let reason;
      global.setTimeout = (callback, ms, ...args) => {
        if (ms === timeout) expire = callback;
        return originalTimer(callback, ms, ...args);
      };
      const hang = signal => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reason = signal.reason.message;
          reject(signal.reason);
        }, { once: true });
        queueMicrotask(expire);
      });
      const waiting = timeout === budget.requestTimeout
        ? make(async (_url, { signal }) => hang(signal))
        : createRunner({ ...adapter, read: async (_response, { signal }) => hang(signal) },
          { paths, keyReader: () => secret, fetch: async () => json({ cost: 1 }) });
      await expectCharge(100, () => assert.rejects(run(waiting), { message: 'Fixture API request failed.' }));
      const late = createRunner({ ...adapter, read: async response => {
        expire();
        return adapter.read(response);
      } }, { paths, keyReader: () => secret, fetch: async () => json({ cost: 1 }) });
      await expectCharge(100, async () => {
        const reply = await run(late);
        assert.equal(reply.cost, 100);
        assert.equal(reply.failed, true);
      });
      assert.equal(reason, timeout === budget.requestTimeout
        ? 'Fixture API request timed out.' : 'Fixture API stopped sending data.');
      global.setTimeout = originalTimer;
    }
    const controller = new AbortController();
    // A cancel that cuts the read keeps the reservation, as a real aborted body stream does.
    const cutting = createRunner({ ...adapter, read: async (response, { signal }) => {
      signal.throwIfAborted();
      return adapter.read(response);
    } }, { paths, keyReader: () => secret, fetch: async () => {
      controller.abort(new Error(tainted));
      return json({ cost: 5 });
    } });
    await expectCharge(100, () => assert.rejects(run(cutting, { signal: controller.signal }),
      { message: 'Fixture API request cancelled.' }));
    const afterCancel = state();
    await assert.rejects(run(make(async () => assert.fail('cancelled request dispatched')),
      { signal: controller.signal }), { message: 'Fixture API request cancelled.' });
    assert.deepEqual(state(), afterCancel);
    const drained = new AbortController();
    const complete = createRunner({ ...adapter, read: async response => {
      const reply = await adapter.read(response);
      drained.abort(new Error(tainted));
      return reply;
    } }, { paths, keyReader: () => secret, fetch: async () => json({ cost: 5 }) });
    await expectCharge(5, () => assert.rejects(run(complete, { signal: drained.signal }),
      { message: 'Fixture API request cancelled.' }));
    // Windows does not sync directories. Inject failures after the first budget rename.
    if (process.platform !== 'win32') {
      let sent = 0;
      const request = () => run(make(async () => { sent++; return json({ cost: 37 }); }));
      const failSync = async (failures, onFirst, diskFull = false) => {
        const sync = fs.fsyncSync;
        let count = 0;
        fs.fsyncSync = fd => {
          const directory = fs.fstatSync(fd).isDirectory();
          if (diskFull && count === 1 && !directory) {
            throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
          }
          if (directory && failures.includes(++count)) {
            if (count === 1) onFirst?.();
            throw Object.assign(new Error('folder sync ' + count), { code: 'EIO' });
          }
          return sync(fd);
        };
        try { return await request(); }
        finally { fs.fsyncSync = sync; }
      };
      const before = state();
      assert.ok(before.spent_usd > 0);
      const waiting = path.join(root, 'waiting');
      let reader;
      await assert.rejects(failSync([1], () => {
        const execFile = require('util').promisify(require('child_process').execFile);
        reader = execFile(process.execPath, ['-e', `
          const fs = require('fs');
          const budget = require(process.argv[1]);
          const paths = JSON.parse(process.argv[2]);
          require('assert').throws(() => budget.lockSync(paths, 0), /budget is locked/);
          fs.writeFileSync(process.argv[3], 'waiting');
          const lock = budget.lockSync(paths);
          try { process.stdout.write(fs.readFileSync(paths.file)); }
          finally { budget.unlock(lock); }
        `, require.resolve('../lib/anthropic-budget'), JSON.stringify(paths), waiting]);
        const deadline = Date.now() + 5000;
        const sleep = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(waiting) && Date.now() < deadline) Atomics.wait(sleep, 0, 0, 10);
        assert.ok(fs.existsSync(waiting));
      }), /folder sync 1/);
      assert.equal(sent, 0);
      assert.deepEqual(JSON.parse((await reader).stdout), before);
      assert.deepEqual(state(), before);
      await expectCharge(37, request);
      assert.equal(sent, 1);
      ok('a waiting process sees prior spend after a failed reservation and a manual retry counts once');

      const prior = state();
      await assert.rejects(failSync([1, 2]), { message: 'folder sync 1' });
      assert.equal(sent, 1);
      assert.deepEqual(state(), prior);
      await expectCharge(37, request);
      assert.equal(sent, 2);
      ok('two failed folder syncs restore the prior balance and a manual retry counts once');

      const previous = state();
      await assert.rejects(failSync([1], undefined, true), /one unsent call may be counted/i);
      assert.equal(sent, 2);
      const charged = state();
      assert.equal(charged.calls, previous.calls + 1);
      assert.equal(spent(), Math.round(previous.spent_usd * budget.scale) + 100);
      const lock = budget.lockSync(paths);
      try { assert.deepEqual(state(), charged); }
      finally { budget.unlock(lock); }
      ok('a full disk before the undo rename leaves the unsent reservation charged and warns the caller');

      await expectCharge(37, () => failSync([2]));
      assert.equal(sent, 3);
      ok('a failed settlement folder sync keeps the actual spend');
    }
    process.env[hook] = 'http://localhost.example.invalid';
    const calls = state().calls;
    const local = make(async url => {
      assert.equal(url, 'http://127.0.0.1:8080/chat');
      return json({ cost: 150 });
    });
    await assert.rejects(run(local), /test endpoint must use HTTP on localhost or 127.0.0.1/);
    assert.equal(state().calls, calls);
    process.env[hook] = 'http://127.0.0.1:8080/';
    const warnings = [];
    console.error = message => warnings.push(message);
    await expectCharge(150, async () => assert.equal((await run(local)).cost, 150));
    assert.equal(budget.availability(0, paths).ok, false);
    assert.deepEqual(warnings, ['WARNING: Fixture API cost exceeded its reservation. The budget is now off.']);
    ok('API runner refuses redirects and remote test endpoints, sanitizes failures, retains uncertain debits and disables an overrun ledger');
  } finally {
    global.setTimeout = originalTimer;
    console.error = originalError;
    if (savedBase === undefined) delete process.env[hook];
    else process.env[hook] = savedBase;
    fs.rmSync(root, { recursive: true, force: true });
  }
};
