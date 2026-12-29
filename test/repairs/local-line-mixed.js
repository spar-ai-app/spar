'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');

const hash = value => createHash('sha256').update(value).digest('hex');

// Old code has no retry of its own, and a second call would lose its place in the line.
function patient() {
  if (process.platform !== 'win32') {
    return;
  }
  const wrap = (name, onlyJson) => {
    const original = fs[name];
    fs[name] = function (...args) {
      const start = Date.now();
      for (;;) {
        try {
          return original.apply(this, args);
        } catch (err) {
          if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'EBUSY')) {
            throw err;
          }
          if (onlyJson && (typeof args[1] !== 'string' || !args[1].endsWith('.json'))) {
            throw err;
          }
          if (Date.now() - start >= 2000) {
            throw err;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
    };
  };
  wrap('readFileSync', false);
  wrap('writeFileSync', false);
  wrap('rmSync', false);
  wrap('renameSync', true);
}

if (process.argv[2] === 'single') {
  patient();
  const base = process.argv[3];
  const oldSlot = require('../fixtures/local-slot-old');
  oldSlot.withSlot(base, undefined, () => new Promise(resolve => setTimeout(resolve, 10)), async () => {
    console.log('O');
    await new Promise(resolve => setTimeout(resolve, 100));
  }).then(() => {
    process.exit(0);
  }, err => {
    console.error(err);
    process.exit(1);
  });
} else if (process.argv[2] === 'child') {
  const kind = process.argv[3];
  const index = Number(process.argv[4]);
  const home = process.env.HOME || process.env.USERPROFILE;
  const wait10 = () => new Promise(resolve => setTimeout(resolve, 10));
  let ran = false;
  const run = async () => {
    if (ran) throw new Error('run called twice');
    ran = true;
    fs.mkdirSync(path.join(home, 'busy'));
    await new Promise(resolve => setTimeout(resolve, 20));
    fs.rmdirSync(path.join(home, 'busy'));
    fs.appendFileSync(path.join(home, 'done'), String(index) + '\n');
  };
  const base = 'local-line-mixed:children';
  if (kind === 'old') {
    const oldSlot = require('../fixtures/local-slot-old');
    const attempt = async () => {
      while (true) {
        try {
          await oldSlot.withSlot(base, undefined, wait10, run);
          process.exit(0);
        } catch (err) {
          if (!ran && err && err.code === 'local_queue' && process.platform === 'win32') {
            await new Promise(resolve => setTimeout(resolve, 20));
            continue;
          }
          console.error(err);
          process.exit(1);
        }
      }
    };
    attempt();
  } else {
    const newSlot = require('../../lib/local-slot');
    newSlot.setQueueClass(kind);
    newSlot.withSlot(base, undefined, wait10, run).then(() => {
      process.exit(0);
    }, err => {
      console.error(err);
      process.exit(1);
    });
  }
} else {
  (async () => {
    let home;
    try {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-local-line-mixed-'));
      if (process.platform !== 'win32') fs.chmodSync(home, 0o700);
      fs.mkdirSync(path.join(home, '.spar'), { mode: 0o700 });
      fs.mkdirSync(path.join(home, '.spar', 'api-keys'), { mode: 0o700 });
      process.env.HOME = home;
      process.env.USERPROFILE = home;

      const newSlot = require('../../lib/local-slot');
      const oldSlot = require('../fixtures/local-slot-old');
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const wait10 = () => new Promise(resolve => setTimeout(resolve, 10));

      function slotDir(base) {
        return path.join(home, '.spar', 'api-keys', 'local-slots', hash(base));
      }
      function ticketCount(base) {
        try {
          return fs.readdirSync(slotDir(base)).filter(name => /^\d+-.*\.json$/.test(name)).length;
        } catch {
          return 0;
        }
      }
      async function waitForCount(base, expected) {
        const start = Date.now();
        while (ticketCount(base) !== expected) {
          if (Date.now() - start > 5000) throw new Error('ticket count did not reach ' + expected);
          await sleep(5);
        }
      }
      async function waitForOrderLength(order, expected) {
        const start = Date.now();
        while (order.length !== expected) {
          if (Date.now() - start > 5000) throw new Error('order length did not reach ' + expected);
          await sleep(5);
        }
      }
      function makeGate() {
        let release;
        const promise = new Promise(resolve => { release = resolve; });
        return { promise, release };
      }
      function startNew(base, cls, name, order, hold, events) {
        newSlot.setQueueClass(cls);
        return newSlot.withSlot(base, undefined, wait10, async () => {
          order.push(name);
          if (events) events.push({ name, at: Date.now(), phase: 'start' });
          if (typeof hold === 'number') await sleep(hold);
          else if (hold) await hold;
          if (events) events.push({ name, at: Date.now(), phase: 'end' });
        });
      }
      function startOld(base, name, order, hold, events) {
        return oldSlot.withSlot(base, undefined, wait10, async () => {
          order.push(name);
          if (events) events.push({ name, at: Date.now(), phase: 'start' });
          if (typeof hold === 'number') await sleep(hold);
          else if (hold) await hold;
          if (events) events.push({ name, at: Date.now(), phase: 'end' });
        });
      }
      function startOldProcess(base, order) {
        const child = spawn(process.execPath, [__filename, 'single', base], { stdio: ['ignore', 'pipe', 'inherit'] });
        let seen = false;
        child.stdout.on('data', data => {
          if (!seen && String(data).includes('O')) {
            seen = true;
            order.push('O');
          }
        });
        return new Promise((resolve, reject) => {
          child.on('error', reject);
          child.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error('single process exited with code ' + code));
          });
        });
      }

      {
        const base = 'local-line-mixed:a';
        const order = [];
        const hGate = makeGate();
        const pGate = makeGate();
        const h = startNew(base, 'person', 'H', order, hGate.promise);
        await waitForCount(base, 1);
        const f = startNew(base, 'feeder', 'F', order, 0);
        await waitForCount(base, 2);
        const p = startNew(base, 'person', 'P', order, pGate.promise);
        await waitForCount(base, 3);
        hGate.release();
        await waitForOrderLength(order, 2);
        const o = startOldProcess(base, order);
        await waitForCount(base, 3);
        pGate.release();
        await Promise.all([h, f, p, o]);
        assert.deepEqual(order, ['H', 'P', 'F', 'O']);
      }

      {
        const base = 'local-line-mixed:b';
        const order = [];
        const hGate = makeGate();
        const h = startNew(base, 'person', 'H', order, hGate.promise);
        await waitForCount(base, 1);
        const f = startNew(base, 'feeder', 'F', order, 0);
        await waitForCount(base, 2);
        const o = startOldProcess(base, order);
        await waitForCount(base, 3);
        const p = startNew(base, 'person', 'P', order, 0);
        await waitForCount(base, 4);
        hGate.release();
        await Promise.all([h, f, o, p]);
        assert.deepEqual(order, ['H', 'F', 'O', 'P']);
      }

      {
        const base = 'local-line-mixed:c';
        const order = [];
        const events = [];
        const oGate = makeGate();
        const o = startOld(base, 'O', order, oGate.promise, events);
        await waitForCount(base, 1);
        const p = startNew(base, 'person', 'P', order, 0, events);
        await waitForCount(base, 2);
        oGate.release();
        await Promise.all([o, p]);
        assert.deepEqual(order, ['O', 'P']);
        const oEnd = events.find(event => event.name === 'O' && event.phase === 'end');
        const pStart = events.find(event => event.name === 'P' && event.phase === 'start');
        assert.ok(pStart.at >= oEnd.at);
      }

      {
        const kinds = ['person', 'factory', 'feeder', 'old'];
        const children = [];
        for (let i = 0; i < 20; i++) {
          children.push(spawn(process.execPath, [__filename, 'child', kinds[i % kinds.length], String(i)], { stdio: 'inherit' }));
        }
        let timeout;
        const timeoutPromise = new Promise((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('children did not finish within 60 seconds')), 60000);
        });
        let exits;
        try {
          exits = await Promise.race([
            Promise.all(children.map(child => new Promise((resolve, reject) => {
              child.on('error', reject);
              child.on('close', code => resolve(code));
            }))),
            timeoutPromise
          ]);
        } finally {
          clearTimeout(timeout);
        }
        exits.forEach((code, i) => {
          assert.equal(code, 0, kinds[i % kinds.length] + ' child ' + i + ' exited with code ' + code);
        });
        const done = fs.readFileSync(path.join(home, 'done'), 'utf8').trim().split('\n').filter(Boolean);
        const expectedDone = exits.map((_code, i) => String(i)).sort((a, b) => Number(a) - Number(b));
        assert.deepEqual(done.slice().sort((a, b) => Number(a) - Number(b)), expectedDone);
        assert.equal(new Set(done).size, done.length);
      }

      console.log('ok');
    } finally {
      if (home) fs.rmSync(home, { recursive: true, force: true });
    }
  })().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
