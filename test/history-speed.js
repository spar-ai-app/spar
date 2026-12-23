'use strict';

// Opening and upgrading a hub must not read a whole big table once per match, chat, piece or message.
// The check reads query plans, so a busy computer cannot make it pass or fail.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { openHub, addProject, addAccount, grant } = require('../lib/hub/store');

const big = ['messages', 'conversation_segments', 'import_keys', 'history_trust', 'history_revision', 'attachments',
  'matches', 'conversations', 'sync_versions', 'checkpoints', 'local_writes', 'attachment_trust', 'saved_by',
  'local_only_messages'];
const date = '2026-01-02T03:04:05.000Z';
const kinds = ['proven', 'proven', 'proven', 'proven', 'proven', 'held', 'imported', 'artifact', 'synced', 'gone', 'partly'];
const provenKinds = new Set(['proven', 'artifact']);
const sha = text => createHash('sha256').update(text).digest('hex');

// Takes a new hub back to the shape of the version before this change.
function downgrade(db, dir) {
  db.exec('PRAGMA foreign_keys = OFF');
  for (const { name } of db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'trigger'
    AND (name GLOB 'history_*' OR name IN ('remember_sync_device', 'retain_sync_device'))`).all()) db.exec(`DROP TRIGGER ${name}`);
  for (const table of ['local_writes', 'saved_by', 'saved_by_notice', 'history_release_counts', 'history_release_targets',
    'history_release_accounts', 'attachment_trust', 'history_revision', 'local_sync_devices']) db.exec(`DROP TABLE ${table}`);
  for (const index of ['segments_by_conversation', 'history_activity', 'history_blob', 'history_note']) {
    db.exec(`DROP INDEX IF EXISTS ${index}`);
  }
  db.exec(`CREATE TRIGGER history_insert AFTER INSERT ON messages BEGIN
      DELETE FROM history_trust WHERE message_id = new.id;
    END;
    CREATE TRIGGER history_edit AFTER UPDATE OF content, segment_id ON messages
      WHEN new.content IS NOT old.content OR new.segment_id IS NOT old.segment_id BEGIN
      DELETE FROM history_trust WHERE message_id = new.id;
    END;
    CREATE TRIGGER history_title AFTER UPDATE OF title ON conversations
      WHEN new.title IS NOT old.title BEGIN
      DELETE FROM history_trust WHERE message_id IN (
        SELECT m.id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
        WHERE s.conversation_id = new.id);
    END;
    CREATE TRIGGER history_segment AFTER UPDATE OF conversation_id, native_title, provider_account_id ON conversation_segments
      WHEN new.conversation_id IS NOT old.conversation_id OR new.native_title IS NOT old.native_title
        OR new.provider_account_id IS NOT old.provider_account_id BEGIN
      DELETE FROM history_trust WHERE message_id IN (
        SELECT id FROM messages WHERE segment_id = new.id);
    END;`);
  db.exec('PRAGMA foreign_keys = ON');
  fs.rmSync(path.join(dir, 'install-id'), { force: true });
}

// A hub of the version before this change, filled with made-up rows of every kind.
function oldHub(dir, { matches, turns, appChats, appTurns, paired }) {
  const db = openHub(dir);
  const ids = { matches: [], chats: [] };
  try {
    downgrade(db, dir);
    db.exec('BEGIN');
    ids.project = addProject(db, 'Moss Vale');
    ids.match = addAccount(db, 'local', 'spar');
    ids.accounts = ['Ivory Elm', 'Amber Wren', 'Copper Fern'].map(label => addAccount(db, 'claude', label));
    for (const account of [ids.match, ...ids.accounts]) grant(db, account, ids.project);
    const insert = sql => { const statement = db.prepare(sql); return (...values) => statement.run(...values); };
    const chat = insert('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)');
    const segment = insert(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id,
      imported_from, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
    const message = insert(`INSERT INTO messages (id, segment_id, native_id, position, role, content, model, created_at, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const trust = insert("INSERT INTO history_trust VALUES (?, ?, 'released')");
    const key = insert('INSERT INTO import_keys VALUES (?, ?, ?)');
    const match = insert("INSERT INTO matches VALUES (?, 'chat', ?)");
    const version = insert("INSERT INTO sync_versions VALUES (?, ?, ?, 1, 'peer', 0, 'peer')");
    const attachment = insert(`INSERT INTO attachments (id, message_id, name, kind, status, note)
      VALUES (?, ?, ?, 'spar-file', 'present', ?)`);
    for (let i = 0; i < matches; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, kind = kinds[i % kinds.length];
      const peer = paired && kind === 'proven' && i % (2 * kinds.length) === 0 ? (i % (4 * kinds.length) ? 'messages' : 'matches') : null;
      ids.matches.push({ id, kind: peer ? 'paired' : kind });
      chat(id, ids.project, 'Amber task ' + i, date, date);
      segment('seg-' + id, id, ids.match, `spar-match:${id}:left`, 'spar-match', date);
      match(id, JSON.stringify({ id, mode: 'chat', task: 'Amber task ' + i, status: 'finished', started_at: date,
        ended_at: date, players: [{ side: 'left', id: 'claude' }], outcome: { ended_reason: 'completed' },
        ...(kind === 'synced' && { sync_origin: 'peer' }) }));
      if (kind === 'imported') key('conversation', id, id);
      if (peer === 'matches') version('matches', 'identity-' + id, id);
      for (let turn = 0; turn < turns; turn++) {
        const prompt = `p-${i}-${turn}`, reply = `r-${i}-${turn}`;
        const text = `Amber prompt ${i} ${turn}`, answer = `Amber reply ${i} ${turn}`;
        message(prompt, 'seg-' + id, null, turn * 2, 'user', kind === 'gone' && turn === 0 ? 'Changed' : text, null, date,
          JSON.stringify({ turn: turn + 1, sequence: turn + 1, side: 'left',
            attempts: [{ prompt: text, reply: answer, started_at: date, ended_at: date }] }));
        message(reply, 'seg-' + id, null, turn * 2 + 1, 'assistant', answer, 'model-' + (i % 3), date, null);
        if (kind !== 'held') {
          if (kind !== 'partly') trust(prompt, 'spar-run');
          trust(reply, 'spar-run');
        }
        if (peer === 'messages' && turn === 0) version('messages', 'identity-' + reply, reply);
      }
      if (kind === 'artifact') {
        const hash = require('../lib/hub/sync-data').hash('notes.txt');
        message('a-' + id, 'seg-' + id, `artifact:${sha(id)}:${hash}`, turns * 2, 'user', 'Amber file ' + i, null, date, null);
        trust('a-' + id, 'spar-run');
        attachment('file-' + id, 'a-' + id, 'notes.txt', JSON.stringify({ path: 'notes.txt', sha256: sha(id) }));
      }
    }
    for (let i = 0; i < appChats; i++) {
      const id = `chat-${i}`, account = ids.accounts[i % ids.accounts.length];
      const from = ['spar-app', 'spar-app', 'claude-web', 'codex-capture'][i % 4];
      ids.chats.push(id);
      chat(id, ids.project, 'Amber chat ' + i, date, date);
      segment('seg-' + id, id, account, 'native-' + id, from, date);
      if (i % 9 === 0) key('conversation', id, id);
      for (let turn = 0; turn < appTurns; turn++) {
        const row = `c-${i}-${turn}`;
        message(row, 'seg-' + id, row, turn, turn % 2 ? 'assistant' : 'user', `Amber chat text ${i} ${turn}`, null, date, null);
        if (i % 5 === 0) key('message', row, row);
        if (i % 3 === 0 && turn < 2) trust(row, 'export');
        if (paired && i % 13 === 0 && turn === 0) version('messages', 'identity-' + row, row);
      }
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  return ids;
}

// The aliases of a statement, each with the tables it can stand for.
function aliases(sql) {
  const found = new Map();
  const skip = 'ON|WHERE|JOIN|LEFT|CROSS|SET|ORDER|VALUES|GROUP|UNION|INDEXED|LIMIT|AS';
  const pattern = new RegExp(`\\b(?:FROM|JOIN|UPDATE|INTO)\\s+(?:main\\.|temp\\.)?(\\w+)(?:\\s+(?:AS\\s+)?(?!(?:${skip})\\b)(\\w+))?`, 'gi');
  for (const [, table, alias = table] of sql.matchAll(pattern)) found.set(alias, [...(found.get(alias) ?? []), table]);
  return found;
}

// The reads of a plan that walk a big table. inner: once per row of another table. outer: once per run.
function walks(rows, sql) {
  const names = aliases(sql);
  const isBig = name => (names.get(name) ?? [name]).some(table => big.includes(table));
  const nodes = new Map(rows.map(row => [row.id, row]));
  const loops = new Map();
  const inner = [], outer = [];
  for (const row of rows) {
    const loop = /^(SCAN|SEARCH) (\w+)/.exec(row.detail);
    if (!loop) continue;
    const before = loops.get(row.parent) ?? 0;
    loops.set(row.parent, before + 1);
    // A key that many rows share is a scan too: every message key, or every piece of one account.
    const weak = isBig(loop[2]) && (loop[1] === 'SCAN' || /AUTOMATIC/.test(row.detail) ||
      /\((type=\?|entity=\?|provider_account_id=\?( AND imported_from=\?)?)\)/.test(row.detail));
    if (!weak) continue;
    let repeated = before > 0;
    for (let at = nodes.get(row.parent); at; at = nodes.get(at.parent)) repeated ||= /CORRELATED/.test(at.detail);
    (repeated ? inner : outer).push(row.detail);
  }
  return { inner, outer };
}

// Watches every statement of this process. One that walks a big table inside its own loops is reported
// at once, and one that walks a big table is reported when it runs a fourth time.
function watch(work) {
  const { DatabaseSync, StatementSync } = require('node:sqlite');
  const prepare = DatabaseSync.prototype.prepare;
  const methods = ['all', 'get', 'run', 'iterate'].filter(name => StatementSync.prototype[name]);
  const originals = methods.map(name => StatementSync.prototype[name]);
  const known = new WeakMap();
  const state = { runs: new Map(), found: [] };
  const report = (sql, plan) => {
    const text = plan.join(' | ') + ' in ' + sql.replace(/\s+/g, ' ').slice(0, 160);
    state.found.push(text);
    throw new Error('A hub query reads a big table once per row: ' + text);
  };
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest);
    if (/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i.test(sql)) known.set(statement, { db: this, sql });
    return statement;
  };
  methods.forEach((name, index) => {
    StatementSync.prototype[name] = function (...args) {
      const entry = known.get(this);
      if (entry) {
        entry.plan ??= walks(prepare.call(entry.db, 'EXPLAIN QUERY PLAN ' + entry.sql).all(), entry.sql);
        // Full-text search ranks its hits in a list of its own, once per search.
        if (entry.plan.inner.length && !/_fts MATCH/.test(entry.sql)) report(entry.sql, entry.plan.inner);
        if (entry.plan.outer.length) {
          const count = (state.runs.get(entry.sql) ?? 0) + 1;
          state.runs.set(entry.sql, count);
          if (count > 3) report(entry.sql, entry.plan.outer);
        }
      }
      return originals[index].apply(this, args);
    };
  });
  try {
    return work(() => state.runs.clear(), state.found);
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    methods.forEach((name, index) => { StatementSync.prototype[name] = originals[index]; });
  }
}

// Query plans do not show what a trigger runs, so its statements are read one by one.
function triggerWalks(db) {
  const found = [];
  for (const { name, sql } of db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'history_*'").all()) {
    const body = sql.slice(sql.search(/\bBEGIN\b/) + 5, sql.lastIndexOf('END'));
    for (const statement of body.split(';').map(part => part.replace(/\b(new|old)\.\w+/g, '?').trim()).filter(Boolean)) {
      const plan = walks(db.prepare('EXPLAIN QUERY PLAN ' + statement).all(), statement);
      // A change to an account touches that account's own pieces, so it starts from them.
      const outer = plan.outer.filter(detail => !detail.endsWith('(provider_account_id=?)'));
      if (plan.inner.length || outer.length) found.push(name + ': ' + [...plan.inner, ...outer].join(' | '));
    }
  }
  return found;
}

const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'spar-speed-'));
const hiddenFirst = `SELECT DISTINCT s.conversation_id AS id FROM conversation_segments s JOIN main.messages m ON m.segment_id = s.id
  WHERE s.imported_from = 'spar-app' AND NOT EXISTS (SELECT 1 FROM saved_by b WHERE b.segment_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'segment' AND local_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM history_trust h WHERE h.message_id = m.id AND h.trust = 'released')
    AND s.provider_account_id = ? ORDER BY s.conversation_id`;
// The raw turns of a match, read the way the first version of this change read them.
const turnRowsFirst = `SELECT m.id, m.segment_id, m.position, m.raw_json FROM main.messages m
  JOIN conversation_segments s ON s.id = m.segment_id
  WHERE s.conversation_id = ? AND s.imported_from = 'spar-match'
    AND (m.raw_json IS NOT NULL OR coalesce(m.native_id, '') NOT LIKE 'artifact:%') ORDER BY m.id`;

// Everything the quarantine reads about one hub.
function answers(db, ids) {
  const q = require('../lib/hub/quarantine');
  const preview = found => ({ ...found, messages: [...found.messages], files: [...found.files], chats: [...found.chats].sort(),
    messageIds: [...found.messageIds].sort(), fileIds: [...found.fileIds].sort(), checkpoints: [...found.checkpoints] });
  return {
    matches: ids.matches.map(({ id }) => ({ id, ran: q.ranHere(db, id), marker: q.marker(db, id), held: q.held(db, id),
      preview: preview(q.preview(db, id)) })),
    chats: ids.chats.map(id => ({ id, marker: q.marker(db, id), preview: preview(q.preview(db, id)) })),
    hidden: ids.accounts.map(account => q.hiddenChats(db, account))
  };
}

// The reads of an owner, a player and a connected app.
function reads(db, ids, step) {
  const matches = require('../lib/hub/matches');
  const q = require('../lib/hub/quarantine');
  const continuity = require('../lib/hub/continuity');
  const account = ids.accounts[0];
  const some = ids.matches.slice(0, 2 * kinds.length);
  for (const player of [false, true]) { step(); matches.listMatches(db, player); }
  step();
  for (const { id } of some) {
    const row = matches.findMatch(db, id, false);
    for (const context of [false, true, { player: true, account, remote: true }]) {
      try { matches.matchDetails(db, row, -1, 0, context); }
      catch (error) { if (error.message !== 'Unknown match.') throw error; }
    }
  }
  step();
  q.status(db, () => {});
  step();
  for (const chat of ids.accounts) q.hiddenChats(db, chat);
  step();
  require('../lib/hub/search').searchMessages(db, account, 'Amber', { releasedOnly: true, ownChats: true, excludeLocalOnly: true });
  step();
  continuity.resumeContext(db, account, { chat: 'Amber chat', owner: true, ownerNotice: () => {} });
  step();
  continuity.resumeContext(db, account, { chat: 'Amber chat', allowGlobalHistory: true });
  step();
  continuity.resumeContext(db, account, { chat: 'Amber chat', allowGlobalHistory: false });
  step();
  for (const chat of ids.chats.slice(0, 12)) continuity.showHistory(db, chat, false);
  step();
  const tools = require('../lib/hub/mcp-tools').createTools(db, require('../lib/hub/store').accountByLabel(db, 'Ivory Elm'), { remote: true });
  for (const [name, args] of [['list_conversations', {}], ['get_conversation', { conversation: ids.chats[1] }],
    ['get_messages', { conversation: ids.chats[1] }], ['search_history', { query: 'Amber' }],
    ['resume_context', { conversation: ids.chats[1] }], ['get_checkpoint', { project: 'Moss Vale' }]]) {
    step();
    const tool = tools.get('spar_' + name);
    assert.ok(tool, name);
    try { tool.run(args); }
    catch (error) { if (!error.expose) throw error; }
  }
  step();
  require('../lib/hub/recall').brief(db, { id: ids.project, name: 'Moss Vale' }, account,
    'Amber', null, { connector: true, deep: true });
  step();
  const data = require('../lib/hub/sync-data');
  const identity = (table, id) => sha(table + id);
  for (let i = 0; i < some.length; i++) {
    for (const [entity, id] of [['matches', some[i].id], ['conversations', some[i].id], ['messages', `p-${i}-0`]]) {
      data.outgoing(db, { entity, id, clock: 1 }, 'device', identity);
    }
  }
}

function open(dir) {
  const started = performance.now();
  const db = openHub(dir);
  return { db, ms: Math.round(performance.now() - started) };
}

exports.upgrade = ok => {
  const dir = temporary();
  let db;
  try {
    const ids = oldHub(dir, { matches: 3000, turns: 9, appChats: 200, appTurns: 30 });
    let ms;
    watch((step, found) => {
      try { ({ db, ms } = open(dir)); }
      catch (error) { assert.deepEqual(found, []); throw error; }
      assert.deepEqual(found, []);
      try { reads(db, ids, step); }
      catch (error) { assert.deepEqual(found, []); throw error; }
      assert.deepEqual(found, []);
    });
    assert.deepEqual(triggerWalks(db), []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'sqlite_stat1'").get().n, 0);
    const expected = ids.matches.filter(match => provenKinds.has(match.kind)).length;
    assert.equal(db.prepare("SELECT count(*) AS n FROM local_writes WHERE entity = 'match'").get().n, expected);
    ok(`An old hub with 3000 matches upgrades without a scan per match or chat (${ms} ms)`);
  } finally {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

exports.sameResults = ok => {
  for (const paired of [false, true]) {
    const dir = temporary();
    let db;
    try {
      const ids = oldHub(dir, { matches: 8 * kinds.length, turns: 3, appChats: 40, appTurns: 4, paired });
      db = openHub(dir);
      const found = answers(db, ids);
      assert.deepEqual(found.matches.filter(match => match.ran).map(match => match.id),
        ids.matches.filter(match => provenKinds.has(match.kind)).map(match => match.id));
      assert.equal(ids.matches.some(match => match.kind === 'paired'), paired);
      // The same questions without the new index, and the reads written the first way.
      db.exec('DROP INDEX segments_by_conversation');
      assert.deepEqual(answers(db, ids), found);
      const key = fs.readFileSync(path.join(dir, 'install-id'), 'utf8').trim();
      for (const { id, kind } of ids.matches) {
        const stored = db.prepare("SELECT digest FROM local_writes WHERE entity = 'match' AND id = ?").get(id)?.digest;
        if (!provenKinds.has(kind)) { assert.equal(stored, undefined, id); continue; }
        const sum = createHash('sha256').update(key);
        const rows = db.prepare(turnRowsFirst).all(id);
        for (const part of [db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(id).raw_json,
          ...rows.flatMap(row => [row.id, row.raw_json ?? ''])]) sum.update('\0').update(part);
        assert.equal(stored, '2:' + sum.digest('hex'), id);
      }
      assert.equal(db.prepare("SELECT count(*) AS n FROM local_writes WHERE entity = 'note'").get().n,
        ids.matches.filter(match => match.kind === 'artifact').length);
      assert.deepEqual(found.hidden, ids.accounts.map(account => paired ? db.prepare(hiddenFirst).all(account).map(row => row.id) : []));
      db.close();
      // The next writable open makes the index again.
      db = openHub(dir);
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'segments_by_conversation'").get());
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  ok('The upgrade gives the same proofs, releases and hidden chats as the reads written the first way');
};

// Another spar holds the write lock, as it does while it upgrades the hub.
exports.waiting = async ok => {
  const dir = temporary();
  let holder;
  try {
    oldHub(dir, { matches: 11, turns: 2, appChats: 4, appTurns: 2 });
    const { DatabaseSync } = require('node:sqlite');
    holder = new DatabaseSync(path.join(dir, 'spar.db'));
    holder.exec('BEGIN IMMEDIATE');
    // A chat app's connector asks for short waits. It gets a busy error that says why, and tries again.
    assert.throws(() => openHub(dir, { busyTimeout: 50 }),
      error => error.errcode % 256 === 5 && error.message === 'spar is updating its data in another process. Try again in a moment.');
    const script = `const { openHub } = require(${JSON.stringify(path.resolve(__dirname, '../lib/hub/store'))});
      const db = openHub(process.argv[1]);
      process.stdout.write(String(db.prepare("SELECT count(*) AS n FROM local_writes").get().n > 0));
      db.close();`;
    const child = spawn(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '-e', script, dir]);
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    const told = new Promise(resolve => child.stderr.on('data', chunk => {
      err += chunk;
      if (err.includes('spar is waiting')) resolve();
    }));
    const closed = new Promise(resolve => child.on('close', resolve));
    await Promise.race([told, closed]);
    holder.exec('ROLLBACK');
    assert.equal(await closed, 0, err);
    assert.match(err, /spar is waiting for another spar process to finish updating its data\./);
    assert.equal(out, 'true');
    ok('A second spar waits for the upgrade with a clear message, then opens the hub');
  } finally {
    holder?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

exports.oldHub = oldHub;
