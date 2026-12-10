'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, addAccount, addProject, transaction } = require('../lib/hub/store');
const sync = require('../lib/hub/sync');

async function run(folder) {
  require('./fakes/connector-notification');
  const players = require('../lib/players');
  const { timings } = require('../lib/hub/run-leases');
  let runId;
  const replies = [];
  const checkSaved = () => {
    if (!replies.length) return;
    const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(runId);
    const record = require('../lib/hub/matches').matchDetails(db, row);
    const saved = record.turns.flatMap(turn => turn.attempts.map(attempt => attempt.reply).filter(Boolean));
    assert.deepEqual(saved, replies.map(reply => reply.text));
    assert.ok(performance.now() - replies.at(-1).ready < timings.retry, 'A turn save exceeded its retry deadline.');
  };
  players.playerIds = () => ['codex', 'codex@two'];
  players.validPlayer = () => true;
  players.player = id => ({ id, bin: 'codex', signedIn: async (_a, _b, _c, report) => { report('subscription'); return true; }, play: async () => {
    if (!fs.existsSync(path.join(folder, 'playing'))) fs.writeFileSync(path.join(folder, 'playing'), '');
    while (!fs.existsSync(path.join(folder, 'play'))) await delay(20);
    checkSaved();
    await delay(140);
    const text = 'Saved reply ' + (replies.length + 1) + ' by ' + id;
    replies.push({ text, ready: performance.now() });
    return { text };
  } });
  require('../lib/hub/run-players').budgetPlayer = () => null;
  require('../lib/agents').connectorRefusal = () => null;
  const runner = require('../lib/run');
  runner.pinCli = () => '/fake/cli';
  runner.cliVersion = () => 'fake 1.0';
  require('../lib/usage').createUsage = () => ({ refusal: () => undefined, overage: () => false, describe: () => 'unknown' });
  const active = require('../lib/active');
  active.registerMatch = () => ({ release() {} });
  active.activeMatches = () => [];

  const { addRunTools, runScope } = require('../lib/hub/runs');
  const db = openHub(folder);
  try {
    const account = addAccount(db, 'local', 'Sync fixture caller');
    const project = addProject(db, 'Sync fixture project');
    const tools = new Map();
    addRunTools(db, { id: account }, tools, { stops: new Set() });
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    const call = (name, args) => tools.get('spar_' + name).run(args);
    const plan = await call('plan_run', { project, task: 'Save each reply during sync', players: players.playerIds(), turns: 4 });
    const started = await call('start_run', { plan_id: plan.plan_id, wait_seconds: 0 });
    assert.equal(started.status, 'running', JSON.stringify(started));
    runId = started.run_id;
    for (let i = 0; i < 300; i++) {
      const state = await call('get_run', { run_id: started.run_id });
      if (state.status !== 'running') {
        assert.equal(state.status, 'completed', JSON.stringify(state));
        assert.equal(replies.length, 4);
        checkSaved();
        return;
      }
      await delay(20);
    }
    assert.fail('Connector run did not finish.');
  } finally { db.close(); }
}

async function worker(folder, reportFirstWrite) {
  const key = fs.readFileSync(path.join(folder, 'test-key'));
  let max = 0;
  const pauses = { active: 0, idle: 0, retry: 0 };
  if (reportFirstWrite) {
    const link = fs.linkSync;
    fs.linkSync = (...args) => {
      fs.linkSync = link;
      throw Object.assign(new Error('Temporary journal contention.'), { code: 'EBUSY' });
    };
  }
  const state = await sync.workerTick(folder, {
    keystore: { get: () => key },
    onPause({ active, backoff, delay, elapsed }) {
      const minimum = active ? 250 : 25;
      assert.equal(delay, Math.max(backoff ?? 0, minimum));
      assert.ok(elapsed >= minimum - 2, `Expected a ${minimum} ms pause, got ${elapsed.toFixed(1)} ms`);
      if (active && backoff !== undefined) {
        pauses.retry++;
        process.send('paced active retry');
      }
      if (backoff === undefined) pauses[active ? 'active' : 'idle']++;
    },
    onTransaction: ms => {
      if (reportFirstWrite) {
        reportFirstWrite = false;
        process.send('first write attempted');
      }
      // CI machines (Windows above all) have slow disks; locally the budget is 50 ms with rare small overruns.
      assert.ok(ms < (process.env.CI ? 2000 : 250), 'A sync writer transaction took ' + ms + ' ms');
      max = Math.max(max, ms);
    }
  });
  process.send({ state, max, pauses });
}

async function test() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-sync-runs-'));
  const folder = path.join(root, 'hub');
  const db = openHub(folder);
  const children = new Set();
  const launch = mode => {
    const child = fork(__filename, [mode, folder], {
      silent: true, execArgv: process.execArgv.filter(arg => arg === '--experimental-sqlite'),
      env: { ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: folder, FAKE_STATE: root }
    });
    children.add(child);
    let stderr = '';
    let result;
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('message', value => { result = value; });
    const done = once(child, 'close').then(([code, signal]) => {
      children.delete(child);
      return { code, signal, stderr, result };
    });
    return { child, done };
  };
  const until = async predicate => {
    for (let i = 0; i < 500; i++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.fail('Timed out waiting for concurrent sync progress.');
  };
  const key = Buffer.alloc(32, 42);
  try {
    const shared = fs.mkdirSync(path.join(root, 'shared'), { recursive: true });
    const account = addAccount(db, 'codex', 'Captured');
    const project = addProject(db, 'Archive');
    const date = new Date().toISOString();
    transaction(db, () => {
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run('history', project, 'History', date, date);
      db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        'history', 'history', account, 'capture', null, null, date, null);
      const insert = db.prepare('INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (let i = 0; i < 50000; i++) insert.run('m' + i, 'history', 'm' + i, i, 'user', 'Seeded history ' + i, date);
    });
    fs.writeFileSync(path.join(folder, 'test-key'), key, { mode: 0o600 });
    sync.configure(db, shared, { key, keystore: { put() {} } });
    const connector = launch('run');
    await Promise.race([until(() => fs.existsSync(path.join(folder, 'playing'))), connector.done.then(result => {
      assert.fail(result.stderr || 'Run exited before playing.');
    })]);
    db.exec('BEGIN IMMEDIATE');
    const first = launch('blocked-worker');
    try {
      // Observe the failed claim while the lock is still held, even on a slow process launch.
      const [message] = await Promise.race([once(first.child, 'message'), first.done.then(result => {
        assert.fail(result.stderr || 'Sync exited before attempting the locked write.');
      })]);
      assert.equal(message, 'first write attempted');
    } finally { db.exec('ROLLBACK'); }
    let pacedRetry = false;
    first.child.on('message', message => { if (message === 'paced active retry') pacedRetry = true; });
    await Promise.race([until(() => pacedRetry && sync.config(db).seq >= 1), first.done.then(result => {
      assert.fail(result.stderr || 'Sync exited before publishing.');
    })]);
    const rival = await launch('worker').done;
    assert.equal(rival.code, 1, rival.stderr);
    assert.match(rival.stderr, /Another sync is active/);
    await until(() => sync.config(db).seq >= 2);
    assert.equal(first.child.kill('SIGKILL'), true);
    const killed = await first.done;
    if (process.platform !== 'win32') assert.equal(killed.signal, 'SIGKILL', killed.stderr);
    const cursor = () => db.prepare("SELECT json_extract(value, '$.after') AS position FROM sync_settings WHERE key = 'snapshot'").get().position;
    const saved = cursor();
    assert.ok(saved);
    const resumed = launch('worker');
    await until(() => cursor() !== saved);
    const advanced = cursor();
    if (advanced !== null) assert.ok(advanced > saved, 'Restart rewound the snapshot cursor.');
    fs.writeFileSync(path.join(folder, 'play'), '');
    const played = await connector.done;
    assert.equal(played.code, 0, played.stderr);
    const finished = await resumed.done;
    assert.equal(finished.code, 0, finished.stderr);
    assert.equal(finished.result.state.waiting, undefined);
    assert.ok(finished.result.pauses.active > 0);
    assert.ok(finished.result.pauses.idle > 0);
    const settings = sync.config(db);
    const journal = path.join(sync.journal(shared, false), settings.device, String(settings.epoch));
    let head = null;
    const published = new Set();
    for (let seq = 1; seq <= settings.seq; seq++) {
      const bytes = sync.readBatch(path.join(journal, seq + '.bin'));
      for (const { entity, row } of sync.unseal(key, { ...settings, head }, seq, bytes).changes) {
        if (entity !== 'messages' || !/^m[0-9]+$/.test(row?.native_id)) continue;
        assert.ok(!published.has(row.native_id), 'Restart published an earlier snapshot row again.');
        published.add(row.native_id);
      }
      head = createHash('sha256').update(bytes).digest('hex');
    }
    assert.equal(published.size, 50000);
    assert.equal(db.prepare(`SELECT count(*) AS total FROM sync_versions v
      JOIN messages m ON m.id = v.id WHERE v.entity = 'messages' AND m.segment_id = 'history'`).get().total, 50000);
    console.log('50,000 sync changes coexist with four saved connector turns, reject a second worker and resume after a kill (longest resumed transaction ' +
      finished.result.max.toFixed(1) + ' ms)');
  } finally {
    await Promise.all([...children].map(child => {
      const closed = once(child, 'close');
      child.kill('SIGKILL');
      return closed;
    }));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const [mode, folder] = process.argv.slice(2);
if (process.send) {
  // The outer watchdog can kill the fixture while its children still have work or wait on a marker.
  process.once('disconnect', () => process.exit(1));
  process.channel.unref();
}
(mode === 'run' ? run(folder) : folder ? worker(folder, mode === 'blocked-worker') : test()).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
