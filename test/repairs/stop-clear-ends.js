'use strict';

// Runs the real stop-clear-keeps-new.js in child processes, with a stand-in for lib/stop.js.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const script = path.join(__dirname, 'stop-clear-keeps-new.js');
const stopFile = require.resolve('../../lib/stop.js');
const TROUBLE = 'made-up trouble';
const NAMES = [
  'first stop',
  'prompt of the changed clear',
  'second stop',
  'answer of the changed clear',
  'clear of the kept stop',
  'third stop',
  'clear of the brief stop',
  'wait for the watch',
];

// The source of this function becomes the preload file, so it can use nothing from outside itself.
function preload() {
  const files = require('node:fs');
  const Module = require('node:module');
  const plan = JSON.parse(process.env.STOP_CLEAR_PLAN);
  const seen = { written: null, called: null, rejected: null };
  const realWrite = process.stderr.write.bind(process.stderr);

  process.on('exit', () => {
    files.writeFileSync(plan.record, JSON.stringify({ ...seen, exit: performance.now() }));
  });

  process.stderr.write = (chunk, enc, cb) => {
    const done = typeof enc === 'function' ? enc : cb;
    const encoding = typeof enc === 'string' ? enc : undefined;
    if (seen.written === null) seen.written = performance.now();
    const finish = error => {
      if (seen.called === null) seen.called = performance.now();
      if (done) done(error);
    };
    if (plan.write === 'silent') return realWrite(chunk, encoding);
    if (plan.write === 'late') {
      setTimeout(() => realWrite(chunk, encoding, finish), 1000);
      return true;
    }
    return realWrite(chunk, encoding, finish);
  };

  let stop = null;
  let changes = 0;
  let watcher = null;
  let stops = 0;
  let clears = 0;

  async function addStop(reason) {
    stops += 1;
    if (stops === plan.badStop) {
      if (plan.how === 'never') await new Promise(() => {});
      if (plan.after) await new Promise(resolve => setTimeout(resolve, plan.after));
      seen.rejected = performance.now();
      throw new Error(plan.trouble);
    }
    if (stop) {
      changes += 1;
      return;
    }
    stop = { reason, when: new Date().toISOString() };
    if (watcher && !plan.deafWatch) {
      const tell = watcher;
      watcher = null;
      tell(Object.assign(new Error('spar is stopped.'), { code: 'SPAR_STOPPED' }));
    }
  }

  async function clearStop() {
    clears += 1;
    const bad = clears === plan.badClear;
    if (bad && plan.how === 'never') await new Promise(() => {});
    const before = changes;
    const data = new Promise(resolve => process.stdin.once('data', resolve));
    process.stdin.resume();
    process.stderr.write('Type resume to clear the stop:');
    await data;
    // The stream may still ask for more input right after the data; pause only after that.
    await new Promise(resolve => setImmediate(resolve));
    process.stdin.pause();
    if (bad && plan.how === 'resolve') return;
    if (changes !== before) throw new Error('Stop changed');
    stop = null;
  }

  const standIn = new Module(plan.stopFile);
  standIn.filename = plan.stopFile;
  standIn.loaded = true;
  standIn.exports = {
    command: args => (args[0] === '--clear' ? clearStop() : addStop(args[1])),
    state: () => (stop ? { ...stop } : null),
    watch: fn => {
      watcher = fn;
      return () => { watcher = null; };
    },
  };
  require.cache[plan.stopFile] = standIn;
}

function run(dir, preloadFile, number, item) {
  return new Promise(resolve => {
    const record = path.join(dir, `record-${number}.json`);
    const plan = { ...item.plan, record, stopFile, trouble: TROUBLE };
    const env = { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir, STOP_CLEAR_PLAN: JSON.stringify(plan) };
    const start = Date.now();
    const result = { code: null, err: '', ms: 0, killed: false, record: null, failed: null };
    const child = spawn(process.execPath, ['-r', preloadFile, script], { env, stdio: ['pipe', 'ignore', 'pipe'] });
    const killer = setTimeout(() => {
      result.killed = true;
      child.kill('SIGKILL');
    }, 40000);
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', text => { result.err += text; });
    child.on('error', error => {
      clearTimeout(killer);
      result.failed = error;
      resolve(result);
    });
    child.on('exit', code => {
      result.code = code;
      result.ms = Date.now() - start;
    });
    child.on('close', () => {
      clearTimeout(killer);
      if (fs.existsSync(record)) result.record = JSON.parse(fs.readFileSync(record, 'utf8'));
      resolve(result);
    });
    if (item.closeInput) child.stdin.end();
  });
}

const count = (text, part) => text.split(part).length - 1;

function checkFailure(result) {
  assert.equal(result.code, 1);
  assert.ok(result.ms < 10000, `took ${result.ms} ms`);
  assert.ok(result.err.includes('first stop'), 'the step is missing');
  assert.ok(result.err.includes(TROUBLE), 'the error is missing');
  assert.match(result.err, /\n\s+at /);
}

function checkWriteToExit(result) {
  assert.notEqual(result.record.written, null);
  const gap = result.record.exit - result.record.written;
  assert.ok(gap <= 2500, `${gap} ms from the report to the exit`);
}

function checkTimeLimit(result) {
  assert.equal(result.code, 1);
  assert.ok(result.ms >= 19000 && result.ms <= 26000, `took ${result.ms} ms`);
  assert.ok(result.err.includes('first stop'), 'the step is missing');
  checkWriteToExit(result);
}

function checkOneReport(result, hasTrouble) {
  assert.equal(result.code, 1);
  assert.equal(count(result.err, 'first stop'), 1);
  assert.equal(result.err.includes(TROUBLE), hasTrouble);
}

const cases = [
  { name: 'a) failure', plan: { badStop: 1 }, check: checkFailure },
  {
    name: 'b) late callback',
    plan: { badStop: 1, write: 'late' },
    check: result => {
      checkFailure(result);
      assert.notEqual(result.record.called, null);
      const gap = result.record.exit - result.record.called;
      assert.ok(gap < 500, `${gap} ms from the callback to the exit`);
    },
  },
  {
    name: 'c) no callback',
    plan: { badStop: 1, write: 'silent' },
    check: result => {
      checkFailure(result);
      checkWriteToExit(result);
    },
  },
  { name: 'd1) hang, input open', plan: { badStop: 1, how: 'never' }, check: checkTimeLimit },
  { name: 'd2) hang, input closed', plan: { badStop: 1, how: 'never' }, closeInput: true, check: checkTimeLimit },
  {
    name: 'e) failure after 17 seconds',
    plan: { badStop: 1, after: 17000, write: 'silent' },
    check: result => checkOneReport(result, true),
  },
  {
    name: 'e) failure after 21 seconds',
    plan: { badStop: 1, after: 21000, write: 'silent' },
    check: result => {
      checkOneReport(result, false);
      // Without this rejection before the exit, the run would not prove that the second ending is silent.
      assert.notEqual(result.record.rejected, null, 'the exit came before the rejection');
      assert.ok(result.record.written < result.record.rejected, 'the rejection came before the report');
      assert.ok(result.record.rejected < result.record.exit, 'the exit came before the rejection');
    },
  },
  {
    name: 'e) failure after 23 seconds',
    plan: { badStop: 1, after: 23000, write: 'silent' },
    check: result => checkOneReport(result, false),
  },
  ...[
    ['first stop', { badStop: 1 }],
    ['prompt of the changed clear', { badClear: 1, how: 'never' }],
    ['second stop', { badStop: 2 }],
    ['answer of the changed clear', { badClear: 1, how: 'resolve' }],
    ['clear of the kept stop', { badClear: 2, how: 'never' }],
    ['third stop', { badStop: 3 }],
    ['clear of the brief stop', { badClear: 3, how: 'never' }],
    ['wait for the watch', { deafWatch: true }],
  ].map(([step, plan]) => ({
    name: `f) ${step}`,
    plan,
    check: result => {
      assert.equal(result.code, 1);
      assert.deepEqual(NAMES.filter(name => result.err.includes(name)), [step]);
    },
  })),
  {
    name: 'g) all well',
    plan: {},
    check: result => {
      assert.equal(result.code, 0);
      assert.deepEqual(NAMES.filter(name => result.err.includes(name)), []);
      assert.ok(result.ms < 15000, `took ${result.ms} ms`);
    },
  },
];

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ends-'));
  try {
    const preloadFile = path.join(dir, 'preload.js');
    fs.writeFileSync(preloadFile, `'use strict';\n(${preload})();\n`);
    const results = await Promise.all(cases.map((item, number) => run(dir, preloadFile, number, item)));
    const failures = [];
    results.forEach((result, number) => {
      try {
        assert.equal(result.failed, null);
        assert.equal(result.killed, false, 'still alive after 40 seconds');
        assert.ok(result.record, 'the preload saved no times');
        cases[number].check(result);
      } catch (error) {
        failures.push(`${cases[number].name}: ${error.message}\ncode ${result.code}, ${result.ms} ms, standard error:\n${result.err}`);
      }
    });
    assert.equal(failures.length, 0, failures.join('\n\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
