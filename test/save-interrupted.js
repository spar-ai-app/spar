// Writer's comparison after interruption, before restart (race runs to completion).
// Point                              954ec161          aee6e856
// Before BEGIN                       empty             empty
// Sixth message                      empty             empty
// All messages marked                empty             empty
// Before COMMIT                      empty             empty
// After COMMIT                       full              full
// Two concurrent saves               one match         one match
// Before CREATE INDEX                not applicable    absent
// Starting CREATE INDEX              not applicable    absent 3/3
// Before the index is committed      not applicable    absent
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { openHub, addAccount, sqlite } = require('../lib/hub/store');
const { saveMatch } = require('../lib/hub/matches');
const quarantine = require('../lib/hub/quarantine');

const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
const date = '2026-01-01T00:00:00.000Z';
const sources = ['chatgpt-web', 'claude-web'];
const players = [
  { side: 'left', id: 'Lark', provider: 'anthropic' },
  { side: 'right', id: 'Finch', provider: 'openai' }
];

function match() {
  const turns = Array.from({ length: 6 }, (_, i) => ({
    sequence: i + 1, turn: i + 1, side: players[i % 2].side,
    attempts: [{ prompt: 'Birch', reply: 'Leaf ' + i, started_at: date, ended_at: date }]
  }));
  return { id: 'grove', task: 'Grove', mode: 'chat', status: 'finished', started_at: date, ended_at: date, players, turns };
}

function seed(db) {
  for (const source of sources) {
    const account = addAccount(db, source, source + ' Willow');
    db.prepare('INSERT INTO conversations VALUES (?, NULL, ?, ?, ?)').run(source, 'Willow', date, date);
    db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)')
      .run(source, source, account, source, source, date);
    db.prepare("INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at) VALUES (?, ?, ?, 0, 'user', 'Birch', ?)")
      .run(source, source, source, date);
    db.prepare("INSERT INTO import_keys VALUES ('conversation', ?, ?), ('message', ?, ?)")
      .run(source, source, source, source);
  }
}

function snapshot(db) {
  const count = table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  const messages = db.prepare(`SELECT s.conversation_id, s.native_id, m.position, m.role, m.content,
      coalesce(h.trust, 'quarantined') AS trust
    FROM messages m LEFT JOIN conversation_segments s ON s.id = m.segment_id
    LEFT JOIN history_trust h ON h.message_id = m.id
    ORDER BY s.conversation_id, m.position`).all().map(row => Object.values(row));
  return { matches: count('matches'), conversations: count('conversations'), keys: count('import_keys'), messages };
}

const beforeIndex = 'before CREATE INDEX starts';
const building = 'starting CREATE INDEX';
const beforeCommit = 'before the index is committed';
const buildRows = 200000;
const indexPoints = [beforeIndex, building, beforeCommit];

function worker(point, dir) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  function stop(name) {
    if (point !== name) return;
    process.send(name);
    Atomics.wait(wait, 0, 0, 30000);
    throw new Error('Parent did not kill at ' + name);
  }

  if (indexPoints.includes(point)) {
    const install = quarantine.installIndex;
    quarantine.installIndex = db => {
      stop(beforeIndex);
      if (point === building) fs.writeSync(1, 'starting');
      install(db);
      assert.equal(hasIndex(db), true);
      stop(beforeCommit);
    };
    openHub(dir).close();
    // A delayed signal can arrive even after commit. Keep the target alive.
    if (point === building) Atomics.wait(wait, 0, 0, 30000);
    return;
  }

  const db = openHub(dir);
  let marks = 0;
  const mark = quarantine.markRun;
  quarantine.markRun = (connection, id) => {
    // matches.js calls markRun immediately after each successful message.run.
    if (marks === 5) {
      assert.equal(snapshot(db).messages.length, 8);
      stop('middle');
    }
    mark(connection, id);
    if (++marks === 12 && point === 'marked') {
      assert.equal(db.prepare("SELECT count(*) AS n FROM history_trust WHERE trust='released'").get().n, 12);
      stop('marked');
    }
  };
  const exec = db.exec.bind(db);
  db.exec = sql => {
    if (sql === 'BEGIN IMMEDIATE') {
      stop('before');
      if (point === 'race') {
        process.send('race');
        const gate = path.join(dir, 'go');
        while (!fs.existsSync(gate)) Atomics.wait(wait, 0, 0, 5);
      }
    }
    if (sql === 'COMMIT' && point !== 'race') {
      assert.equal(marks, 12);
      stop('precommit');
    }
    const result = exec(sql);
    if (sql === 'COMMIT') stop('committed');
    return result;
  };
  try { saveMatch(db, match()); } finally { db.close(); }
}

async function interrupt(point, dir) {
  const race = point === 'race';
  const children = Array.from({ length: race ? 2 : 1 }, () =>
    fork(__filename, [point, dir], { execArgv: flags, silent: point === building, timeout: 45000 }));
  const exits = children.map(child => once(child, 'exit'));
  try {
    await Promise.all(children.map(async (child, i) => {
      if (point === building) {
        child.stderr.pipe(process.stderr);
        const [marker] = await Promise.race([once(child.stdout, 'data'), exits[i]]);
        assert.equal(String(marker), 'starting');
        return;
      }
      const [name] = await Promise.race([once(child, 'message'), exits[i]]);
      assert.equal(name, point, 'worker missed ' + point);
    }));
    if (race) fs.writeFileSync(path.join(dir, 'go'), '');
    else assert.ok(process.platform === 'win32' ? children[0].kill() : children[0].kill('SIGKILL'));
    for (const [code, signal] of await Promise.all(exits)) {
      if (race) assert.equal(code, 0);
      else assert.equal(signal, process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
    }
  } finally {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
    await Promise.allSettled(exits);
  }
}

function hasIndex(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='import_local'").get());
}

function keys(db) {
  return db.prepare(`SELECT json_group_array(json_array(type, source_id, local_id)) AS rows
    FROM (SELECT * FROM import_keys NOT INDEXED ORDER BY type, source_id)`).get().rows;
}

function checkIndex(db, expectedKeys) {
  // SQLite checks every index entry against its table, including missing entries.
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.ok(keys(db) === expectedKeys, 'import_keys changed');
  if (!hasIndex(db)) return false;
  assert.deepEqual(db.prepare('PRAGMA index_info(import_local)').all().map(row => row.name), ['type', 'local_id']);
  return true;
}

async function run(home) {
  assert.equal(os.homedir(), home);
  const dir = path.join(home, 'control');
  const control = openHub(dir);
  let empty, full;
  try {
    seed(control);
    empty = snapshot(control);
    const messages = sources.map(source => [source, source, 0, 'user', 'Birch', 'quarantined']);
    assert.deepEqual(empty, { matches: 0, conversations: 2, keys: 4, messages });
    for (let i = 0; i < 6; i++) {
      const segment = 'spar-match:grove:' + (i % 2 ? 'right' : 'left');
      messages.push(['grove', segment, i * 2, 'user', 'Birch', 'released']);
      messages.push(['grove', segment, i * 2 + 1, 'assistant', 'Leaf ' + i, 'released']);
    }
    saveMatch(control, match());
    full = snapshot(control);
    assert.deepEqual(full, { matches: 1, conversations: 3, keys: 4, messages });
  } finally { control.close(); }

  for (const point of ['before', 'middle', 'marked', 'precommit', 'committed', 'race', ...indexPoints]) {
    const runs = point === building ? 3 : 1;
    let absent = 0;
    for (let i = 0; i < runs; i++) {
      if (await trial(point, path.join(home, point + i), empty, full)) absent++;
    }
    if (indexPoints.includes(point)) console.log(point, 'absent', absent + '/' + runs, '=> complete');
    else console.log(point, point === 'committed' || point === 'race' ? 'full' : 'empty', '=> once');
  }
}

async function trial(point, folder, empty, full) {
  const index = indexPoints.includes(point);
  const initial = openHub(folder);
  let expectedKeys;
  try {
    seed(initial);
    if (index) {
      // Model the first writable open of a populated v12 hub from before the index.
      initial.exec('DROP INDEX import_local');
      if (point === building) {
        initial.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < ${buildRows})
          INSERT INTO import_keys SELECT 'message', 'source-' || n, 'local-' || n FROM ids`);
        empty = { ...empty, keys: empty.keys + buildRows };
        full = { ...full, keys: full.keys + buildRows };
      }
      expectedKeys = keys(initial);
    }
  } finally { initial.close(); }
  await interrupt(point, folder);
  let absent = false;
  if (index) {
    const Database = sqlite();
    const raw = new Database(path.join(folder, 'spar.db'), { readOnly: true });
    try {
      absent = !checkIndex(raw, expectedKeys);
      if (point !== building) assert.ok(absent);
    } finally { raw.close(); }
  }
  const db = openHub(folder);
  try {
    if (index) assert.ok(checkIndex(db, expectedKeys));
    else assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const visible = point === 'committed' || point === 'race';
    assert.deepEqual(snapshot(db), visible ? full : empty, point);
    if (point !== 'race') saveMatch(db, match());
    assert.deepEqual(snapshot(db), full, point);
    return absent;
  } finally { db.close(); }
}

module.exports = function saveInterrupted(ok) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-interrupted-'));
  try {
    const result = spawnSync(process.execPath, [...flags, __filename, 'run', home], {
      env: { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub') },
      encoding: 'utf8', timeout: 120000
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    if (require.main === module) process.stdout.write(result.stdout);
    ok('interrupted saves, concurrent saves and index creation recover exactly once');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
};

if (require.main === module) {
  const [, , point, folder] = process.argv;
  if (!point) module.exports(console.log);
  else if (point === 'run') run(folder).catch(error => { console.error(error); process.exitCode = 1; });
  else worker(point, folder);
}
