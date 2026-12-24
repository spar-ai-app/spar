'use strict';

// What a long-running spar remote start does with an install made under its feet: the sign-in handler
// must come from the new files only, and a new version that did not start is tried again. The installs
// are copies of this spar with made-up changes. Most cases use stand-in workers, so only the front and
// the files it loads are real; the upgrade cases start real workers.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const source = path.join(__dirname, '..');
const frontPath = require.resolve('../lib/remote/front');

function makeInstall() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-remote-update-'));
  const install = path.join(root, 'spar install');
  fs.mkdirSync(install);
  for (const name of ['package.json', 'lib']) {
    fs.cpSync(path.join(source, name), path.join(install, name), { recursive: true });
  }
  return { root, install };
}

let bump = 0;
function edit(install, name, change) {
  const file = path.join(install, ...name.split('/'));
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const after = change(before);
  assert.notEqual(after, before, 'the made-up update changed nothing in ' + name);
  fs.writeFileSync(file, after);
  const future = new Date(Date.now() + 60_000 * ++bump);
  fs.utimesSync(file, future, future);
}
const append = text => before => before + '\n' + text + '\n';
const swap = (from, to) => before => before.replace(from, to);

async function withEnv(values, work) {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { return await work(); }
  finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// The front takes spawn when it loads, so it is loaded again with the stand-in in place.
async function withFront(spawn, env, work) {
  const realSpawn = childProcess.spawn;
  return withEnv(env, async () => {
    childProcess.spawn = spawn;
    delete require.cache[frontPath];
    let front;
    try { front = require(frontPath); }
    finally { childProcess.spawn = realSpawn; delete require.cache[frontPath]; }
    return work(front);
  });
}

// behave(child) says what a worker does with its init message: 'ready' or 'exit'.
function fakeWorkers(behave = () => 'ready') {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    children.push(child);
    child.pid = 5000 + children.length;
    child.connected = true;
    child.requests = 0;
    child.stderr = { setEncoding() { return this; }, on() {} };
    const close = () => {
      if (!child.connected) return;
      child.connected = false;
      child.emit('close', 0);
    };
    child.kill = () => queueMicrotask(close);
    child.send = (message, callback) => {
      queueMicrotask(() => callback?.());
      const say = reply => queueMicrotask(() => child.emit('message', reply));
      if (message.type === 'init') {
        if (behave(children.length) === 'exit') queueMicrotask(close);
        else say({ type: 'ready', version: '1.0.0', pid: child.pid, tracksWork: true });
      } else if (message.type === 'runs') say({ type: 'runs', count: 0 });
      else if (message.type === 'request') {
        say({ type: 'response', reqId: message.reqId, status: 200, body: String(child.pid) });
        say({ type: 'settled', reqId: message.reqId, count: 0 });
      } else if (message.type === 'retire') {
        say({ type: 'drained' });
        setImmediate(close);
      } else if (message.type === 'stop') queueMicrotask(close);
      return true;
    };
    return child;
  };
  return { spawn, children };
}

function frontOptions(root, install, extra = {}) {
  const logs = [];
  const details = [];
  const { openHub } = require('../lib/hub/store');
  const dir = path.join(root, 'hub');
  const db = openHub(dir);
  return {
    logs, details, db, dir,
    options: {
      root: install,
      initPayload: { activation: { dir, mode: 'RUNS' } },
      oauthOptions: { db, store: {}, issuer: 'https://meadow.example.invalid', run: 'made-up', mode: 'RUNS', print: () => {} },
      onLog: text => logs.push(text),
      onDetail: text => details.push(text),
      ...extra
    }
  };
}

// Two checks: an install counts once it read the same twice.
async function check(front) {
  await front.checkNow();
  await front.checkNow();
}

async function newFunctionUsedAtLoad(ok) {
  const { root, install } = makeInstall();
  const workers = fakeWorkers();
  await withFront(workers.spawn, { SPAR_REMOTE_CHECK_MS: '0' }, async ({ createRemoteFront }) => {
    const { options, logs, details, db } = frontOptions(root, install);
    const front = createRemoteFront(options);
    try {
      await front.start();
      const before = front.oauth;
      edit(install, 'lib/hub/quarantine.js', append('module.exports.madeUpAtLoad = () => 7;'));
      edit(install, 'lib/hub/store.js', append("module.exports.seven = require('./quarantine').madeUpAtLoad();"));
      await check(front);
      assert.equal(logs.join('\n'), 'switched to updated server.', details.join(''));
      assert.notEqual(front.oauth, before);
    } finally {
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  ok('an update that adds a function to another file, used at load, is picked up whole');
}

async function newFunctionUsedLater(ok) {
  const { root, install } = makeInstall();
  const workers = fakeWorkers();
  await withFront(workers.spawn, { SPAR_REMOTE_CHECK_MS: '0' }, async ({ createRemoteFront }) => {
    const { options, logs, details, db } = frontOptions(root, install);
    const front = createRemoteFront(options);
    try {
      await front.start();
      // oauth.sync requires the other file only when the bridge calls it, long after the load.
      edit(install, 'lib/hub/quarantine.js', append("module.exports.madeUpLater = () => 'later';"));
      edit(install, 'lib/remote/oauth.js', swap('return { authenticate, handle, sync, session,',
        "return { authenticate, handle, sync: () => require('../hub/quarantine').madeUpLater(), session,"));
      await check(front);
      assert.equal(logs.join('\n'), 'switched to updated server.', details.join(''));
      assert.equal(front.oauth.sync({ clients: [] }), 'later');
    } finally {
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  ok('a file an updated handler requires only later is the new one too');
}

// The loader itself, in its own process so that it can force garbage collection.
function generationsStayApart(ok) {
  const { root, install } = makeInstall();
  try {
    const script = path.join(root, 'generations.js');
    fs.writeFileSync(script, `'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadOAuth } = require(${JSON.stringify(frontPath)});
const install = process.argv[2];
const later = path.join(install, 'lib', 'made-up-later.js');
const store = path.join(install, 'lib', 'hub', 'store.js');
const source = fs.readFileSync(store, 'utf8');
fs.writeFileSync(store, source + "\\nmodule.exports.late = () => require('../made-up-later');\\n");
const release = value => value.dispose?.();
const listeners = () => JSON.stringify([process, process.stdout, process.stderr, process.stdin]
  .map(target => target.eventNames().map(name => [String(name), target.listenerCount(name)]).sort()));
(async () => {
  const processCache = Object.keys(require.cache).sort();
  fs.writeFileSync(later, "module.exports = 'first';");
  const first = loadOAuth(install);
  fs.writeFileSync(later, "module.exports = 'second';");
  const second = loadOAuth(install);
  // Neither has read the file yet. Each gets the one installed when it was loaded.
  fs.writeFileSync(later, "module.exports = 'third';");
  assert.equal(second.hub.late(), 'second');
  assert.equal(first.hub.late(), 'first');
  assert.notEqual(first.hub, second.hub);
  assert.deepEqual(Object.keys(require.cache).sort(), processCache, 'the process cache is left as it was');
  fs.writeFileSync(store, "throw new Error('made-up broken store');");
  assert.throws(() => loadOAuth(install), /made-up broken store/);
  assert.deepEqual(Object.keys(require.cache).sort(), processCache, 'also after a load that fails');
  fs.writeFileSync(store, source);
  release(first);
  release(second);
  const settled = listeners();
  const old = [];
  for (let i = 0; i < 20; i++) {
    const generation = loadOAuth(install);
    const db = generation.hub.openHub(path.join(install, '..', 'hub'), { recover: false });
    generation.createOAuth({ issuer: 'https://meadow.example.invalid', db, store: {}, mode: 'RUNS' });
    old.push(new WeakRef(generation.hub.openHub), new WeakRef(generation.createOAuth));
    db.close();
    release(generation);
  }
  assert.equal(listeners(), settled, 'old generations leave no listeners behind');
  for (let i = 0; i < 10; i++) { await new Promise(resolve => setImmediate(resolve)); global.gc(); }
  // Node may hold the one compiled last. Every earlier one must be gone, so memory does not grow.
  assert.equal(old.slice(0, -2).filter(ref => ref.deref()).length, 0, 'old generations are collected');
})().catch(error => { console.error(error); process.exit(1); });
`);
    const flags = process.execArgv.filter(flag => flag === '--experimental-sqlite');
    const result = childProcess.spawnSync(process.execPath, [...flags, '--expose-gc', script, install],
      { encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(result.stderr.includes('MaxListeners'), false, result.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  ok('each sign-in handler generation keeps its own files and old ones are collected');
}

async function failsForGood(ok) {
  const { root, install } = makeInstall();
  const workers = fakeWorkers();
  let now = 1_000_000;
  await withFront(workers.spawn, { SPAR_REMOTE_CHECK_MS: '0' }, async ({ createRemoteFront }) => {
    const { options, logs, details, db } = frontOptions(root, install, { clock: () => now });
    const front = createRemoteFront(options);
    const oauthFile = path.join(install, 'lib', 'remote', 'oauth.js');
    const oauthSource = fs.readFileSync(oauthFile, 'utf8');
    try {
      await front.start();
      const handler = front.oauth;
      edit(install, 'lib/remote/oauth.js',
        append('throw new Error(`made-up failure under ${require(\'node:os\').homedir()}/notes`);'));
      await check(front);
      assert.equal(workers.children.length, 2);
      // No time passes: nothing is tried again, however often the front looks.
      for (let i = 0; i < 50; i++) await front.checkNow();
      assert.equal(workers.children.length, 2);
      const tries = [];
      for (let second = 0; second < 2 * 3600; second += 5) {
        now += 5000;
        const spawned = workers.children.length;
        await front.checkNow();
        if (workers.children.length > spawned) tries.push(second);
      }
      assert.ok(tries.length >= 4, 'it is tried again: ' + tries.join(' '));
      assert.ok(tries.filter(at => at < 3600).length <= 8, 'first hour: ' + tries.join(' '));
      assert.ok(tries.filter(at => at >= 3600).length <= 4, 'second hour: ' + tries.join(' '));
      assert.equal(front.oauth, handler, 'the running handler stays');
      assert.equal((await front.dispatch({})).body, String(workers.children[0].pid));
      assert.equal(logs.length, 1, logs.join('\n'));
      assert.match(logs[0], /did not start, so the running one stays in use.*tried again/);
      const detail = details.join('');
      assert.match(detail, /Could not load the remote sign-in handler: made-up failure under ~\/notes/);
      assert.match(detail, /at .*oauth\.js:\d+/);
      assert.equal(detail.includes(os.homedir()), false, detail);
      assert.equal(details.length, 1, detail);
      // The same installed files work on a later try, as after a passing fault.
      fs.writeFileSync(oauthFile, oauthSource);
      await check(front);
      assert.equal(logs.at(-1), 'switched to updated server.');
    } finally {
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  ok('a new version that keeps failing is tried at growing pauses, with one log line');
}

// The worker dies and cannot be started again. It is tried again by itself, at growing pauses.
async function crashedAndCannotStart(ok) {
  const { root, install } = makeInstall();
  let broken = true;
  const workers = fakeWorkers(number => number > 1 && broken ? 'exit' : 'ready');
  let now = 1_000_000;
  await withFront(workers.spawn, { SPAR_REMOTE_CHECK_MS: '0' }, async ({ createRemoteFront }) => {
    const { options, logs, db } = frontOptions(root, install, { clock: () => now });
    const front = createRemoteFront(options);
    try {
      await front.start();
      workers.children[0].kill();
      await delay(100);
      assert.equal((await front.dispatch({})).unavailable, 'front_no_worker');
      for (let second = 0; second < 3600; second += 5) {
        now += 5000;
        await front.checkNow();
      }
      assert.ok(workers.children.length >= 5 && workers.children.length <= 10, String(workers.children.length));
      assert.equal(logs.length, 2, logs.join('\n'));
      assert.match(logs[1], /could not restart\. It is tried again/);
      broken = false;
      now += 3600_000;
      await front.checkNow();
      assert.equal(logs.length, 3, logs.join('\n'));
      assert.match(logs[2], /the updated server started/);
      assert.equal((await front.dispatch({})).body, String(workers.children.at(-1).pid));
    } finally {
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  ok('a worker that cannot be restarted is tried again by itself');
}

async function passingFault(ok) {
  const { root, install } = makeInstall();
  let failures = 0;
  const workers = fakeWorkers(number => number > 1 && failures++ < 2 ? 'exit' : 'ready');
  let now = 1_000_000;
  await withFront(workers.spawn, { SPAR_REMOTE_CHECK_MS: '0' }, async ({ createRemoteFront }) => {
    const { options, logs, db } = frontOptions(root, install, { clock: () => now });
    const front = createRemoteFront(options);
    try {
      await front.start();
      edit(install, 'lib/hub/quarantine.js', append('// made-up update'));
      await check(front);
      for (let i = 0; i < 20 && workers.children.length < 4; i++) {
        now += 30_000;
        await front.checkNow();
      }
      assert.equal(workers.children.length, 4, logs.join('\n'));
      assert.deepEqual(logs.map(line => /did not start/.test(line) ? 'failed' : line),
        ['failed', 'switched to updated server.']);
      assert.equal((await front.dispatch({})).body, String(workers.children[3].pid));
    } finally {
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  ok('a new version that failed in passing is used on a later try without new files');
}

// A made-up next version of the data: one more step, which takes slow milliseconds.
function slowUpgrade(install, slow, failure = '') {
  const { schemaVersion } = require('../lib/hub/store');
  edit(install, 'lib/hub/store.js', before => before
    .replace(`schemaVersion = ${schemaVersion}`, `schemaVersion = ${schemaVersion + 1}`)
    .replace('          migrate(db, from);\n', `          migrate(db, from);
          if (from === ${schemaVersion}) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${slow});
            ${failure}
            db.prepare('INSERT INTO migrations VALUES (${schemaVersion + 1}, ?)').run(now());
          }
`));
  return schemaVersion;
}

async function upgradeCase({ startLimit, upgradeLimit, slow, failure }, work) {
  const { root, install } = makeInstall();
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  const children = [];
  const realSpawn = childProcess.spawn;
  const spawn = (...args) => {
    const child = realSpawn(...args);
    children.push(child);
    return child;
  };
  const env = {
    HOME: home, USERPROFILE: home, SPAR_REMOTE_CHECK_MS: '0', SPAR_REMOTE_START_MS: String(startLimit),
    SPAR_REMOTE_UPGRADE_MS: String(upgradeLimit)
  };
  await withFront(spawn, env, async ({ createRemoteFront }) => {
    let now = 1_000_000;
    const { options, logs, details, db, dir } = frontOptions(root, install, { clock: () => now });
    const front = createRemoteFront(options);
    const version = () => db.prepare('SELECT max(version) AS version FROM migrations').get().version;
    try {
      await front.start();
      const from = slowUpgrade(install, slow, failure);
      await front.checkNow();
      await work({ front, children, logs, details, dir, version, from, advance: ms => { now += ms; } });
    } finally {
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

async function slowUpgradeFinishes(ok) {
  await upgradeCase({ startLimit: 4000, upgradeLimit: 60_000, slow: 6000 }, async context => {
    const { front, children, logs, details, version, from } = context;
    const reload = front.checkNow();
    // A request does not wait out the whole upgrade: after the start limit the running worker answers.
    await delay(500);
    const began = performance.now();
    await front.prepare();
    assert.ok(performance.now() - began < 5500, 'a request waited for the whole upgrade');
    assert.equal(children[0].exitCode, null);
    assert.equal(front.generation, 1);
    await reload;
    assert.deepEqual(logs, ['switched to updated server.'], details.join(''));
    assert.equal(front.generation, 2);
    assert.equal(children.length, 2);
    assert.equal(version(), from + 1);
  });
  ok('a new version that needs longer than the start limit to upgrade the data is let finish');
}

async function upgradeBeyondTheLimit(ok) {
  await upgradeCase({ startLimit: 4000, upgradeLimit: 5000, slow: 60_000 }, async context => {
    const { front, children, logs, dir, version, from, advance } = context;
    await front.checkNow();
    assert.equal(children.length, 2);
    // The kill rolls the one transaction back.
    assert.equal(version(), from);
    for (let i = 0; i < 20; i++) {
      advance(3600_000);
      await front.checkNow();
    }
    assert.equal(children.length, 2, 'an upgrade is not cut short again and again');
    assert.equal(logs.length, 1, logs.join('\n'));
    assert.match(logs[0], /still updating its data.*not tried again/);
    assert.equal(front.generation, 1);
    assert.ok(fs.readdirSync(dir).filter(name => name.endsWith('.bak')).length <= 1);
  });
  ok('an upgrade past the upper limit is stopped once, rolled back and not repeated');
}

// The made-up step fails every time. Each automatic try would otherwise keep one more full copy.
async function failingUpgradeKeepsOneCopy(ok) {
  const failure = "throw new Error('made-up upgrade failure');";
  await upgradeCase({ startLimit: 10_000, upgradeLimit: 60_000, slow: 0, failure }, async context => {
    const { front, children, logs, dir, version, from, advance } = context;
    await front.checkNow();
    for (let i = 0; i < 3; i++) {
      advance(3600_000);
      await front.checkNow();
    }
    assert.ok(children.length >= 4, 'it is tried again');
    assert.equal(logs.length, 1, logs.join('\n'));
    assert.equal(version(), from);
    assert.equal(fs.readdirSync(dir).filter(name => /\.(bak|partial)$/.test(name)).length, 1,
      fs.readdirSync(dir).join(' '));
  });
  ok('automatic tries of an upgrade that fails keep one backup copy, not one each');
}

module.exports = async function testRemoteUpdate(ok = console.log) {
  await newFunctionUsedAtLoad(ok);
  await newFunctionUsedLater(ok);
  generationsStayApart(ok);
  await failsForGood(ok);
  await passingFault(ok);
  await crashedAndCannotStart(ok);
  await slowUpgradeFinishes(ok);
  await upgradeBeyondTheLimit(ok);
  await failingUpgradeKeepsOneCopy(ok);
};
module.exports.cases = {
  newFunctionUsedAtLoad, newFunctionUsedLater, generationsStayApart, failsForGood, passingFault, crashedAndCannotStart,
  slowUpgradeFinishes, upgradeBeyondTheLimit, failingUpgradeKeepsOneCopy
};
