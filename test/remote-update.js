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

// behave(number) says what a worker does with its init message: 'ready', 'ready-newer' (another
// version), 'exit', 'hang', 'upgrading' (says so and never gets ready), or what it writes to stderr
// before it exits: one text, or a list of the chunks it arrives in.
function fakeWorkers(behave = () => 'ready') {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    children.push(child);
    child.pid = 5000 + children.length;
    child.connected = true;
    child.requests = 0;
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => child.stderr;
    const upgrades = new EventEmitter();
    upgrades.setEncoding = () => upgrades;
    child.stdio = [null, null, child.stderr, null, upgrades];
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
        const does = behave(children.length);
        if (does === 'ready') say({ type: 'ready', version: '1.0.0', pid: child.pid, tracksWork: true });
        else if (does === 'upgrading') queueMicrotask(() => upgrades.emit('data', 'upgrading\n'));
        else if (does === 'ready-newer') say({ type: 'ready', version: '2.0.0', pid: child.pid, tracksWork: true });
        else if (does === 'exit') queueMicrotask(close);
        else if (does !== 'hang') queueMicrotask(() => {
          for (const chunk of [does].flat()) child.stderr.emit('data', chunk);
          close();
        });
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

// The processes a case starts. Its folder is removed only after each has really ended: on Windows a
// process that is still ending holds its files, and removing them fails.
function processes() {
  const started = [];
  return {
    add(child) {
      const one = { child, closed: false };
      one.end = new Promise(resolve => child.once('close', () => { one.closed = true; resolve(); }));
      started.push(one);
      return child;
    },
    // Resolves when every one has ended, its pipes too.
    async ended() { await Promise.all(started.map(one => one.end)); },
    remove(root) {
      const open = started.filter(one => !one.closed).map(one => one.child.pid);
      assert.deepEqual(open, [], 'the folder would be removed while these processes have not ended');
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  };
}

// Two checks: an install counts once it read the same twice.
async function check(front) {
  await front.checkNow();
  await front.checkNow();
}

async function until(done, what) {
  const deadline = Date.now() + 15_000;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error('not in time: ' + what);
    await delay(20);
  }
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

// Files change while a new worker's copy of them is made: no worker starts from the mixture, nothing
// failed, and the next checks take the newer files.
async function changedWhileCopied(ok) {
  const { root, install } = makeInstall();
  const workers = fakeWorkers();
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  await withFront(workers.spawn, { SPAR_REMOTE_CHECK_MS: '0', HOME: home, USERPROFILE: home }, async ({ createRemoteFront }) => {
    const { options, logs, db } = frontOptions(root, install);
    const front = createRemoteFront(options);
    const write = fs.writeFileSync;
    let changed = 0;
    try {
      await front.start();
      edit(install, 'lib/hub/quarantine.js', append('// made-up update'));
      fs.writeFileSync = (file, ...rest) => {
        write(file, ...rest);
        if (!changed && String(file).includes('worker-code') && path.basename(String(file)) === 'clean.js') {
          changed++;
          fs.appendFileSync(path.join(install, 'lib', 'clean.js'), '// changed meanwhile\n');
        }
      };
      await check(front);
      assert.equal(changed, 1, 'no copy was made');
      assert.equal(workers.children.length, 1, 'a worker was started from files that changed');
      assert.deepEqual(logs, []);
      await check(front);
      assert.equal(workers.children.length, 2);
      assert.equal(logs.at(-1), 'switched to updated server.');
    } finally {
      fs.writeFileSync = write;
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  ok('files that change while they are copied start no worker and count as no failure');
}

// A replacement that gets no process, or whose start fails at once, leaves no copy with the front.
async function failedSpawnLeavesNoCopy(ok) {
  const { root, install } = makeInstall();
  const workers = fakeWorkers();
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  let now = 1_000_000;
  let spawns = 0;
  const spawn = () => {
    const number = ++spawns;
    if (number === 3) throw new Error('made-up spawn failure');
    if (number !== 2) return workers.spawn();
    const child = Object.assign(new EventEmitter(), { connected: false, kill() {} });
    setImmediate(() => { child.emit('error', new Error('made-up')); child.emit('close', -1); });
    return child;
  };
  await withFront(spawn, { SPAR_REMOTE_CHECK_MS: '0', HOME: home, USERPROFILE: home }, async ({ createRemoteFront }) => {
    const { options, logs, db } = frontOptions(root, install, { clock: () => now });
    const front = createRemoteFront(options);
    const copies = () => fs.readdirSync(path.join(home, '.spar', 'worker-code')).length;
    try {
      await front.start();
      edit(install, 'lib/hub/quarantine.js', append('// made-up update'));
      await check(front);
      assert.equal(spawns, 2, logs.join('\n'));
      assert.equal(copies(), 1, 'a worker without a process left its copy');
      for (const number of [3, 4]) {
        for (let i = 0; i < 20 && spawns < number; i++) {
          now += 30_000;
          await front.checkNow();
        }
        assert.equal(spawns, number, logs.join('\n'));
        assert.equal(copies(), number - 2, 'a failed start left its copy');
      }
      assert.equal(logs.at(-1), 'switched to updated server.');
    } finally {
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  ok('a remote worker that could not be started leaves no copy of its files behind');
}

// A made-up next version of the data: one more step, which takes slow milliseconds. A checkout on
// Windows may end its lines with CR LF, and a step that was not put in would test nothing.
function slowUpgrade(install, slow, failure = '') {
  const { schemaVersion } = require('../lib/hub/store');
  edit(install, 'lib/hub/store.js', before => {
    const bumped = before.replace(`schemaVersion = ${schemaVersion}`, `schemaVersion = ${schemaVersion + 1}`);
    assert.notEqual(bumped, before, 'the schema version was not found');
    const stepped = bumped.replace(/^ *migrate\(db, from\);\r?$/m, line => `${line}
          if (from === ${schemaVersion}) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${slow});
            ${failure}
            db.prepare('INSERT INTO migrations VALUES (${schemaVersion + 1}, ?)').run(now());
          }`);
    assert.notEqual(stepped, bumped, 'the migration step was not put in');
    return stepped;
  });
  return schemaVersion;
}

// Real worker processes on a made-up install, after change(install) made the update.
async function realWorkers({ startLimit, upgradeLimit, change, env: extra = {} }, work) {
  const { root, install } = makeInstall();
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  const children = [];
  const started = processes();
  const realSpawn = childProcess.spawn;
  const spawn = (...args) => {
    const child = started.add(realSpawn(...args));
    children.push(child);
    return child;
  };
  const env = {
    HOME: home, USERPROFILE: home, SPAR_REMOTE_CHECK_MS: '0', SPAR_REMOTE_START_MS: String(startLimit),
    SPAR_REMOTE_UPGRADE_MS: String(upgradeLimit), ...extra
  };
  await withFront(spawn, env, async ({ createRemoteFront }) => {
    let now = 1_000_000;
    const { options, logs, details, db, dir } = frontOptions(root, install, { clock: () => now });
    const front = createRemoteFront(options);
    const version = () => db.prepare('SELECT max(version) AS version FROM migrations').get().version;
    try {
      await front.start();
      const from = change(install);
      await front.checkNow();
      await work({ front, children, logs, details, dir, version, from, home, advance: ms => { now += ms; } });
    } finally {
      await front.stop();
      db.close();
      await started.ended();
      started.remove(root);
    }
  });
}

const upgradeCase = ({ slow, failure, ...limits }, work) =>
  realWorkers({ ...limits, change: install => slowUpgrade(install, slow, failure) }, work);

async function slowUpgradeFinishes(ok) {
  await upgradeCase({ startLimit: 4000, upgradeLimit: 60_000, slow: 10_000 }, async context => {
    const { front, children, logs, details, version, from } = context;
    const reload = front.checkNow();
    // A request does not wait out the whole upgrade: after the start limit the running worker answers.
    await delay(500);
    const began = performance.now();
    await front.prepare();
    assert.ok(performance.now() - began < 5500, 'a request waited for the whole upgrade');
    assert.equal(children[0].exitCode, null);
    assert.equal(front.generation, 1);
    // Later requests do not wait again: there is one deadline for this candidate.
    const second = performance.now();
    await front.prepare();
    assert.equal((await front.dispatch({ clientId: 'made-up' })).status, 503);
    assert.ok(performance.now() - second < 1000, 'a later request waited again');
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

// A worker that hangs before it got to any upgrade is stopped after the short limit and tried again.
async function hangWithoutUpgrade(ok) {
  const change = install => edit(install, 'lib/remote/worker.js', swap('store = storage();',
    'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n  store = storage();'));
  await realWorkers({ startLimit: 3000, upgradeLimit: 60_000, change }, async ({ front, children, logs, advance }) => {
    const began = performance.now();
    await front.checkNow();
    assert.ok(performance.now() - began < 10_000, 'a hang got the upgrade limit');
    assert.match(logs.join('\n'), /did not start.*tried again/);
    advance(3600_000);
    await front.checkNow();
    assert.equal(children.length, 3, 'it is tried again');
    assert.equal(logs.length, 1, logs.join('\n'));
  });
  ok('a start that hangs without an upgrade is stopped after the short limit and tried again');
}

// The store says when it really upgrades, so that only then a worker gets the longer limit.
function storeReportsUpgrades(ok) {
  const { root, install } = makeInstall();
  try {
    const { openHub } = require(path.join(install, 'lib', 'hub', 'store'));
    const dir = path.join(root, 'hub');
    let reports = [];
    const open = () => {
      reports = [];
      return openHub(dir, { onUpgrade: busy => reports.push(busy) });
    };
    open().close();
    assert.deepEqual(reports, [], 'a new hub is not an upgrade');
    open().close();
    assert.deepEqual(reports, [], 'a current hub is not an upgrade');
    for (const missing of ['DROP INDEX history_activity', 'DROP TABLE saved_by; DROP TABLE saved_by_notice']) {
      const db = open();
      db.exec(missing);
      db.close();
      open().close();
      assert.deepEqual(reports, [true, false], missing);
    }
    let db = open();
    db.exec('DELETE FROM migrations WHERE version = (SELECT max(version) FROM migrations)');
    db.close();
    try { db = open(); db.close(); }
    catch { /* the made-up older version need not migrate cleanly */ }
    assert.deepEqual(reports.slice(0, 2), [true, false], 'an older version');
    assert.equal(reports.filter(Boolean).length * 2, reports.length, 'every start has its end');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  // A piece of work that throws has ended too.
  const failing = makeInstall();
  try {
    const dir = path.join(failing.root, 'hub');
    require(path.join(failing.install, 'lib', 'hub', 'store')).openHub(dir).close();
    slowUpgrade(failing.install, 0, "throw new Error('made-up failure');");
    for (const name of Object.keys(require.cache)) {
      if (name.startsWith(fs.realpathSync(failing.install))) delete require.cache[name];
    }
    const { openHub } = require(path.join(failing.install, 'lib', 'hub', 'store'));
    const reports = [];
    assert.throws(() => openHub(dir, { onUpgrade: busy => reports.push(busy) }), /Hub migration failed/);
    assert.deepEqual(reports, [true, false], 'a step that failed');
  } finally {
    fs.rmSync(failing.root, { recursive: true, force: true });
  }
  ok('the hub reports a real upgrade or index build, and nothing else');
}

// Recovery after a crash meets an upgrade past the limit: it is not tried again and does not say so.
async function recoveryPastTheLimit(ok) {
  const { root, install } = makeInstall();
  const workers = fakeWorkers(number => number > 1 ? 'upgrading' : 'ready');
  let now = 1_000_000;
  const env = { SPAR_REMOTE_CHECK_MS: '0', SPAR_REMOTE_START_MS: '100', SPAR_REMOTE_UPGRADE_MS: '300' };
  await withFront(workers.spawn, env, async ({ createRemoteFront }) => {
    const { options, logs, db } = frontOptions(root, install, { clock: () => now });
    const front = createRemoteFront(options);
    try {
      await front.start();
      workers.children[0].kill();
      await until(() => logs.length >= 2, 'the second log line after the first worker was killed');
      await delay(800); // Another try would show by now.
      assert.equal(workers.children.length, 2);
      assert.equal(logs.length, 2, logs.join('\n'));
      assert.match(logs[1], /still updating its data.*not tried again/);
      assert.equal(logs.join('\n').includes('tried again by itself'), false, logs.join('\n'));
      now += 3600_000;
      await front.checkNow();
      assert.equal(workers.children.length, 2);
      // New files get one try; past the limit again, with nothing running to fall back to.
      edit(install, 'lib/hub/quarantine.js', append('// made-up update'));
      await check(front);
      assert.equal(workers.children.length, 3);
      assert.match(logs.at(-1), /still updating its data.*nothing is serving.*not tried again/);
    } finally {
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  ok('recovery that stops an upgrade past the limit does not promise another try');
}

// The backup rule, on made-up hubs whose upgrade fails.
function backupRule(ok) {
  const { root, install } = makeInstall();
  const saved = process.env.SPAR_HUB_RETRY;
  try {
    const real = require('../lib/hub/store');
    slowUpgrade(install, 0, "throw new Error('made-up upgrade failure');");
    const { openHub } = require(path.join(install, 'lib', 'hub', 'store'));
    let number = 0;
    const hub = () => {
      const dir = path.join(root, 'hub ' + ++number);
      real.openHub(dir).close();
      return dir;
    };
    const copies = dir => fs.readdirSync(dir).filter(name => /\.(bak|partial)/.test(name)).sort();
    const fail = (dir, options) => {
      let error;
      try { openHub(dir, options).close(); }
      catch (caught) { error = caught; }
      assert.match(error?.message ?? '', /^Hub migration failed\. /);
      assert.equal(error.cause.message, 'made-up upgrade failure');
      return error.message;
    };
    // The first try failed before it made a copy: the first retry keeps its own, later ones add none.
    let dir = hub();
    let since = Date.now();
    fail(dir, { retrySince: since });
    assert.equal(copies(dir).length, 1);
    const kept = copies(dir)[0];
    for (let i = 0; i < 3; i++) assert.ok(fail(dir, { retrySince: since }).includes(kept));
    assert.deepEqual(copies(dir), [kept]);
    // Only a whole copy of this version, made since the first try, stands in for the new one.
    for (const [name, content] of [
      ['spar.db.pre-v' + real.schemaVersion + '-2020-01-01T00-00-00.000Z.bak', fs.readFileSync(path.join(dir, kept))],
      ['spar.db.pre-v' + real.schemaVersion + '-2999-01-01T00-00-00.000Z.bak', 'made-up half a copy']
    ]) {
      dir = hub();
      fs.writeFileSync(path.join(dir, name), content, { mode: 0o600 });
      fail(dir, { retrySince: Date.now() });
      assert.equal(copies(dir).length, 2, name);
    }
    // A delete that Windows refuses does not hide why the upgrade failed.
    dir = hub();
    since = Date.now();
    fail(dir, {});
    const remove = fs.rmSync;
    let refused = 0;
    fs.rmSync = (file, options) => {
      if (String(file).endsWith('.bak')) {
        refused++;
        throw Object.assign(new Error('made-up refusal'), { code: 'EPERM' });
      }
      return remove(file, options);
    };
    try { fail(dir, { retrySince: since }); }
    finally { fs.rmSync = remove; }
    assert.equal(refused, 1);
    assert.equal(copies(dir).length, 2);
    // No variable in the environment turns this on.
    process.env.SPAR_HUB_RETRY = '1';
    dir = hub();
    fail(dir, {});
    fail(dir, {});
    assert.equal(copies(dir).length, 2);
  } finally {
    if (saved === undefined) delete process.env.SPAR_HUB_RETRY;
    else process.env.SPAR_HUB_RETRY = saved;
    fs.rmSync(root, { recursive: true, force: true });
  }
  ok('a failed retry drops its backup only when a whole copy from an earlier try is there');
}

// What a candidate wrote reaches the log as one line, with no secret and no home folder.
async function diagnosisIsSafe(ok) {
  const made = 'made-up-secret-value-1234';
  const token = 'ghp_' + 'A1b2'.repeat(9);
  const change = install => edit(install, 'lib/remote/worker.js', swap('store = storage();',
    `throw new Error('refused ' + process.env.MADE_UP_API_KEY + ' ${token} in ' + require('node:os').homedir() + '/notes');`));
  const limits = { startLimit: 20_000, upgradeLimit: 60_000, env: { MADE_UP_API_KEY: made } };
  await realWorkers({ ...limits, change }, async ({ front, logs, details, home }) => {
    await front.checkNow();
    const text = logs.join('\n') + details.join('');
    assert.match(text, /Error: refused .* in ~\/notes \| at /);
    for (const hidden of [made, token, home]) assert.equal(text.includes(hidden), false, text);
    assert.equal(details.join('').trim().split('\n').length, 1, text);
  });
  ok('what a failing worker wrote is logged as one line, without secrets or the home folder');
}

// An error that cannot even be read still ends the candidate and keeps the pause.
async function unreadableFailure(ok) {
  const { root, install } = makeInstall();
  const workers = fakeWorkers();
  await withFront(workers.spawn, { SPAR_REMOTE_CHECK_MS: '0' }, async ({ createRemoteFront }) => {
    const { options, logs, db } = frontOptions(root, install, { clock: () => 1_000_000 });
    const front = createRemoteFront(options);
    try {
      await front.start();
      edit(install, 'lib/remote/oauth.js', append(
        "throw Object.defineProperty(new Error(), 'message', { get() { throw new Error('unreadable'); } });"));
      await check(front);
      for (let i = 0; i < 5; i++) await front.checkNow();
      assert.equal(workers.children.length, 2, logs.join('\n'));
      assert.equal(workers.children[1].connected, false, 'the candidate was stopped');
      assert.match(logs.join('\n'), /^the updated server did not start/);
      assert.equal(logs.length, 1, logs.join('\n'));
    } finally {
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  ok('a failure that cannot be described still stops the candidate and keeps the pause');
}

// The front says why a candidate failed without reading any further file of the changed install.
function failureLoadsNothing(ok) {
  const { root, install } = makeInstall();
  try {
    const script = path.join(root, 'loads.js');
    fs.writeFileSync(script, `'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const install = process.argv[2];
let spawned = 0;
childProcess.spawn = () => {
  const child = new EventEmitter();
  const number = ++spawned;
  child.connected = true;
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => child.stderr;
  const close = () => { child.connected = false; child.emit('close', 0); };
  child.kill = () => queueMicrotask(close);
  child.send = message => {
    if (message.type === 'stop') queueMicrotask(close);
    if (message.type === 'runs') queueMicrotask(() => child.emit('message', { type: 'runs', count: 0 }));
    if (message.type === 'init') queueMicrotask(() => child.emit('message', { type: 'ready' }));
    return true;
  };
  return child;
};
process.env.SPAR_REMOTE_CHECK_MS = '0';
const { createRemoteFront } = require(${JSON.stringify(frontPath)});
(async () => {
  const details = [];
  const front = createRemoteFront({
    root: install, initPayload: { activation: { dir: path.join(install, '..', 'hub'), mode: 'RUNS' } },
    oauthOptions: { db: {}, store: {}, issuer: 'https://meadow.example.invalid', mode: 'RUNS', print: () => {} },
    onLog: () => {}, onDetail: text => details.push(text)
  });
  await front.start();
  const before = Object.keys(require.cache);
  fs.appendFileSync(path.join(install, 'lib', 'remote', 'oauth.js'), '\\nthrow new Error("made-up");\\n');
  await front.checkNow();
  await front.checkNow();
  assert.equal(spawned, 2);
  assert.match(details.join(''), /made-up/);
  assert.deepEqual(Object.keys(require.cache).filter(file => !before.includes(file)), []);
  await front.stop();
})().catch(error => { console.error(error); process.exit(1); });
`);
    const flags = process.execArgv.filter(flag => flag === '--experimental-sqlite');
    const result = childProcess.spawnSync(process.execPath, [...flags, script, install], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  ok('describing a failed candidate loads no file after the install');
}

// The made-up step goes into a checkout with CR LF line ends too.
function upgradeStepOnWindows(ok) {
  const { root, install } = makeInstall();
  try {
    const file = path.join(install, 'lib', 'hub', 'store.js');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n'));
    slowUpgrade(install, 0, '/* made-up step */');
    assert.ok(fs.readFileSync(file, 'utf8').includes('/* made-up step */'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  ok('the made-up upgrade step is put into a Windows checkout too');
}

// The registry alone, on a made-up install with no database: it also runs where Node has no SQLite.
function registryAlone(ok = console.log) {
  const { loadGeneration } = require('../lib/remote/generation');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-registry-'));
  try {
    fs.mkdirSync(path.join(root, 'lib'));
    const write = (name, text) => fs.writeFileSync(path.join(root, name), text);
    write('package.json', '{"version":"1.0.0"}');
    write('lib/a.js', "exports.late = () => require('./b'); exports.version = require('../package.json').version;");
    write('lib/b.js', "module.exports = 'first';");
    const cached = Object.keys(require.cache).sort();
    const listeners = process.listenerCount('exit');
    const first = loadGeneration(root);
    const a = first.require('./lib/a');
    write('lib/b.js', "module.exports = 'second';");
    write('lib/c.js', 'module.exports = 3;');
    const second = loadGeneration(root);
    assert.equal(a.late(), 'first');
    assert.equal(second.require('./lib/a').late(), 'second');
    assert.equal(a.version, '1.0.0');
    assert.throws(() => first.require('./lib/c'), { code: 'MODULE_NOT_FOUND' });
    write('lib/d.js', "process.on('exit', () => {}); require('./broken');");
    write('lib/broken.js', "throw new Error('made-up broken file');");
    const third = loadGeneration(root);
    assert.throws(() => third.require('./lib/d'), /made-up broken file/);
    assert.throws(() => third.require('./lib/d'), /made-up broken file/, 'a failed file is not kept half loaded');
    third.dispose();
    assert.equal(process.listenerCount('exit'), listeners);
    assert.deepEqual(Object.keys(require.cache).sort(), cached);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  ok('a generation reads its own files, without a database');
}

const forever = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);';

// A quick upgrade, then a start that hangs: only work that was cut off keeps a version from being tried.
async function hangAfterUpgrade(where, file, before) {
  const change = install => {
    const from = slowUpgrade(install, 200);
    edit(install, file, swap(before, `${forever}\n${before}`));
    return from;
  };
  await realWorkers({ startLimit: 3000, upgradeLimit: 60_000, change }, async context => {
    const { front, children, logs, version, from, advance } = context;
    const began = performance.now();
    await front.checkNow();
    assert.ok(performance.now() - began < 15_000, `a hang ${where} kept the upgrade limit`);
    assert.equal(version(), from + 1, 'the upgrade had not finished');
    assert.match(logs.join('\n'), /did not start.*tried again/);
    assert.doesNotMatch(logs.join('\n'), /still updating its data/);
    advance(3600_000);
    await front.checkNow();
    assert.equal(children.length, 3, 'it is tried again');
  });
}

async function hangInsideOpenHub(ok) {
  await hangAfterUpgrade('inside openHub', 'lib/hub/store.js', 'const recovery = recover ?');
  ok('a hang inside openHub after the upgrade is stopped after the short limit and tried again');
}

async function hangAfterOpenHub(ok) {
  await hangAfterUpgrade('after openHub', 'lib/remote/worker.js', 'handler = createMcpHandler({');
  ok('a hang after openHub is stopped after the short limit and tried again');
}

// The migration and a one-time pass each take longer than the start limit, and together longer than the
// limit for one piece of work.
async function twoPiecesOfWork(ok) {
  const wait = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);';
  const change = install => {
    const from = slowUpgrade(install, 3500, "db.exec('DROP TABLE saved_by; DROP TABLE saved_by_notice');");
    edit(install, 'lib/hub/quarantine.js', before => before.replace(
      /if \(done\(\)\) return;\r?\n\s*upgrading\(\);/, found => `${found}\n    ${wait}`));
    return from;
  };
  await realWorkers({ startLimit: 2000, upgradeLimit: 5000, change }, async context => {
    const { front, children, logs, details, version, from } = context;
    await front.checkNow();
    assert.deepEqual(logs, ['switched to updated server.'], details.join(''));
    assert.equal(children.length, 2);
    assert.equal(version(), from + 1);
  });
  ok('each piece of upgrade work has the upgrade limit to itself');
}

// The message must be out while the upgrade blocks the worker: here it blocks for good.
async function upgradeSaidWhileBlocked(ok) {
  const { root, install } = makeInstall();
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  const dir = path.join(root, 'hub');
  const started = processes();
  const running = [];
  try {
    require('../lib/hub/store').openHub(dir).close();
    slowUpgrade(install, 2 ** 31 - 1);
    const start = init => {
      const child = childProcess.spawn(process.execPath, [path.join(install, 'lib', 'remote', 'worker.js')], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc', 'pipe'],
        env: { ...process.env, HOME: home, USERPROFILE: home, SPAR_REMOTE_WORKER: '1' }
      });
      running.push(started.add(child));
      const got = { pipe: '', messages: [] };
      child.stderr.resume();
      child.stdio[4].setEncoding('utf8').on('data', chunk => { got.pipe += chunk; });
      child.on('message', message => got.messages.push(message.type));
      child.send({ type: 'init', activation: { dir, mode: 'RUNS' }, ...init });
      return { child, got };
    };
    const { child, got } = start({ upgradePipe: true });
    for (let waited = 0; !got.pipe && waited < 8000; waited += 50) await delay(50);
    assert.equal(got.pipe, 'upgrading\n', 'the front had not got it while the worker was blocked');
    assert.equal(child.exitCode, null);
    assert.deepEqual(got.messages, []);
    child.kill('SIGKILL');
    await new Promise(resolve => child.once('close', resolve));
    // A front from before this gives no pipe, and nothing is written to a file number it did not give.
    const older = start({});
    await delay(2000);
    assert.equal(older.got.pipe, '');
  } finally {
    for (const child of running) child.kill('SIGKILL');
    await started.ended();
    started.remove(root);
  }
  ok('the front has the upgrade message while the worker is still blocked');
}

// One line with no end, longer than what is kept: none of it is shown, and so no half of a secret.
async function cutLineIsDropped(ok) {
  const secret = 'sk-ant-made-up-' + 'Ab3'.repeat(20);
  const long = 'x'.repeat(5000) + secret + 'y'.repeat(16_000 - 30);
  const later = '\nError: a made-up later line\n';
  const inPieces = [];
  for (let at = 0; at < long.length; at += 4096) inPieces.push(long.slice(at, at + 4096));
  for (const [name, chunks, expected] of [
    ['one chunk', [long]], ['several chunks', inPieces],
    ['one chunk, then a line', [long, 'w'.repeat(40), later], /a made-up later line/],
    ['several chunks, then a line', [...inPieces, 'w'.repeat(40), later], /a made-up later line/]
  ]) {
    const { root, install } = makeInstall();
    const workers = fakeWorkers(number => number > 1 ? chunks : 'ready');
    await withFront(workers.spawn, { SPAR_REMOTE_CHECK_MS: '0' }, async ({ createRemoteFront }) => {
      const { options, logs, details, db } = frontOptions(root, install);
      const front = createRemoteFront(options);
      try {
        await front.start();
        edit(install, 'lib/hub/quarantine.js', append('// made-up update'));
        await check(front);
        const shown = logs.concat(details).join('\n');
        assert.doesNotMatch(shown, /Ab3Ab3|x{20}|y{20}|w{20}/, `${name}: a cut line was shown`);
        if (expected) assert.match(shown, expected, name);
      } finally {
        await front.stop();
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
  ok('a line cut off by the size limit is dropped whole, and later lines are shown');
}

// A candidate becomes the current worker in the middle of a cut line: the rest of that line stays dropped.
async function cutLineAcrossPromotion(ok) {
  const rest = 'Ab3'.repeat(20);
  for (const [name, before, after, expected] of [
    ['cut line', ['x'.repeat(20_000) + 'sk-ant-made-up-'], ['w'.repeat(40), rest + '\nError: a made-up later line\n'],
      ['Error: a made-up later line\n']],
    ['no cut line', [], ['a made-up part of a line', ' and its end\n'], ['a made-up part of a line', ' and its end\n']]
  ]) {
    const { root, install } = makeInstall();
    const workers = fakeWorkers(number => number > 1 ? 'hang' : 'ready');
    await withFront(workers.spawn, { SPAR_REMOTE_CHECK_MS: '0' }, async ({ createRemoteFront }) => {
      const { options, logs, details, db } = frontOptions(root, install);
      const front = createRemoteFront(options);
      try {
        await front.start();
        edit(install, 'lib/hub/quarantine.js', append('// made-up update'));
        await front.checkNow();
        const reload = front.checkNow();
        for (let waited = 0; workers.children.length < 2 && waited < 2000; waited += 10) await delay(10);
        const next = workers.children[1];
        for (const chunk of before) next.stderr.emit('data', chunk);
        next.emit('message', { type: 'ready', version: '1.0.0', pid: next.pid, tracksWork: true });
        await reload;
        assert.equal(front.generation, 2, logs.join('\n'));
        for (const chunk of after) next.stderr.emit('data', chunk);
        assert.deepEqual(details, expected, name);
      } finally {
        await front.stop();
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
  ok('a worker that takes over in the middle of a cut line shows none of the rest of it');
}

// The old worker ends while the new one upgrades, and that upgrade then passes the limit. The crash
// restart must not run the stopped upgrade again.
async function crashWhileUpgradePastTheLimit(ok) {
  const { root, install } = makeInstall();
  const workers = fakeWorkers(number => number === 2 ? 'upgrading' : 'ready');
  let now = 1_000_000;
  const env = { SPAR_REMOTE_CHECK_MS: '0', SPAR_REMOTE_START_MS: '100', SPAR_REMOTE_UPGRADE_MS: '400' };
  await withFront(workers.spawn, env, async ({ createRemoteFront }) => {
    const { options, logs, db } = frontOptions(root, install, { clock: () => now });
    const front = createRemoteFront(options);
    try {
      await front.start();
      edit(install, 'lib/hub/quarantine.js', append('// made-up update'));
      const reload = check(front);
      for (let waited = 0; workers.children.length < 2 && waited < 2000; waited += 10) await delay(10);
      await delay(50);
      workers.children[0].kill();
      await reload;
      await delay(300);
      assert.equal(workers.children.length, 2, 'the stopped upgrade was started again');
      assert.equal((await front.dispatch({})).unavailable, 'front_no_worker');
      for (let i = 0; i < 5; i++) {
        now += 3600_000;
        await front.checkNow();
      }
      assert.equal(workers.children.length, 2, 'the stopped upgrade was started again');
      assert.equal(logs.length, 1, logs.join('\n'));
      assert.match(logs[0], /the remote worker stopped\..*still updating its data.*not tried again/);
      edit(install, 'lib/hub/quarantine.js', append('// a later update'));
      await check(front);
      assert.equal(workers.children.length, 3, 'new files are tried');
      assert.equal((await front.dispatch({})).body, String(workers.children[2].pid));
    } finally {
      await front.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  ok('a stopped upgrade is not started again when the old worker has crashed meanwhile');
}

// The swap is done before anything is said about it, and saying it cannot fail.
async function logFailureAfterSwap(ok) {
  const matches = require('../lib/hub/matches');
  const redactor = matches.redactor;
  matches.redactor = () => () => { throw new Error('made-up redactor failure'); };
  try {
    for (const revive of [false, true]) {
      const { root, install } = makeInstall();
      const workers = fakeWorkers(number => number === 1 ? 'ready' : revive && number === 2 ? 'exit' : 'ready-newer');
      let now = 1_000_000;
      await withFront(workers.spawn, { SPAR_REMOTE_CHECK_MS: '0' }, async ({ createRemoteFront }) => {
        const { options, logs, db } = frontOptions(root, install, { clock: () => now });
        const front = createRemoteFront(options);
        let swaps = 0;
        try {
          await front.start();
          front.onSwap(() => { swaps++; });
          if (revive) {
            workers.children[0].kill();
            await delay(100);
            now += 3600_000;
            await front.checkNow();
          } else {
            edit(install, 'lib/hub/quarantine.js', append('// made-up update'));
            await check(front);
          }
          assert.equal(swaps, 1, logs.join('\n'));
          assert.equal(front.generation, 2);
          for (let waited = 0; workers.children[0].connected && waited < 2000; waited += 20) await delay(20);
          assert.equal(workers.children[0].connected, false, 'the old worker was not retired');
          assert.match(logs.at(-1), revive ? /the updated server started/ : /switched to updated server/);
          assert.equal((await front.dispatch({})).body, String(workers.children.at(-1).pid));
        } finally {
          await front.stop();
          db.close();
          fs.rmSync(root, { recursive: true, force: true });
        }
      });
    }
  } finally {
    matches.redactor = redactor;
  }
  ok('a log line that cannot be made does not stop a swap');
}

module.exports = async function testRemoteUpdate(ok = console.log) {
  await newFunctionUsedAtLoad(ok);
  await newFunctionUsedLater(ok);
  generationsStayApart(ok);
  await failsForGood(ok);
  await passingFault(ok);
  await crashedAndCannotStart(ok);
  await changedWhileCopied(ok);
  await failedSpawnLeavesNoCopy(ok);
  await slowUpgradeFinishes(ok);
  await upgradeBeyondTheLimit(ok);
  await failingUpgradeKeepsOneCopy(ok);
  await hangWithoutUpgrade(ok);
  storeReportsUpgrades(ok);
  await recoveryPastTheLimit(ok);
  backupRule(ok);
  await diagnosisIsSafe(ok);
  await unreadableFailure(ok);
  failureLoadsNothing(ok);
  upgradeStepOnWindows(ok);
  await hangInsideOpenHub(ok);
  await hangAfterOpenHub(ok);
  await twoPiecesOfWork(ok);
  await upgradeSaidWhileBlocked(ok);
  await cutLineIsDropped(ok);
  await logFailureAfterSwap(ok);
  await cutLineAcrossPromotion(ok);
  await crashWhileUpgradePastTheLimit(ok);
};
module.exports.withoutSqlite = registryAlone;
module.exports.cases = {
  newFunctionUsedAtLoad, newFunctionUsedLater, generationsStayApart, failsForGood, passingFault, crashedAndCannotStart, changedWhileCopied, failedSpawnLeavesNoCopy,
  slowUpgradeFinishes, upgradeBeyondTheLimit, failingUpgradeKeepsOneCopy, hangWithoutUpgrade, storeReportsUpgrades,
  recoveryPastTheLimit, backupRule, diagnosisIsSafe, unreadableFailure, failureLoadsNothing, upgradeStepOnWindows, registryAlone,
  hangInsideOpenHub, hangAfterOpenHub, twoPiecesOfWork, upgradeSaidWhileBlocked, cutLineIsDropped, logFailureAfterSwap, cutLineAcrossPromotion, crashWhileUpgradePastTheLimit
};

// Alone: node test/remote-update.js [case ...], with a home folder of its own
if (require.main === module) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-remote-update-home-'));
  process.once('exit', () => fs.rmSync(home, { recursive: true, force: true }));
  withEnv({ HOME: home, USERPROFILE: home }, async () => {
    const { cases } = module.exports;
    const names = process.argv.slice(2);
    if (!names.length) return module.exports();
    for (const name of names) await cases[name](console.log);
  }).catch(error => { console.error(error); process.exitCode = 1; });
}
