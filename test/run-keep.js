'use strict';

// spar runs keep: old connector runs go once the owner set a number of days, and everything else
// stays. Also run as a child process: "crash <dir>" ends itself in the middle of a clean-up, and
// "save <dir>" saves matches until it is told to stop.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { fork, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, addAccount, addProject } = require('../lib/hub/store');
const { initialize } = require('../lib/hub/runs');
const { saveMatch } = require('../lib/hub/matches');
const keep = require('../lib/hub/run-keep');

const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
const day = 24 * 60 * 60 * 1000;
const ago = days => new Date(Date.now() - days * day).toISOString();
const players = [{ side: 'left', id: 'Lark', provider: 'anthropic' }, { side: 'right', id: 'Finch', provider: 'openai' }];

function terminalMatch(days = 90) {
  const at = ago(days);
  return { id: randomUUID(), task: 'Prune the birch', mode: 'chat', status: 'finished', started_at: at, ended_at: at,
    players: players.map(player => ({ ...player })), outcome: { ended_reason: 'limit' },
    turns: [1, 2].map(sequence => ({ sequence, turn: sequence, side: players[sequence - 1].side,
      attempts: [{ prompt: 'Prune the birch', reply: 'Leaf ' + sequence, started_at: at, ended_at: at }] })) };
}

function connectorRun(db, { account, project }, days, extra = {}) {
  const record = { ...terminalMatch(days), connector_account: account, connector_project: project, ...extra };
  if (record.status === 'running') delete record.ended_at;
  saveMatch(db, record);
  db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
    .run(record.id, account, project, JSON.stringify({ task: record.task }), record.started_at, record.started_at);
  return record.id;
}

function newHub(dir) {
  const db = openHub(dir);
  initialize(db);
  return { db, account: addAccount(db, 'local', 'Silver Pine chat'), project: addProject(db, 'Orchard') };
}

const has = (db, table, id) => Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id));
const count = (db, table) => db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
// All of a run or nothing of it.
function present(db, id) {
  const found = ['connector_runs', 'matches', 'conversations'].map(table => has(db, table, id));
  assert.ok(found.every(value => value === found[0]), 'run ' + id + ' is only half there');
  assert.equal(count(db, `conversation_segments WHERE conversation_id = '${id}'`) > 0, found[0]);
  return found[0];
}

function memory(db, values) {
  const row = { id: randomUUID(), scope: 'global', kind: 'fact', status: 'verified', content: 'Birch', source: null,
    conversation_id: null, source_message_id: null, ...values };
  db.prepare(`INSERT INTO memory_entries (id, scope, conversation_id, kind, status, content, source, source_message_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.scope, row.conversation_id, row.kind, row.status, row.content, row.source, row.source_message_id, ago(90), ago(90));
}

function checkpoint(db, { account, project }, values) {
  const row = { conversation_id: null, next_actions: '[]', source_refs: '[]', ...values };
  db.prepare(`INSERT INTO checkpoints VALUES (?, ?, ?, 'Prune', '[]', '[]', '[]', '[]', ?, '[]', ?, ?, ?)`)
    .run(randomUUID(), row.conversation_id, project, row.next_actions, row.source_refs, account, ago(90));
}

async function testWhatGoes(root, ok) {
  const hub = newHub(path.join(root, 'what'));
  const { db, account, project } = hub;
  try {
    const bytes = Buffer.from('a leaf');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const artifacts = [{ name: 'leaf.txt', path: '/orchard/leaf.txt', size: bytes.length, sha256, created: true,
      text: 'a leaf', bytes: bytes.toString('base64') }];
    const old = [connectorRun(db, hub, 40, { artifacts }), connectorRun(db, hub, 90, { status: 'interrupted' })];
    // The owner deleted this record earlier, so only its plan is left.
    const planOnly = randomUUID();
    db.prepare("INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, '{}', ?, ?)")
      .run(planOnly, account, project, ago(50), ago(50));
    assert.equal(count(db, 'artifact_blobs'), 1);

    const message = id => db.prepare(`SELECT m.id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.conversation_id = ? LIMIT 1`).get(id).id;
    const stay = {
      recent: connectorRun(db, hub, 5),
      running: connectorRun(db, hub, 90, { status: 'running' }),
      leased: connectorRun(db, hub, 90),
      memory: connectorRun(db, hub, 90),
      memoryMessage: connectorRun(db, hub, 90),
      memoryText: connectorRun(db, hub, 90),
      checkpoint: connectorRun(db, hub, 90),
      checkpointText: connectorRun(db, hub, 90),
      waitingPlan: connectorRun(db, hub, 90),
      imported: connectorRun(db, hub, 90),
      synced: connectorRun(db, hub, 90, { sync_origin: 'f'.repeat(32) }),
      later: connectorRun(db, hub, 90)
    };
    db.prepare("INSERT INTO connector_run_leases VALUES (?, 'run', '{}', ?, NULL)").run(stay.leased, Date.now());
    memory(db, { conversation_id: stay.memory });
    memory(db, { source_message_id: message(stay.memoryMessage) });
    memory(db, { content: 'The answer is in run ' + stay.memoryText.toUpperCase() });
    checkpoint(db, hub, { conversation_id: stay.checkpoint });
    checkpoint(db, hub, { source_refs: JSON.stringify([message(stay.checkpointText)]) });
    db.prepare("INSERT INTO import_keys VALUES ('conversation', 'willow', ?)").run(stay.imported);
    // A table added by a later version counts too.
    db.exec('CREATE TABLE later_notes (id TEXT PRIMARY KEY, run TEXT REFERENCES matches(id))');
    db.prepare("INSERT INTO later_notes VALUES ('one', ?)").run(stay.later);
    const waiting = randomUUID();
    db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created) VALUES (?, ?, ?, ?, ?)')
      .run(waiting, account, project, JSON.stringify({ task: 'Check run ' + stay.waitingPlan }), ago(90));
    // A plan that has started and still runs names its run too.
    stay.activePlan = connectorRun(db, hub, 90);
    const active = randomUUID();
    db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
      .run(active, account, project, JSON.stringify({ task: 'Read run ' + stay.activePlan }), ago(0), ago(0));
    db.prepare("INSERT INTO connector_run_leases VALUES (?, 'player:lark', '{}', ?, NULL)").run(active, Date.now());
    const terminal = terminalMatch();
    saveMatch(db, terminal);
    db.prepare("INSERT INTO conversations VALUES ('chat', NULL, 'Imported chat', ?, ?)").run(ago(400), ago(400));

    // Nothing is set, so nothing happens and nothing is written.
    const changes = db.prepare('SELECT total_changes() AS n').get().n;
    assert.equal(keep.keepDays(db), null);
    assert.equal(keep.isDue(db), false);
    assert.equal(await keep.cleanRuns(db), null);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n, changes);
    assert.ok(old.every(id => present(db, id)));
    ok('without the setting connector runs are kept for ever and the clean-up writes nothing');

    const kept = { memories: count(db, 'memory_entries'), checkpoints: count(db, 'checkpoints') };
    // A recent run, a running one and a copy from another computer are not old runs of this hub at all.
    assert.deepEqual(keep.countOld(db, 30), { remove: 3, stay: 10 });
    keep.setKeep(db, 30);
    assert.deepEqual(await keep.cleanRuns(db), { removed: 3, done: true });
    assert.deepEqual(old.map(id => present(db, id)), [false, false]);
    assert.equal(has(db, 'connector_runs', planOnly), false);
    assert.equal(count(db, 'artifact_blobs'), 0);
    for (const [name, id] of Object.entries(stay)) assert.equal(present(db, id), true, name);
    assert.ok(has(db, 'connector_runs', waiting));
    assert.ok(has(db, 'matches', terminal.id));
    assert.ok(has(db, 'conversations', 'chat'));
    assert.deepEqual({ memories: count(db, 'memory_entries'), checkpoints: count(db, 'checkpoints') }, kept);
    assert.equal(count(db, `memory_entries WHERE conversation_id = '${stay.memory}'`), 1);
    assert.equal(count(db, `checkpoints WHERE conversation_id = '${stay.checkpoint}'`), 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    ok('old connector runs lose their plan, events, result and files, and every run something points to stays');

    const protectedRuns = Array.from({ length: 3 }, () => connectorRun(db, hub, 60));
    db.exec('CREATE TABLE plan_notes (plan TEXT REFERENCES connector_runs(id) ON DELETE CASCADE)');
    db.prepare('INSERT INTO plan_notes VALUES (?)').run(protectedRuns[0]);
    db.prepare('INSERT INTO history_release_log VALUES (?, ?, NULL, 1)').run(ago(50), protectedRuns[1]);
    db.prepare(`INSERT INTO file_stage_jobs (job, job_version, local_id, message_id, status, size, parts, state, updated_at)
      VALUES ('elm', 1, 'ash', ?, 'missing', 0, 0, 'staging', 1)`).run(message(protectedRuns[2]));
    assert.equal(keep.countOld(db, 30).remove, 0, 'linked plans and history must stay');

    const next = connectorRun(db, hub, 60);
    assert.equal(await keep.cleanRuns(db), null);
    assert.equal(present(db, next), true);
    assert.equal((await keep.cleanRuns(db, { clock: () => Date.now() + day })).done, true);
    assert.equal(present(db, next), false);
    assert.ok(protectedRuns.every(id => present(db, id)));
    ok('a clean-up runs at most once a day');

    // The loop guard counts starts in its own window, so a longer window keeps the runs it counts.
    require('../lib/hub/run-guards').configure(db, ['loop-minutes', String(100 * 24 * 60)]);
    const counted = connectorRun(db, hub, 60);
    await keep.cleanRuns(db, { clock: () => Date.now() + 2 * day + 1000 });
    assert.equal(present(db, counted), true);
    ok('runs a connector run guard still counts are kept');
  } finally { db.close(); }
}

// Every state a run can end in, and states that are not an end. Nobody knows what 'dozing' means.
const over = ['finished', 'failed', 'cancelled', 'interrupted', 'completed', 'limit', 'error', 'stopped',
  'guarded_stop', 'tool_lockdown', 'lockdown_unverified'];
const notOver = ['running', 'planned', 'dozing'];

async function testStates(root, ok) {
  const hub = newHub(path.join(root, 'states'));
  const { db } = hub;
  try {
    const old = states => states.map(status => [status, connectorRun(db, hub, 90, { status })]);
    const gone = old(over);
    const stay = old(notOver);
    // How the tools save these ends: the record is finished and its outcome has the state.
    for (const ended_reason of ['limit', 'cancelled', 'error', 'stopped', 'guarded_stop']) {
      gone.push([ended_reason, connectorRun(db, hub, 90, { outcome: { ended_reason } })]);
    }
    for (const error_code of ['tool_lockdown', 'lockdown_unverified']) {
      gone.push([error_code, connectorRun(db, hub, 90, { outcome: { ended_reason: 'error', error_code } })]);
    }
    // The status alone decides, so a reason nobody knows does not keep a finished run.
    gone.push(['dozing as a reason', connectorRun(db, hub, 90, { outcome: { ended_reason: 'dozing' } })]);
    keep.setKeep(db, 30);
    assert.deepEqual(await keep.cleanRuns(db), { removed: gone.length, done: true });
    for (const [state, id] of gone) assert.equal(present(db, id), false, state);
    for (const [state, id] of stay) assert.equal(present(db, id), true, state);
    assert.deepEqual([...require('../lib/hub/matches').endedStates].sort(), [...over].sort(), 'each ended state needs a run here');
    ok('an old run goes in every state it can end in, and a run that goes on or has an unknown state stays');
  } finally { db.close(); }
}

// Every reason the program stores in outcome.ended_reason, by the files that write it.
const reasons = {
  'lib/hub/runs.js': ['limit', 'cancelled', 'error', 'guarded_stop', 'stopped'],
  'lib/hub/run-leases.js and lib/hub/matches.js': ['interrupted'],
  'lib/image.js': ['error', 'interrupted', 'completed', 'stopped'],
  'lib/match.js': ['limit', 'agreement', 'weekly_cap', 'overage', 'error', 'spec', 'you'],
  'bin/spar.js': ['interrupted', 'preflight_refusal', 'stopped', 'error']
};

async function testReasons(root, ok) {
  const hub = newHub(path.join(root, 'reasons'));
  const { db } = hub;
  try {
    const runs = [];
    for (const [file, list] of Object.entries(reasons)) {
      for (const ended_reason of list) {
        const status = ended_reason === 'interrupted' ? 'interrupted' : 'finished';
        runs.push([file + ': ' + ended_reason, connectorRun(db, hub, 90, { status, outcome: { ended_reason } })]);
      }
    }
    const running = connectorRun(db, hub, 90, { status: 'running', outcome: { ended_reason: 'limit' } });
    keep.setKeep(db, 30);
    await keep.cleanRuns(db);
    assert.deepEqual(runs.filter(([, id]) => present(db, id)).map(([name]) => name), [], 'these runs must be cleaned');
    assert.equal(present(db, running), true, 'a running run stays whatever its reason says');
    ok('an old run that ended is cleaned for every reason the program can store');
  } finally { db.close(); }
}

async function testFiles(root, ok) {
  const hub = newHub(path.join(root, 'files'));
  const { db } = hub;
  try {
    const file = text => {
      const bytes = Buffer.from(text);
      return { name: text + '.txt', path: '/orchard/' + text + '.txt', size: bytes.length, created: true, text,
        sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.toString('base64') };
    };
    const [own, shared, loose] = ['own', 'shared', 'loose'].map(file);
    const old = connectorRun(db, hub, 90, { artifacts: [own, shared] });
    const recent = connectorRun(db, hub, 5, { artifacts: [shared] });
    // Somebody else put this file in the hub and nothing points to it.
    db.prepare('INSERT INTO artifact_blobs VALUES (?, ?)').run(loose.sha256, Buffer.from('loose'));
    keep.setKeep(db, 30);
    assert.deepEqual(await keep.cleanRuns(db), { removed: 1, done: true });
    assert.deepEqual([old, recent].map(id => present(db, id)), [false, true]);
    assert.deepEqual(db.prepare('SELECT sha256 FROM artifact_blobs').all().map(row => row.sha256).sort(),
      [shared.sha256, loose.sha256].sort());
    ok('a removed run takes only its own files, and a loose file of somebody else stays');
  } finally { db.close(); }
}

async function testPlanId(root, ok) {
  const hub = newHub(path.join(root, 'plan'));
  const { db } = hub;
  try {
    const run = extra => {
      const id = connectorRun(db, hub, 90, extra);
      const plan = randomUUID();
      db.prepare('UPDATE connector_runs SET id = ? WHERE id = ?').run(plan, id);
      db.prepare("UPDATE matches SET raw_json = json_set(raw_json, '$.id', ?) WHERE id = ?").run(plan, id);
      return { id, plan };
    };
    const old = run();
    const stay = { running: run({ status: 'running' }), leased: run(), named: run() };
    db.prepare("INSERT INTO connector_run_leases VALUES (?, 'run', '{}', ?, NULL)").run(stay.leased.plan, Date.now());
    memory(db, { content: 'The answer is in run ' + stay.named.plan });
    assert.deepEqual(keep.countOld(db, 30), { remove: 1, stay: 2 });
    keep.setKeep(db, 30);
    assert.deepEqual(await keep.cleanRuns(db), { removed: 1, done: true });
    assert.equal(has(db, 'matches', old.id), false);
    assert.equal(has(db, 'connector_runs', old.plan), false);
    for (const [name, { id, plan }] of Object.entries(stay)) {
      assert.ok(has(db, 'matches', id) && has(db, 'conversations', id) && has(db, 'connector_runs', plan), name);
    }
    ok('a run and its plan go together or stay together when their IDs differ');
  } finally { db.close(); }
}

function testRealRun(ok) {
  const result = spawnSync(process.execPath, [...flags, path.join(__dirname, 'fakes', 'run-keep-real.js')],
    { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  for (const line of result.stdout.trim().split('\n')) ok(line);
}

async function testInterrupted(root, ok) {
  const dir = path.join(root, 'crash');
  const hub = newHub(dir);
  const { db } = hub;
  try {
    const runs = Array.from({ length: 5 }, () => connectorRun(db, hub, 60));
    keep.setKeep(db, 30);
    const child = fork(__filename, ['crash', dir], { execArgv: flags });
    const [code] = await once(child, 'exit');
    assert.notEqual(code, 0, 'the clean-up must have been cut off');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(runs.filter(id => present(db, id)).length, 3);
    const cut = keep.lastClean(db);
    assert.equal(cut.done, false);
    // Another process may still be at it, so nobody takes over at once.
    assert.equal(await keep.cleanRuns(db), null);
    const later = () => Date.now() + 11 * 60 * 1000;
    assert.deepEqual(await keep.cleanRuns(db, { clock: later }), { removed: 3, done: true });
    assert.equal(runs.filter(id => present(db, id)).length, 0);
    assert.equal(keep.lastClean(db).started, cut.started, 'the rest belongs to the same clean-up');
    ok('a clean-up that is killed in the middle leaves whole runs only and is finished later');
  } finally { db.close(); }
}

// The owner makes a guard window longer after the first removal. The old limit is then too short.
async function testGuardChange(root, ok) {
  const dir = path.join(root, 'guards');
  const hub = newHub(dir);
  const { db } = hub;
  const other = openHub(dir, { recover: false });
  try {
    const runs = Array.from({ length: 4 }, () => connectorRun(db, hub, 60));
    keep.setKeep(db, 30);
    const exec = db.exec.bind(db);
    let begins = 0;
    db.exec = sql => {
      // The first one takes the day's clean-up, the second one removes a run.
      if (sql === 'BEGIN IMMEDIATE' && ++begins === 3) {
        require('../lib/hub/run-guards').configure(other, ['loop-minutes', String(100 * 24 * 60)]);
      }
      return exec(sql);
    };
    const pass = await keep.cleanRuns(db);
    delete db.exec;
    assert.deepEqual(pass, { removed: 1, done: false });
    assert.equal(runs.filter(id => present(db, id)).length, 3);
    const later = () => Date.now() + 11 * 60 * 1000;
    assert.deepEqual(await keep.cleanRuns(db, { clock: later }), { removed: 0, done: true });
    assert.equal(runs.filter(id => present(db, id)).length, 3);
    ok('a longer guard window in the middle of a clean-up stops it, and the next one keeps the runs it needs');
  } finally { other.close(); db.close(); }
}

// The guard window is short only between the claim and the first removal.
async function testGuardChangeBack(root, ok) {
  const dir = path.join(root, 'guards-back');
  const hub = newHub(dir);
  const { db } = hub;
  const other = openHub(dir, { recover: false });
  const { configure } = require('../lib/hub/run-guards');
  const long = String(100 * 24 * 60);
  try {
    const runs = Array.from({ length: 3 }, () => connectorRun(db, hub, 60));
    keep.setKeep(db, 30);
    configure(db, ['loop-minutes', long]);
    const exec = db.exec.bind(db);
    let commits = 0;
    let begins = 0;
    db.exec = sql => {
      // The second one comes after the claim.
      if (sql === 'BEGIN IMMEDIATE' && ++begins === 2) configure(other, ['loop-minutes', long]);
      const result = exec(sql);
      // The first one saves the claim.
      if (sql === 'COMMIT' && ++commits === 1) configure(other, ['loop-minutes', '10']);
      return result;
    };
    const pass = await keep.cleanRuns(db);
    delete db.exec;
    assert.ok(begins >= 2, 'the window must have been put back');
    assert.deepEqual(pass, { removed: 0, done: true });
    assert.ok(runs.every(id => present(db, id)));
    ok('a guard window that is shorter for a moment after the claim removes no run the guard still counts');
  } finally { other.close(); db.close(); }
}

// A chat server that closes while its clean-up runs stops it and goes on.
async function testStop(root, ok) {
  const hub = newHub(path.join(root, 'stop'));
  const { db } = hub;
  const { rest } = keep.timings;
  try {
    const runs = Array.from({ length: 2 }, () => connectorRun(db, hub, 60));
    keep.setKeep(db, 30);
    // The clean-up rests after its first removal, so it is still running when it is stopped.
    keep.timings.rest = 60_000;
    const stop = keep.startCleaner(() => db);
    for (let i = 0; i < 500 && runs.every(id => has(db, 'connector_runs', id)); i++) await delay(20);
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, 10_000, 'still waiting'); });
    assert.equal(await Promise.race([stop().then(() => 'stopped'), late]), 'stopped');
    clearTimeout(timer);
    assert.equal(runs.filter(id => present(db, id)).length, 1);
    ok('a chat server that closes during a clean-up stops it and does not wait for ever');
  } finally { keep.timings.rest = rest; db.close(); }
}

async function testBusy(root, ok) {
  const dir = path.join(root, 'busy');
  const hub = newHub(dir);
  const { db } = hub;
  const other = openHub(dir, { recover: false });
  const saver = fork(__filename, ['save', dir], { execArgv: flags });
  try {
    await once(saver, 'message'); // it is ready
    const runs = Array.from({ length: 12 }, () => connectorRun(db, hub, 60));
    keep.setKeep(db, 30);
    other.exec('BEGIN IMMEDIATE');
    const cleaning = keep.cleanRuns(db);
    await delay(100);
    assert.equal(runs.filter(id => present(db, id)).length, 12, 'a clean-up waits while the hub is locked');
    other.exec('COMMIT');
    const answer = Promise.race([once(saver, 'message'),
      once(saver, 'exit').then(([code, signal]) => { throw new Error(`the saving helper ended without a message (exit ${code}, signal ${signal})`); })]);
    answer.catch(() => {}); // reported where it is awaited below
    saver.send('go');
    assert.deepEqual(await cleaning, { removed: 12, done: true });
    saver.send('stop', () => {});
    const [result] = await answer;
    assert.equal(result.error, undefined);
    assert.ok(result.saved > 0);
    assert.equal(count(db, 'matches'), result.saved);
    ok('a clean-up waits for a hub in use, and saves made during it all land');

    // Something starts to point to the run after it was checked and before the lock is taken.
    const linked = connectorRun(db, hub, 60);
    const exec = db.exec.bind(db);
    let begins = 0;
    db.exec = sql => {
      // The first one takes the day's clean-up, the second one is the removal.
      if (sql === 'BEGIN IMMEDIATE' && ++begins === 2) memory(other, { conversation_id: linked });
      return exec(sql);
    };
    const pass = await keep.cleanRuns(db, { clock: () => Date.now() + day + 1000 });
    delete db.exec;
    assert.deepEqual(pass, { removed: 0, done: true });
    assert.equal(present(db, linked), true);
    ok('a run that gets a memory while the clean-up looks at it stays');

    // The background part of a chat server, on its own connection.
    db.prepare("DELETE FROM connector_run_settings WHERE key GLOB 'runs-cleaned:*'").run();
    const old = connectorRun(db, hub, 60);
    const prototype = Object.getPrototypeOf(db);
    const prepare = prototype.prepare;
    let scannedHere = false;
    prototype.prepare = function(sql) {
      if (sql.includes('SELECT m.id FROM matches m')) scannedHere = true;
      return prepare.call(this, sql);
    };
    const stop = keep.startCleaner(() => db);
    try { for (let i = 0; i < 500 && has(db, 'connector_runs', old); i++) await delay(20); }
    finally { prototype.prepare = prepare; await stop(); }
    assert.equal(scannedHere, false, 'cleanup must leave the chat thread free for saves');
    assert.equal(present(db, old), false);
    ok('a chat server cleans up in the background');
  } finally {
    saver.kill();
    other.close();
    db.close();
  }
}

// Two computers that sync. A memory and a checkpoint made on one of them can name a run of the other before
// that one hears about them, so the clean-up does nothing while sync is set up.
function computers(dir) {
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(shared, { recursive: true });
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device),
    remove: ({ device }) => keys.delete(device) };
  const sync = require('../lib/hub/sync');
  const hub = newHub(path.join(dir, 'mac'));
  const mac = hub.db;
  const pc = openHub(path.join(dir, 'pc'));
  initialize(pc);
  const tick = db => sync.syncIfEnabled(db, keystore);
  let group, key;
  return { hub, mac, pc, sync, keystore, tick,
    connect() {
      sync.init(mac, shared, { keystore });
      group = sync.config(mac).group_id;
      key = keys.get(sync.config(mac).device);
      sync.configure(pc, shared, { group, key, keystore });
      tick(mac); tick(pc); tick(mac);
    },
    settle() { for (let i = 0; i < 3; i++) { tick(mac); tick(pc); } },
    rejoin(db) { sync.configure(db, shared, { group, key, keystore }); }
  };
}

const ids = db => ({ db, account: db.prepare("SELECT id FROM provider_accounts WHERE label = 'Silver Pine chat'").get().id,
  project: db.prepare("SELECT id FROM projects WHERE name = 'Orchard'").get().id });
// The conversation of a run on a computer, also where it arrived through sync.
const copyOf = (db, run) => db.prepare(`SELECT m.id FROM matches m JOIN conversations c ON c.id = m.id
  WHERE json_extract(m.raw_json, '$.id') = ?`).get(run)?.id;
const links = db => ({ memory: db.prepare("SELECT conversation_id AS id FROM memory_entries WHERE content = 'Linked leaf'").get()?.id,
  checkpoint: db.prepare("SELECT conversation_id AS id FROM checkpoints WHERE objective = 'Prune'").get()?.id });

async function testSync(root, ok) {
  // The run is made and cleaned up on one computer, and linked on the other. Both ways round.
  for (const [cleaner, linker] of [['mac', 'pc'], ['pc', 'mac']]) {
    const two = computers(path.join(root, 'sync-' + cleaner));
    const { mac, pc } = two;
    try {
      const run = two[cleaner], other = two[linker];
      // Switched on before sync is set up.
      keep.setKeep(run, 30);
      two.connect();
      const id = connectorRun(run, ids(run), 60);
      two.tick(run);
      two.tick(other);
      const copy = copyOf(other, id);
      assert.ok(copy, 'the run reached the other computer');
      // Not synced yet when the clean-up runs.
      memory(other, { content: 'Linked leaf', conversation_id: copy });
      checkpoint(other, ids(other), { conversation_id: copy });
      const cleaned = await keep.cleanRuns(run);
      two.settle();
      for (const [name, db] of [[cleaner, run], [linker, other]]) {
        const here = copyOf(db, id);
        assert.ok(here, `the run is still on ${name} after a clean-up on ${cleaner}`);
        assert.deepEqual(links(db), { memory: here, checkpoint: here }, `the links on ${name}`);
      }
      assert.equal(cleaned, null, 'no clean-up while sync is set up');
      assert.equal(keep.isDue(run), false);
      assert.throws(() => keep.setKeep(run, 7), /sync with another computer is set up.*spar hub sync leave/s);
      assert.equal(keep.keepDays(run), 30);
      assert.match(keep.describe(run), /Nothing is cleaned up while history sync/);
      // Sync turned off for a while is still set up.
      two.sync.setEnabled(run, false);
      assert.equal(await keep.cleanRuns(run), null);
      // The setting belongs to one computer.
      assert.equal(keep.keepDays(other), null);
      // Forever can always be chosen.
      keep.setKeep(run, null);
      assert.equal(keep.keepDays(run), null);
    } finally { mac.close(); pc.close(); }
  }
  ok('with history sync set up no run is cleaned up, and the runs and their links stay on both computers');

  // Sync set up while a clean-up is under way, after it took the day's work.
  const late = newHub(path.join(root, 'late'));
  const second = openHub(path.join(root, 'late'), { recover: false });
  try {
    const run = connectorRun(late.db, late, 60);
    keep.setKeep(late.db, 30);
    const exec = late.db.exec.bind(late.db);
    let writes = 0;
    late.db.exec = sql => {
      // The first write takes the clean-up, the second one removes the run.
      if (sql === 'BEGIN IMMEDIATE' && ++writes === 2) {
        second.prepare("INSERT INTO sync_config (singleton, enabled, device, folder, group_id) VALUES (1, 1, 'd', 'f', 'g')").run();
      }
      return exec(sql);
    };
    assert.deepEqual(await keep.cleanRuns(late.db), { removed: 0, done: false });
    late.db.exec = exec;
    assert.equal(present(late.db, run), true);
  } finally { late.db.close(); second.close(); }
  ok('sync set up in the middle of a clean-up stops it before anything is removed');

  // A sync state that cannot be read.
  const dim = newHub(path.join(root, 'unreadable'));
  try {
    const run = connectorRun(dim.db, dim, 60);
    keep.setKeep(dim.db, 30);
    const prepare = dim.db.prepare.bind(dim.db);
    dim.db.prepare = sql => {
      if (/FROM sync_config/.test(sql)) throw new Error('cannot read the sync state');
      return prepare(sql);
    };
    await assert.rejects(keep.cleanRuns(dim.db), /sync state/);
    assert.throws(() => keep.setKeep(dim.db, 7), /sync state/);
    dim.db.prepare = prepare;
    assert.equal(present(dim.db, run), true);
  } finally { dim.db.close(); }
  ok('nothing is cleaned up when the sync state cannot be read');

  // Sync that was used and then removed: nothing can arrive, so the clean-up works again. What it removes
  // here stays on the other computer, links and all.
  const two = computers(path.join(root, 'left'));
  const { mac, pc } = two;
  try {
    two.connect();
    const id = connectorRun(mac, ids(mac), 60);
    two.settle();
    const copy = copyOf(pc, id);
    two.sync.leave(mac, two.keystore);
    memory(pc, { content: 'Linked leaf', conversation_id: copy });
    checkpoint(pc, ids(pc), { conversation_id: copy });
    keep.setKeep(mac, 30);
    assert.deepEqual(await keep.cleanRuns(mac), { removed: 1, done: true });
    two.tick(pc);
    two.tick(mac);
    assert.equal(present(mac, id), false);
    assert.equal(copyOf(pc, id), copy);
    assert.deepEqual(links(pc), { memory: copy, checkpoint: copy });
    // Back in the same group, nothing is taken from the other computer. Its sync from this one can stall
    // (SYNC-REJOIN-STALLS, also without a clean-up), so only that nothing is lost is checked.
    two.rejoin(mac);
    // The stall is known on one computer only: the one that rejoined, taking from the one that stayed.
    const stayed = two.sync.config(pc).device;
    for (let round = 0; round < 3; round++) {
      for (const db of [mac, pc]) {
        for (const { device, last_error: error } of two.tick(db).peers) {
          const known = db === mac && device === stayed && /Could not apply journal batch/.test(error?.message);
          if (error && !known) assert.fail(`round ${round}, ${db === mac ? 'mac' : 'pc'}: ${error.message}`);
        }
      }
    }
    assert.equal(copyOf(pc, id), copy, 'the other computer keeps its copy');
    assert.deepEqual(links(pc), { memory: copy, checkpoint: copy });
  } finally { mac.close(); pc.close(); }
  ok('after sync is removed the clean-up works again and touches no other computer');
}

function testCommand(root, ok) {
  const dir = path.join(root, 'command');
  const hub = newHub(dir);
  connectorRun(hub.db, hub, 60);
  connectorRun(hub.db, hub, 5);
  const { createTools } = require('../lib/hub/mcp-tools');
  const account = hub.db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(hub.account);
  const tools = createTools(hub.db, account, { local: true, connector: { stops: new Set() }, runAccess: 'local' });
  assert.ok(![...tools.keys()].some(name => /keep|retention|clean/.test(name)));
  hub.db.close();
  const cli = path.join(__dirname, '..', 'bin', 'spar.js');
  const env = { ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: dir };
  const markers = ['CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'GEMINI_CLI', 'SPAR_PLAYER'];
  for (const marker of markers) delete env[marker];
  const spar = (args, session = {}) => spawnSync(process.execPath, [...flags, cli, 'runs', ...args],
    { env: { ...env, ...session }, encoding: 'utf8' });
  const terminal = (answer, ...args) => spawnSync(process.execPath, [...flags, '-e',
    'process.stdin.isTTY = true; process.stdout.isTTY = true; require(process.argv[1])', cli, 'runs', ...args],
  { env, encoding: 'utf8', input: answer + '\n' });
  const forever = /Connector runs are kept forever\./;
  assert.match(spar(['status']).stdout, forever);
  assert.match(spar(['keep']).stdout, forever);
  for (const value of ['0', '-1', '1.5', 'soon', '100000']) assert.notEqual(spar(['keep', value, '--yes']).status, 0, value);
  const unasked = spar(['keep', '30']);
  assert.notEqual(unasked.status, 0);
  assert.match(unasked.stderr, /in a terminal or pass --yes/);
  for (const marker of markers) {
    const refused = spar(['keep', '30', '--yes'], { [marker]: '1' });
    assert.notEqual(refused.status, 0, marker);
    // A player is refused before the question about the session, with its own words.
    assert.match(refused.stderr, marker === 'SPAR_PLAYER' ? /Only the owner can change run settings/ : /not inside an AI session/);
  }
  const no = terminal('n', 'keep', '30');
  assert.match(no.stdout, /1 connector run that ended more than 30 days ago will be removed/);
  assert.match(no.stdout, /Nothing was changed\./);
  assert.match(spar(['status']).stdout, forever);
  const yes = terminal('y', 'keep', '30');
  assert.equal(yes.status, 0, yes.stderr);
  assert.match(spar(['status']).stdout, /Connector runs are kept for 30 days after they end\. No clean-up has run yet\./);
  assert.match(spar(['keep', '1', '--yes']).stdout, /2 connector runs that ended more than 1 day ago will be removed[^]*kept for 1 day /);
  assert.match(spar(['keep', 'forever']).stdout, forever);
  assert.match(spar(['status']).stdout, forever);
  // With history sync set up, the command refuses before it counts or asks.
  const synced = openHub(dir, { recover: false });
  synced.prepare("INSERT INTO sync_config (singleton, enabled, device, folder, group_id) VALUES (1, 0, 'd', 'f', 'g')").run();
  synced.close();
  for (const refused of [spar(['keep', '30', '--yes']), terminal('y', 'keep', '30')]) {
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /sync with another computer is set up[^]*spar hub sync leave/);
    assert.doesNotMatch(refused.stdout, /will be removed|Switch this on/);
  }
  assert.equal(spar(['keep', 'forever']).status, 0);
  const check = openHub(dir, { recover: false });
  try { assert.equal(count(check, 'connector_runs'), 2, 'the command itself removes nothing'); }
  finally { check.close(); }
  ok('spar runs keep shows how many runs would go, asks first, takes --yes and refuses AI sessions');
}

module.exports = async function testRunKeep(ok = console.log) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-run-keep-'));
  const saved = { ...keep.timings };
  Object.assign(keep.timings, { first: 10, rest: 2, busy: 10, tries: 500 });
  try {
    await testWhatGoes(root, ok);
    await testStates(root, ok);
    await testReasons(root, ok);
    await testFiles(root, ok);
    await testPlanId(root, ok);
    testRealRun(ok);
    await testInterrupted(root, ok);
    await testGuardChange(root, ok);
    await testGuardChangeBack(root, ok);
    await testStop(root, ok);
    await testBusy(root, ok);
    await testSync(root, ok);
    testCommand(root, ok);
  } finally {
    Object.assign(keep.timings, saved);
    fs.rmSync(root, { recursive: true, force: true });
  }
};

// Ends itself right before the third removal is committed.
async function crash(dir) {
  const db = openHub(dir, { recover: false });
  const exec = db.exec.bind(db);
  let commits = 0;
  db.exec = sql => {
    // The first commit takes the day's clean-up.
    if (sql === 'COMMIT' && ++commits === 4) process.kill(process.pid, 'SIGKILL');
    return exec(sql);
  };
  await keep.cleanRuns(db);
}

// Saves with the short wait a chat server uses, as fast as it can.
async function save(dir) {
  const db = openHub(dir, { busyTimeout: 250, recover: false });
  let saved = 0;
  let stopped = false;
  let failed;
  process.on('message', message => { stopped = message === 'stop'; });
  const go = once(process, 'message');
  const tell = message => new Promise(resolve => process.send(message, resolve));
  await tell('ready');
  await go;
  try {
    while (!stopped || saved < 20) {
      const match = terminalMatch(1);
      const deadline = Date.now() + 10000;
      for (;;) {
        try {
          saveMatch(db, match);
          break;
        } catch (err) {
          if (!err || (err.errcode & 255) !== 5 || Date.now() >= deadline) throw err;
          await delay(25);
        }
      }
      saved++;
      await delay(2);
    }
  } catch (error) { failed = error.message; }
  db.close();
  await tell({ saved, error: failed });
  process.disconnect();
}

if (require.main === module) {
  const [, , task, dir] = process.argv;
  const run = { crash, save }[task] ?? (() => module.exports());
  run(dir).catch(error => { console.error(error); process.exitCode = 1; });
}
