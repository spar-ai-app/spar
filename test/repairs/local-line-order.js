'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const hash = value => createHash('sha256').update(value).digest('hex');

(async () => {
  let home;
  const children = [];
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-local-line-'));
    if (process.platform !== 'win32') fs.chmodSync(home, 0o700);
    fs.mkdirSync(path.join(home, '.spar'), { mode: 0o700 });
    fs.mkdirSync(path.join(home, '.spar', 'api-keys'), { mode: 0o700 });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const { withSlot, classFrom, setQueueClass } = require('../../lib/local-slot');

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const wait10 = () => new Promise(resolve => setTimeout(resolve, 10));
    let seq = 0;
    function freshBase(label) {
      seq += 1;
      return 'local-line-order:' + label + ':' + seq;
    }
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
        if (Date.now() - start > 3000) throw new Error('ticket count did not reach ' + expected);
        await sleep(5);
      }
    }
    function makeGate() {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      return { promise, release };
    }
    function startTurn(base, cls, name, order, hold) {
      setQueueClass(cls);
      return withSlot(base, undefined, wait10, async () => {
        order.push(name);
        if (typeof hold === 'number') await sleep(hold);
        else if (hold) await hold;
      });
    }
    function makeLive(overrides) {
      return Object.assign({
        pid: process.pid,
        boot: Date.now() - os.uptime() * 1000,
        host_hash: hash(os.hostname()),
        token: randomUUID(),
        acquired_at: null,
        heartbeat_at: Date.now(),
        queue_class: 'person',
        queued_at: Date.now()
      }, overrides);
    }
    function writeTicket(base, number, fields) {
      const dir = slotDir(base);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, number + '-' + fields.token + '.json');
      const temp = file + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(fields), { mode: 0o600 });
      fs.renameSync(temp, file);
      return file;
    }
    function rewriteTicket(file, change) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      change(data);
      const temp = file + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(temp, file);
    }
    function deadPid() {
      const child = spawnSync(process.execPath, ['-e', '']);
      if (!child.pid) throw new Error('child did not start');
      return child.pid;
    }

    async function case1() {
      const base = freshBase('rank');
      const order = [];
      const holderGate = makeGate();
      const holder = startTurn(base, 'person', 'holder', order, holderGate.promise);
      await waitForCount(base, 1);
      const feeder = startTurn(base, 'feeder', 'feeder', order, 5);
      await waitForCount(base, 2);
      const factory = startTurn(base, 'factory', 'factory', order, 5);
      await waitForCount(base, 3);
      const person1 = startTurn(base, 'person', 'person1', order, 5);
      await waitForCount(base, 4);
      const person2 = startTurn(base, 'person', 'person2', order, 5);
      await waitForCount(base, 5);
      holderGate.release();
      await Promise.all([holder, feeder, factory, person1, person2]);
      assert.deepEqual(order, ['holder', 'person1', 'person2', 'factory', 'feeder']);
    }

    async function case2() {
      const base = freshBase('holder');
      const order = [];
      const feederGate = makeGate();
      const feeder = startTurn(base, 'feeder', 'feeder', order, feederGate.promise);
      await waitForCount(base, 1);
      const person = startTurn(base, 'person', 'person', order, 5);
      await waitForCount(base, 2);
      await sleep(300);
      assert.deepEqual(order, ['feeder']);
      feederGate.release();
      await Promise.all([feeder, person]);
      assert.deepEqual(order, ['feeder', 'person']);
    }

    async function case3() {
      const agedBase = freshBase('aged');
      const agedFile = writeTicket(agedBase, 1, makeLive({ queue_class: 'feeder', queued_at: Date.now() - 301000 }));
      const agedOrder = [];
      const agedPerson = startTurn(agedBase, 'person', 'person', agedOrder, 5);
      await waitForCount(agedBase, 2);
      await sleep(300);
      assert.deepEqual(agedOrder, []);
      fs.rmSync(agedFile, { force: true });
      await agedPerson;
      assert.deepEqual(agedOrder, ['person']);

      const limit = freshBase('limit');
      writeTicket(limit, 1, makeLive({ queue_class: 'feeder', queued_at: Date.now() - 299000 }));
      const limitOrder = [];
      await startTurn(limit, 'person', 'person', limitOrder, 5);
      assert.deepEqual(limitOrder, ['person']);

      const fresh = freshBase('fresh');
      writeTicket(fresh, 1, makeLive({ queue_class: 'feeder', queued_at: Date.now() }));
      const freshOrder = [];
      await startTurn(fresh, 'person', 'person', freshOrder, 5);
      assert.deepEqual(freshOrder, ['person']);
    }

    async function case4() {
      const base = freshBase('legacy');
      const feederFile = writeTicket(base, 1, makeLive({ queue_class: 'feeder' }));
      const legacyFile = writeTicket(base, 2, makeLive({ queue_class: undefined }));
      const order = [];
      const person = startTurn(base, 'person', 'person', order, 5);
      await waitForCount(base, 3);
      await sleep(300);
      assert.deepEqual(order, []);
      fs.rmSync(feederFile, { force: true });
      await sleep(300);
      assert.deepEqual(order, []);
      fs.rmSync(legacyFile, { force: true });
      await person;
      assert.deepEqual(order, ['person']);
    }

    async function case5() {
      const base = freshBase('dead');
      const order = [];
      const holderGate = makeGate();
      const holder = startTurn(base, 'person', 'holder', order, holderGate.promise);
      await waitForCount(base, 1);
      const feeder = startTurn(base, 'feeder', 'feeder', order, 5);
      await waitForCount(base, 2);
      const deadFile = writeTicket(base, 3, makeLive({ pid: deadPid(), queue_class: 'person', acquired_at: Date.now() }));
      holderGate.release();
      await Promise.all([holder, feeder]);
      assert.deepEqual(order, ['holder', 'feeder']);
      assert.equal(fs.existsSync(deadFile), false);
    }

    async function case6() {
      const base = freshBase('moved');
      const aFile = writeTicket(base, 1, makeLive({ queue_class: 'person', acquired_at: Date.now() }));
      const bFile = writeTicket(base, 2, makeLive({ queue_class: 'person', acquired_at: null }));
      const movedCalls = [];
      const customWait = (ms, moved) => {
        movedCalls.push(moved);
        return new Promise(resolve => setTimeout(resolve, 10));
      };
      setQueueClass('feeder');
      const feeder = withSlot(base, undefined, customWait, async () => {});
      await waitForCount(base, 3);
      await sleep(300);
      assert.ok(movedCalls.length >= 2);
      assert.equal(movedCalls.some(Boolean), false);
      rewriteTicket(aFile, data => {
        data.state = 'waiting';
        data.heartbeat_at = Date.now();
      });
      await sleep(300);
      assert.equal(movedCalls.some(Boolean), false);
      fs.rmSync(aFile, { force: true });
      rewriteTicket(bFile, data => {
        data.acquired_at = Date.now();
        data.heartbeat_at = Date.now();
      });
      await sleep(300);
      assert.equal(movedCalls.filter(Boolean).length, 1);
      fs.rmSync(bFile, { force: true });
      await feeder;
    }

    async function case7() {
      const base = freshBase('concurrent');
      const classes = ['feeder', 'factory', 'person', 'feeder', 'factory', 'person', 'feeder', 'factory', 'person', 'feeder', 'factory', 'person'];
      let active = 0;
      let maxActive = 0;
      let completed = 0;
      const promises = classes.map(cls => {
        setQueueClass(cls);
        return withSlot(base, undefined, wait10, async () => {
          active += 1;
          if (active > maxActive) maxActive = active;
          await sleep(5);
          active -= 1;
          completed += 1;
        });
      });
      await Promise.all(promises);
      assert.equal(completed, 12);
      assert.equal(maxActive, 1);
    }

    function case8() {
      assert.equal(classFrom(undefined), 'person');
      assert.equal(classFrom(''), 'person');
      assert.equal(classFrom('  '), 'person');
      assert.equal(classFrom('factory'), 'factory');
      assert.equal(classFrom(' Feeder '), 'feeder');
      assert.equal(classFrom('person'), 'person');
      const warnings = [];
      assert.equal(classFrom('feedr', value => warnings.push(value)), 'feeder');
      assert.deepEqual(warnings, ['SPAR_QUEUE_CLASS must be person, factory or feeder. This order waits as feeder.']);
      assert.throws(() => setQueueClass('x'), Error);
      setQueueClass('person');
    }

    async function case9() {
      const lowerBase = freshBase('damaged-lower');
      writeTicket(lowerBase, 1, makeLive({ queue_class: 'feeder', acquired_at: null }));
      const lowerDir = slotDir(lowerBase);
      fs.mkdirSync(lowerDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(lowerDir, '5000-damaged.json'), 'null', { mode: 0o600 });
      setQueueClass('factory');
      await assert.rejects(withSlot(lowerBase, undefined, wait10, async () => {}), error => error && error.code === 'local_queue');

      const laterBase = freshBase('damaged-later');
      writeTicket(laterBase, 1, makeLive({ queue_class: 'feeder', acquired_at: null }));
      const holderFile = writeTicket(laterBase, 0, makeLive({ queue_class: 'person', acquired_at: Date.now() }));
      const order = [];
      const person = startTurn(laterBase, 'person', 'person', order, 5);
      await waitForCount(laterBase, 3);
      const laterDir = slotDir(laterBase);
      fs.writeFileSync(path.join(laterDir, '5000-damaged.json'), 'null', { mode: 0o600 });
      fs.rmSync(holderFile, { force: true });
      await sleep(80);
      assert.deepEqual(order, []);
      fs.rmSync(path.join(laterDir, '5000-damaged.json'), { force: true });
      await person;
      assert.deepEqual(order, ['person']);
    }

    async function case10() {
      const base = freshBase('array-class');
      const ticketFile = writeTicket(base, 1, makeLive({ queue_class: ['person'], acquired_at: null }));
      const order = [];
      const person = startTurn(base, 'person', 'person', order, 5);
      await waitForCount(base, 2);
      await sleep(300);
      assert.deepEqual(order, []);
      fs.rmSync(ticketFile, { force: true });
      await person;
      assert.deepEqual(order, ['person']);
    }

    async function case11() {
      const source = "const slot=require(" + JSON.stringify(require.resolve('../../lib/local-slot')) + ");slot.setQueueClass('person');slot.withSlot(process.argv[1],undefined,ms=>new Promise(r=>setTimeout(r,10)),()=>{console.log('running');return new Promise(()=>{setInterval(()=>{},1000);});});";
      function startChild(base) {
        const child = spawn(process.execPath, ['-e', source, base], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
        children.push(child);
        const closed = new Promise(resolve => child.once('close', resolve));
        let output = '';
        const running = new Promise((resolve, reject) => {
          child.stdout.setEncoding('utf8');
          child.stdout.on('data', chunk => {
            output += chunk;
            if (output.includes('running')) resolve();
          });
          child.once('error', reject);
        });
        return { child, closed, running };
      }

      const killedWhileRunningBase = freshBase('child-killed-running');
      const runningOrder = [];
      const holderGate = makeGate();
      const holder = startTurn(killedWhileRunningBase, 'person', 'holder', runningOrder, holderGate.promise);
      await waitForCount(killedWhileRunningBase, 1);
      const feeder = startTurn(killedWhileRunningBase, 'feeder', 'feeder', runningOrder, 5);
      await waitForCount(killedWhileRunningBase, 2);
      const runningChild = startChild(killedWhileRunningBase);
      await waitForCount(killedWhileRunningBase, 3);
      holderGate.release();
      await runningChild.running;
      assert.deepEqual(runningOrder.filter(name => name === 'feeder'), []);
      runningChild.child.kill('SIGKILL');
      await runningChild.closed;
      const feederStart = Date.now();
      await feeder;
      assert.ok(Date.now() - feederStart < 5000);
      await holder;

      const waitingBase = freshBase('child-killed-waiting');
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      setQueueClass('person');
      const waitingHolder = withSlot(waitingBase, undefined, wait10, async () => { await gate; });
      await waitForCount(waitingBase, 1);
      const waitingOrder = [];
      const waitingFeeder = startTurn(waitingBase, 'feeder', 'feeder', waitingOrder, 5);
      await waitForCount(waitingBase, 2);
      const waitingChild = startChild(waitingBase);
      await waitForCount(waitingBase, 3);
      waitingChild.child.kill('SIGKILL');
      await waitingChild.closed;
      release();
      const waitingStart = Date.now();
      await waitingFeeder;
      assert.ok(Date.now() - waitingStart < 5000);
      await waitingHolder;
    }

    await case1();
    await case2();
    await case3();
    await case4();
    await case5();
    await case6();
    await case7();
    case8();
    await case9();
    await case10();
    await case11();

    async function case12() {
      const base = freshBase('unreadable-higher-ticket');
      const order = [];
      writeTicket(base, 1, makeLive({ acquired_at: Date.now() }));
      const feeder = startTurn(base, 'feeder', 'feeder', order, 5);
      await waitForCount(base, 2);
      const ticket3 = writeTicket(base, 3, makeLive({ acquired_at: Date.now(), queue_class: 'person' }));
      const originalReadFileSync = fs.readFileSync;
      fs.readFileSync = function (...args) {
        if (args[0] === ticket3) throw Object.assign(new Error('busy'), { code: 'EIO' });
        return originalReadFileSync.apply(this, args);
      };
      try {
        for (const name of fs.readdirSync(slotDir(base))) {
          if (name.startsWith('1-')) fs.rmSync(path.join(slotDir(base), name));
        }
        await sleep(300);
        assert.deepEqual(order, []);
        fs.readFileSync = originalReadFileSync;
        await sleep(300);
        assert.deepEqual(order, []);
        fs.rmSync(ticket3, { force: true });
        await feeder;
        assert.deepEqual(order, ['feeder']);
      } finally {
        fs.readFileSync = originalReadFileSync;
      }
    }

    await case12();
    console.log('ok local line order');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    for (const child of children) child.kill('SIGKILL');
    if (home) fs.rmSync(home, { recursive: true, force: true });
  }
})();
