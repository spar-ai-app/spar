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

module.exports = async function testRemoteUpdate(ok = console.log) {
  await newFunctionUsedAtLoad(ok);
  await newFunctionUsedLater(ok);
  generationsStayApart(ok);
};
module.exports.cases = { newFunctionUsedAtLoad, newFunctionUsedLater, generationsStayApart };
