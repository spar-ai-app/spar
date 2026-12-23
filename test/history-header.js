'use strict';

// Every kind of reader against every kind of match record. Each made-up word that starts with Zq was
// never shown to the owner for release, so no answer to anyone but the owner may hold one.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { openHub, openHubReadOnly, addProject, addAccount, grant } = require('../lib/hub/store');
const q = require('../lib/hub/quarantine');
const matches = require('../lib/hub/matches');

const bin = path.resolve(__dirname, '../bin/spar.js');

async function fixture(check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-header-'));
  let db = openHub(dir);
  try {
    const project = addProject(db, 'History');
    const account = addAccount(db, 'codex', 'Codex');
    grant(db, account, project);
    const cli = (player, ...args) => spawnSync(process.execPath,
      [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), bin, ...args],
      { encoding: 'utf8', env: { ...process.env, SPAR_PLAYER: player, SPAR_HUB_DIR: dir, HOME: dir, USERPROFILE: dir } });
    return await check({ db, dir, project, account, cli, reopen() {
      db.close();
      db = openHub(dir);
      return db;
    } });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A finished match that runs here. Its header holds only made-up words the tests may show.
function localMatch(db, project, replies = ['Released reply']) {
  const record = matches.startMatch({ players: ['claude'], files: [], efforts: {}, models: {} }, 'Released title', false);
  record.connector_project = project;
  record.turns = replies.map((reply, index) => ({ sequence: index + 1, side: 'left', attempts: [{ prompt: 'Released prompt ' + index,
    reply, started_at: record.started_at, ended_at: record.started_at }] }));
  Object.assign(record, { status: 'finished', ended_at: record.started_at });
  matches.saveMatch(db, record);
  const segment = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').get(record.id).id;
  return { id: record.id, segment, record };
}

// One turn with a second try. The raw turn on the first prompt holds both tries.
function twoTries(db, project) {
  const record = matches.startMatch({ players: ['claude'], files: [], efforts: {}, models: {} }, 'Released title', false);
  const at = { started_at: record.started_at, ended_at: record.started_at };
  Object.assign(record, { connector_project: project, status: 'finished', ended_at: record.started_at,
    turns: [{ sequence: 1, side: 'left', attempts: [{ prompt: 'First prompt', reply: 'First reply', ...at },
      { prompt: 'Second prompt', reply: 'Second reply', ...at }] }] });
  matches.saveMatch(db, record);
  return record.id;
}

// The exact proofs earlier versions wrote, without the version prefix: over the raw turns only, or every row.
function oldProof({ dir }, db, id, everyRow = false) {
  const sum = createHash('sha256').update(fs.readFileSync(path.join(dir, 'install-id'), 'utf8').trim());
  const rows = db.prepare(`SELECT m.id, m.raw_json FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
    WHERE s.conversation_id = ? ${everyRow ? '' : 'AND m.raw_json IS NOT NULL'} ORDER BY m.id`).all(id);
  const header = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(id).raw_json;
  for (const part of [header, ...rows.flatMap(row => [row.id, row.raw_json ?? ''])]) sum.update('\0').update(part);
  assert.equal(db.prepare("UPDATE local_writes SET digest = ? WHERE entity = 'match' AND id = ?")
    .run(sum.digest('hex'), id).changes, 1, 'fixture');
}

// App chats of two accounts in a hub that can sync for real. Codex saves, Maple gets a chat it never had.
function appChats({ db: first, account, project, reopen }) {
  const data = require('../lib/hub/sync-data');
  const sync = require('../lib/hub/sync');
  const runs = require('../lib/hub/runs');
  const { createTools } = require('../lib/hub/mcp-tools');
  const { callTool } = require('../lib/hub/mcp');
  const nest = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-nest-'));
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device),
    remove: ({ device }) => keys.delete(device) };
  const away = 'b'.repeat(32);
  // title is the title of the next new chat.
  const chats = { db: first, other: addAccount(first, 'claude', 'Maple'), title: 'Sedge grove' };
  grant(first, chats.other, project);
  runs.initialize(first);
  for (const id of [account, chats.other]) {
    first.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(id, project, runs.historyScope);
  }
  const receive = change => {
    const { db } = chats;
    const natural = new Map();
    db.exec('UPDATE sync_config SET applying = 1');
    data.indexChanges(db, [change], natural);
    assert.equal(data.apply(db, sync.status(db).device_id, [change], natural, () => {}, undefined, 10), true);
    db.exec('UPDATE sync_config SET applying = 0');
  };
  return Object.assign(chats, {
    start: () => sync.init(chats.db, nest, { keystore }),
    tick: () => assert.equal(sync.syncIfEnabled(chats.db, keystore).last_error, undefined),
    // The tool an app uses to save its chat.
    save: chat => createTools(chats.db, { id: account, label: 'Codex' }, { local: true, connector: {} })
      .get('spar_save_conversation').run({ project, chat_id: chat, title: chats.title,
        messages: [{ id: chat, role: 'user', content: 'Sedge words' }] }).conversation_id,
    // The same tool for any account, with words of its own.
    saveAs: (id, chat, ...words) => createTools(chats.db, { id, label: 'Saver' }, { local: true, connector: {} })
      .get('spar_save_conversation').run({ project, chat_id: chat, title: chats.title,
        messages: words.map(word => ({ id: word, role: 'user', content: word + ' words' })) }),
    segment: chat => chats.db.prepare('SELECT * FROM conversation_segments WHERE conversation_id = ?').get(chat),
    // What names one chat and no other: its ID, its title and the IDs of its piece and messages.
    facts: chat => [chat, chats.db.prepare('SELECT title FROM conversations WHERE id = ?').get(chat).title, chats.segment(chat).id,
      ...chats.db.prepare('SELECT id FROM messages WHERE segment_id = ?').all(chats.segment(chat).id).map(row => row.id)],
    savedBy: chat => chats.db.prepare('SELECT account_id FROM saved_by WHERE segment_id = ?').get(chats.segment(chat).id)?.account_id,
    // A paired computer gives the chat to Maple. The version before left no mark on its messages.
    move(chat, to = chats.other, { clock = 50, marked = false } = {}) {
      const { db } = chats;
      const sent = data.outgoing(db, { entity: 'conversation_segments', id: chats.segment(chat).id, clock }, away);
      const owner = data.outgoing(db, { entity: 'provider_accounts', id: to, clock: 1 }, away).identity;
      receive({ ...sent, device: away, row: { ...sent.row, provider_account_id: owner } });
      assert.equal(chats.segment(chat).provider_account_id, to, 'fixture');
      if (marked) return;
      db.prepare(`UPDATE history_revision SET capture_run = 'app' WHERE message_id IN (
        SELECT id FROM messages WHERE segment_id = ?)`).run(chats.segment(chat).id);
    },
    // A paired computer renames an account.
    rename(id, label, clock = 50) {
      const sent = data.outgoing(chats.db, { entity: 'provider_accounts', id, clock }, away);
      receive({ ...sent, device: away, row: { ...sent.row, label } });
      assert.equal(chats.db.prepare('SELECT label FROM provider_accounts WHERE id = ?').get(id).label, label, 'fixture');
    },
    // A paired computer sends two new messages into the piece of a chat, one with its own origin and one that
    // names this computer. Then it sends a changed copy of the first message there, for the piece of another chat.
    syncIn(chat, other) {
      const { db } = chats;
      const here = sync.status(db).device_id;
      const piece = chats.segment(chat).id;
      const first = db.prepare('SELECT id, segment_id, content FROM messages WHERE segment_id = ? ORDER BY position LIMIT 1').get(piece);
      const copy = { ...data.outgoing(db, { entity: 'messages', id: first.id, clock: 90 }, here), device: away };
      const target = data.outgoing(db, { entity: 'conversation_segments', id: chats.segment(other).id, clock: 1 }, here).identity;
      for (const [index, [word, origin]] of [['Thistle', away], ['Bramble', here]].entries()) {
        const identity = data.hash(JSON.stringify(['sent', chat, word]));
        receive({ ...copy, identity, origin, row: { ...copy.row, native_id: data.hash(word), position: 7 + index, content: word + ' words' } });
        const saved = db.prepare(`SELECT m.segment_id, m.content, v.origin FROM sync_versions v JOIN messages m ON m.id = v.id
          WHERE v.entity = 'messages' AND v.identity = ?`).get(identity);
        assert.deepEqual({ ...saved }, { segment_id: piece, content: word + ' words', origin }, 'fixture');
      }
      receive({ ...copy, row: { ...copy.row, segment_id: target, content: 'Clove words' } });
      assert.deepEqual({ ...db.prepare('SELECT id, segment_id, content FROM messages WHERE id = ?').get(first.id) }, { ...first },
        'a changed copy neither moves nor changes the message');
    },
    // A later open of a hub that this version already upgraded.
    upgrade() { chats.db = reopen(); },
    // The hub as the version before left it, opened by this one. A chat app opens it, so no notice is shown here.
    firstUpgrade() {
      chats.db.exec('DROP TABLE IF EXISTS saved_by; DROP TABLE IF EXISTS saved_by_notice');
      const session = process.env.CLAUDECODE;
      process.env.CLAUDECODE = '1';
      try { chats.upgrade(); }
      finally {
        if (session === undefined) delete process.env.CLAUDECODE;
        else process.env.CLAUDECODE = session;
      }
    },
    // A local change that publishes the segment again under this computer's name.
    publish(chat) {
      const { id } = chats.segment(chat);
      chats.db.prepare("UPDATE conversation_segments SET native_title = 'Sedge' WHERE id = ?").run(id);
      chats.tick();
      assert.equal(chats.db.prepare("SELECT device FROM sync_versions WHERE entity = 'conversation_segments' AND id = ?")
        .get(id).device, sync.status(chats.db).device_id, 'fixture');
    },
    async readable(id, chat, expected, name, db = chats.db) {
      for (const remote of [false, true]) {
        const answer = await callTool(createTools(db, { id, label: 'Reader' }, { local: !remote, remote }),
          { name: 'spar_get_messages', arguments: { conversation: chat } });
        if (expected) assert.match(answer.content[0].text, /Sedge words/, name);
        else assert.equal(answer.isError, true, name);
      }
    },
    // The answer of each reading tool to an account, on this computer and remote apart.
    async each(id, chat) {
      const found = [];
      for (const remote of [false, true]) {
        const tools = createTools(chats.db, { id, label: 'Reader' }, { local: !remote, remote });
        for (const [name, args] of [['get_messages', { conversation: chat }], ['get_conversation', { conversation: chat }],
          ['resume_context', { conversation: chat }], ['list_conversations', {}], ['search_history', { query: 'words' }]]) {
          found.push({ name, remote, answer: await callTool(tools, { name: 'spar_' + name, arguments: args }) });
        }
      }
      return found;
    },
    // Everything the reading tools give an account.
    async everything(id, chat) {
      return JSON.stringify((await this.each(id, chat)).map(entry => entry.answer));
    },
    close: () => fs.rmSync(nest, { recursive: true, force: true })
  });
}

const orders = steps => steps.length ? steps.flatMap((step, index) =>
  orders(steps.filter((_, other) => other !== index)).map(rest => [step, ...rest])) : [[]];

// spar in a process of its own, as the owner: no player and no AI session.
function ownerCli(hub) {
  const node = process.execArgv.filter(arg => arg === '--experimental-sqlite');
  const env = { ...process.env, HOME: hub.dir, USERPROFILE: hub.dir, SPAR_HUB_DIR: hub.dir };
  for (const name of ['SPAR_PLAYER', 'CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'GEMINI_CLI']) delete env[name];
  return {
    // tty names the streams that count as a terminal.
    spar(args, { tty = [], input = '', extra = {} } = {}) {
      const preload = path.join(hub.dir, 'tty-' + tty.join('-') + '.cjs');
      fs.writeFileSync(preload, tty.map(name => `Object.defineProperty(process.${name}, 'isTTY', { value: true });`).join('\n'));
      return spawnSync(process.execPath, [...node, '--require', preload, bin, ...args],
        { input, encoding: 'utf8', env: { ...env, ...extra } });
    },
    count(folder) {
      const result = spawnSync(process.execPath, [...node, path.resolve(__dirname, '../scripts/proof-count.js'), folder],
        { encoding: 'utf8', env });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    }
  };
}

// A copy of the hub's database in a folder of its own.
function copyHub(db, copy) {
  const file = path.join(copy, 'spar.db');
  db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
  fs.chmodSync(file, 0o600);
  return file;
}

// What an older spar writes when an app saves a chat: no saved_by row.
function olderSave(db, project, account, chat) {
  const native = createHash('sha256').update(JSON.stringify([project, chat])).digest('hex');
  db.prepare("INSERT INTO conversations VALUES (?, ?, 'Sedge grove', '2026', '2026')").run('older-' + chat, project);
  db.prepare("INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, 'spar-app', '2026', NULL)")
    .run('older-s-' + chat, 'older-' + chat, account, native);
  db.prepare("INSERT INTO messages VALUES (?, ?, 'one', 0, 'user', 'Sedge words', NULL, '2026', NULL, NULL)")
    .run('older-m-' + chat, 'older-s-' + chat);
  db.prepare("UPDATE history_revision SET capture_run = 'app' WHERE message_id = ?").run('older-m-' + chat);
  return 'older-' + chat;
}

const rawTurn = word => ({ sequence: 1, side: 'left', attempts: [{ prompt: word + 'Prompt', reply: word + 'Reply' }] });

// A header as an outside writer could make it, with text in every field a reader might be given.
const forged = (id, extra = {}) => ({
  id, started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:00:00.000Z', mode: 'ZqMode', task: 'ZqTask',
  status: 'ZqStatus', revision: 5, writer: { pid: 1, boot: 1 }, sync_origin: null, run_mode: 'ZqRunMode',
  spar_version: 'ZqVersion', files: ['ZqFile'], notices: ['ZqNotice'], result: { text: 'ZqResult' }, extra: 'ZqExtra',
  project_id: 'ZqProject', connector_account: null, host: { os: 'ZqHost' }, git: { repo: 'ZqRepo' },
  branch_outcome: { value: 'ZqBranch', recorded_at: 'ZqDate', source: 'ZqSource' },
  // Each ID passes spar's own check for a player name, or is plain text.
  players: [{ side: 'left', id: 'claude@zq-secret', provider: 'ZqProvider', profile: 'ZqProfile', requested_model: 'ZqRequested' },
    { side: 'right', id: 'openrouter:ZqVendor/ZqModel' }, { side: 'p3', id: 'anthropic:ZqModel' },
    { side: 'p4', id: 'openrouter:vendor/Zq' + 'a'.repeat(4000) }],
  outcome: { ended_reason: 'ZqReason', error_code: 'ZqError', score: { left: 'ZqScore' } },
  unlaunched_turns: [{ ...rawTurn('ZqUnlaunched'), sequence: 2 }],
  ...extra
});

function importFile(db, dir, rows) {
  const file = path.join(dir, randomUUID() + '.jsonl');
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
  const receipt = require('../lib/hub/import').importCanonical(db, file, null, true);
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt.problems));
}

function importMatch(db, dir, id, header, raw) {
  const account = 'account-' + id;
  importFile(db, dir, [
    { type: 'account', id: account, provider: 'codex', label: 'Imported ' + id.slice(0, 8) },
    { type: 'conversation', id, title: 'Released title', match: { mode: 'chat', raw_json: JSON.stringify(header) } },
    { type: 'segment', id: 'segment-' + id, native_id: `spar-match:${id}:left`, imported_from: 'spar-match',
      provider_account_id: account, conversation_id: id },
    { type: 'message', id: 'prompt-' + id, segment_id: 'segment-' + id, role: 'user', content: 'Released prompt', position: 0,
      ...(raw && { raw_json: JSON.stringify(raw) }) },
    { type: 'message', id: 'reply-' + id, segment_id: 'segment-' + id, role: 'assistant', content: 'Released reply', position: 1 }
  ]);
}

// Rows written around spar, the way a paired computer or an unknown later writer would leave them.
function directMatch(db, project, header, raw) {
  const id = header.id;
  const account = db.prepare("SELECT id FROM provider_accounts WHERE label = 'Codex'").get().id;
  db.prepare("INSERT INTO conversations VALUES (?, ?, 'Released title', '2026', '2026')").run(id, project);
  db.prepare("INSERT INTO matches VALUES (?, 'chat', ?)").run(id, JSON.stringify(header));
  db.prepare("INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, 'spar-match', '2026', NULL)")
    .run('segment-' + id, id, account, `spar-match:${id}:left`);
  const add = db.prepare('INSERT INTO messages VALUES (?, ?, NULL, ?, ?, ?, NULL, \'2026\', ?, NULL)');
  add.run('prompt-' + id, 'segment-' + id, 0, 'user', 'Released prompt', raw ? JSON.stringify(raw) : null);
  add.run('reply-' + id, 'segment-' + id, 1, 'assistant', 'Released reply', null);
}

const release = (db, id) => {
  q.release(db, id);
  assert.equal(q.marker(db, id).trust, 'released', 'fixture');
};

const sources = {
  'local, one reply held'({ db, project }) {
    const { id } = localMatch(db, project, ['Released reply', 'ZqHeld reply']);
    db.exec("DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE content = 'ZqHeld reply')");
    return id;
  },
  'synced'({ db, project }) {
    const id = randomUUID();
    directMatch(db, project, forged(id, { sync_origin: 'peer' }), rawTurn('ZqSynced'));
    db.prepare("INSERT INTO sync_versions VALUES ('matches', ?, ?, 1, 'peer', 0, 'peer')").run(id, id);
    release(db, id);
    return id;
  },
  'synced row claiming to be local'({ db, project }) {
    const id = randomUUID();
    directMatch(db, project, forged(id), rawTurn('ZqSynced'));
    db.prepare("INSERT INTO sync_versions VALUES ('matches', ?, ?, 1, 'peer', 0, 'peer')").run(id, id);
    db.exec("UPDATE history_revision SET capture_run = 'sync'");
    release(db, id);
    return id;
  },
  'imported'({ db, dir, project }) {
    const id = randomUUID();
    importMatch(db, dir, id, forged(id, { sync_origin: undefined }));
    db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(project, id);
    release(db, id);
    return id;
  },
  'imported with raw turns, claiming to be local'({ db, dir, project }) {
    const id = randomUUID();
    importMatch(db, dir, id, forged(id), rawTurn('ZqRaw'));
    db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(project, id);
    release(db, id);
    return id;
  },
  'mixed: an import that reuses the ID of a local match'({ db, dir, project }) {
    const { id, segment } = localMatch(db, project);
    const owner = db.prepare('SELECT provider_account_id AS id FROM conversation_segments WHERE id = ?').get(segment).id;
    const { provider, label } = db.prepare('SELECT provider, label FROM provider_accounts WHERE id = ?').get(owner);
    importFile(db, dir, [
      { type: 'account', id: owner, provider, label },
      { type: 'project', id: project, name: 'History' },
      { type: 'conversation', id, title: 'ZqOtherTitle', project_id: project, match: { mode: 'chat', raw_json: JSON.stringify(forged(id)) } },
      { type: 'segment', id: segment, native_id: `spar-match:${id}:left`, imported_from: 'spar-match',
        provider_account_id: owner, conversation_id: id },
      { type: 'message', id: 'extra-' + id, segment_id: segment, role: 'assistant', content: 'Released extra', position: 50,
        raw_json: JSON.stringify(rawTurn('ZqMixed')) }
    ]);
    release(db, id);
    return id;
  },
  'local plus a raw turn no import or run wrote'({ db, project }) {
    const { id, segment } = localMatch(db, project);
    db.prepare("INSERT INTO messages VALUES (?, ?, NULL, 50, 'assistant', 'Released extra', NULL, '2099', ?, NULL)")
      .run('direct-' + id, segment, JSON.stringify(rawTurn('ZqDirect')));
    release(db, id);
    return id;
  },
  'deleted, then imported again with the same ID and text'({ db, dir, project }) {
    const { id } = localMatch(db, project);
    // Words of the record that the owner is never shown, as if this computer had written them.
    q.keepingProof(db, id, () => db.prepare("UPDATE matches SET raw_json = json_set(raw_json, '$.files', json_array('ZqFile')) WHERE id = ?").run(id));
    const header = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(id).raw_json;
    const rows = db.prepare(`SELECT m.* FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.conversation_id = ? ORDER BY m.position`).all(id);
    const segment = db.prepare('SELECT * FROM conversation_segments WHERE conversation_id = ?').get(id);
    const owner = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(segment.provider_account_id);
    require('../lib/hub/owner').deleteConversation(db, id);
    importFile(db, dir, [
      { type: 'account', id: owner.id, provider: owner.provider, label: owner.label },
      { type: 'project', id: project, name: 'History' },
      { type: 'conversation', id, title: 'Released title', project_id: project, match: { mode: 'chat', raw_json: header } },
      { type: 'segment', id: segment.id, native_id: segment.native_id, imported_from: 'spar-match',
        provider_account_id: owner.id, conversation_id: id },
      ...rows.map(row => ({ type: 'message', id: row.id, segment_id: segment.id, role: row.role, content: row.content,
        position: row.position, ...(row.raw_json && { raw_json: row.raw_json }) }))
    ]);
    release(db, id);
    return id;
  },
  'a later writer this version does not know'({ db, project }) {
    const id = randomUUID();
    directMatch(db, project, forged(id), rawTurn('ZqFuture'));
    release(db, id);
    return id;
  }
};

async function answers({ db, dir, account, project, cli }, id) {
  const found = {};
  const reader = { id: account, label: 'Codex' };
  const stored = () => db.prepare('SELECT id, raw_json FROM matches WHERE id = ?').get(id);
  // Only a real access refusal counts as refused. Anything else that throws is a failure.
  const ask = async (name, read) => {
    try { found[name] = JSON.stringify(await read()) ?? ''; }
    catch (error) {
      found[name] = (/^(Run access denied\.|Access denied|Unknown (memory|checkpoint)|Memory not found|Checkpoint not found)/
        .test(error.message) ? 'refused: ' : 'ERROR: ') + error.message;
    }
  };
  const { createTools } = require('../lib/hub/mcp-tools');
  require('../lib/hub/runs').initialize(db);
  db.prepare(`INSERT OR IGNORE INTO connector_runs (id, account_id, project_id, plan, created, started)
    VALUES (?, ?, ?, '{}', '2026', '2026')`).run(id, account, project);
  await ask('local player', () => matches.matchDetails(db, stored(), -1, 0, true));
  await ask('local player list', () => matches.listMatches(db, true));
  await ask('remote own run', () => matches.matchDetails(db, stored(), -1, 0, { player: true, remote: true, ownRun: true, account }));
  for (const remote of [false, true]) {
    const where = remote ? 'remote shared' : 'local app';
    const tools = createTools(db, reader, { local: !remote, remote, connector: { stops: new Set() } });
    await ask(where + ' conversation', () => tools.get('spar_get_conversation').run({ conversation: id }));
    await ask(where + ' list', () => tools.get('spar_list_conversations').run({}));
    for (const name of ['spar_get_run', 'spar_get_run_result', 'spar_get_run_events']) {
      await ask(`${where} ${name}`, () => tools.get(name).run({ run_id: id }));
    }
  }
  const pinnedDb = openHubReadOnly(dir);
  try {
    const { tools } = require('../lib/hub/recall').pinRecall(pinnedDb, reader, project);
    for (const [name, tool] of tools) {
      await ask('recall ' + name, () => tool.run({ spar_list_conversations: {}, spar_search_history: { query: 'Released' },
        spar_search_memory: { query: 'Released' }, spar_get_messages: { conversation: id },
        spar_get_checkpoint: { conversation: id } }[name] ?? { memory_id: id }));
    }
  } finally { pinnedDb.close(); }
  for (const args of [['runs', 'audit'], ['runs', 'audit', id], ['history', 'match', id], ['history', 'matches']]) {
    const result = cli('1', ...args);
    found['player ' + args.filter(arg => arg !== id).join(' ') + (args[2] === id ? ' ID' : '')] =
      (result.status === 0 ? '' : 'ERROR: ') + result.stdout + result.stderr;
  }
  return found;
}

const stored = (db, id) => db.prepare('SELECT id, raw_json FROM matches WHERE id = ?').get(id);
const read = (db, id, context) => matches.matchDetails(db, stored(db, id), -1, 0, context);
const prompts = match => match.turns.map(turn => turn.attempts[0].prompt);

const proofs = {
  async 'The reader context of matchDetails has no default'({ db, project }) {
    const { id } = localMatch(db, project);
    assert.throws(() => matches.matchDetails(db, stored(db, id)), /reader context/);
  },
  // A record that is read and saved again must be read as the owner, also in a player process.
  async 'A player process that reaps a dead run saves every turn'({ db, dir, account, project }) {
    require('../lib/hub/runs').initialize(db);
    const record = matches.startMatch({ players: ['claude'], files: [], efforts: {}, models: {} }, 'Released title', false);
    Object.assign(record, { connector_project: project, connector_account: account, turns: ['one', 'two'].map((word, index) =>
      ({ sequence: index + 1, side: 'left', attempts: [{ prompt: 'Prompt ' + word, reply: 'Reply ' + word,
        started_at: record.started_at, ended_at: record.started_at }] })) });
    matches.saveMatch(db, record);
    db.exec("DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE content = 'Reply two')");
    const result = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '-e',
      'require(process.argv[1]).openHub(process.argv[2]).close()', path.resolve(__dirname, '../lib/hub/store'), dir],
    { encoding: 'utf8', env: { ...process.env, SPAR_PLAYER: '1', SPAR_HUB_DIR: dir, HOME: dir, USERPROFILE: dir } });
    assert.equal(result.status, 0, result.stderr);
    const saved = read(db, record.id, false);
    assert.equal(saved.status, 'interrupted', 'the dead run was reaped');
    assert.deepEqual(prompts(saved), ['Prompt one', 'Prompt two']);
  },
  async 'Importing your own export keeps a match that ran here'({ db, dir, account, project }) {
    const { id, record } = localMatch(db, project, ['Named result', 'Later reply']);
    record.run_mode = 'fast';
    record.result = { turn: 1 };
    matches.saveMatch(db, record);
    require('../lib/hub/runs').initialize(db);
    db.prepare(`INSERT INTO connector_runs (id, account_id, project_id, plan, created, started)
      VALUES (?, ?, ?, '{}', '2026', '2026')`).run(id, account, project);
    const answer = async () => {
      const tools = require('../lib/hub/mcp-tools').createTools(db, { id: account, label: 'Codex' },
        { local: true, connector: { stops: new Set() } });
      return JSON.stringify(await tools.get('spar_get_run_result').run({ run_id: id }));
    };
    const before = { details: read(db, id, true), result: await answer() };
    const file = path.join(dir, 'own.jsonl');
    require('../lib/hub/owner').exportCanonical(db, file);
    const receipt = require('../lib/hub/import').importCanonical(db, file, null, true);
    assert.equal(receipt.status, 'completed', JSON.stringify(receipt.problems));
    assert.ok(db.prepare("SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = ?").get(id), 'fixture');
    assert.deepEqual(read(db, id, true), before.details);
    assert.equal(await answer(), before.result);
  },
  async 'Matches saved before this version prove where they ran'(hub) {
    let { db } = hub;
    const { project, dir } = hub;
    const here = localMatch(db, project).id;
    const elsewhere = randomUUID();
    importMatch(db, dir, elsewhere, forged(elsewhere), rawTurn('ZqRaw'));
    release(db, elsewhere);
    const junk = localMatch(db, project).id;
    db.prepare("UPDATE matches SET raw_json = json_set(raw_json, '$.branch_outcome', json(?)) WHERE id = ?")
      .run(JSON.stringify({ value: 'ZqBranch' }), junk);
    const synced = localMatch(db, project).id;
    db.prepare("INSERT OR REPLACE INTO sync_versions VALUES ('matches', ?, ?, 1, 'peer', 0, 'peer')").run(synced, synced);
    const before = read(db, here, true);
    db.exec('DROP TABLE local_writes');
    // A connection that only reads cannot upgrade, and without the table nothing is proven: the safe side.
    const reader = openHubReadOnly(dir);
    try { assert.equal(q.ranHere(reader, here), false); } finally { reader.close(); }
    db = hub.reopen();
    assert.deepEqual(read(db, here, true), before);
    assert.deepEqual(prompts(read(db, here, true)), ['Released prompt 0']);
    for (const id of [elsewhere, junk, synced]) assert.doesNotMatch(JSON.stringify(read(db, id, true)), /Zq|Released prompt/);
    // Only the first upgrade takes earlier matches on trust.
    db.exec('DELETE FROM local_writes');
    db = hub.reopen();
    assert.equal(prompts(read(db, here, true))[0], undefined);
  },
  async 'A decision from a paired computer keeps the proof only in the shape spar writes'({ db, project }) {
    const data = require('../lib/hub/sync-data');
    for (const [outcome, kept] of [[{ value: 'merged', recorded_at: '2026-01-02T03:04:05.000Z', source: 'owner' }, true],
      [{ value: 'merged', recorded_at: 'ZqDate', source: 'owner' }, false]]) {
      const { id } = localMatch(db, project);
      const wire = data.outgoing(db, { entity: 'matches', id, clock: 1 }, 'peer');
      const changes = [{ ...wire, clock: 2, device: 'peer', origin: 'peer', row: { ...wire.row, branch_outcome: outcome, revision: 9 } }];
      require('../lib/hub/store').transaction(db, () => {
        const natural = new Map();
        data.indexChanges(db, changes, natural);
        data.apply(db, 'here', changes, natural, () => {}, undefined, 10);
      });
      assert.equal(JSON.parse(stored(db, id).raw_json).branch_outcome.recorded_at, outcome.recorded_at, 'fixture');
      assert.equal(q.ranHere(db, id), kept);
      assert.doesNotMatch(JSON.stringify(read(db, id, true)), /Zq/);
    }
  },
  async 'A record from elsewhere names only players and models this computer has run'({ db, dir, project }) {
    localMatch(db, project);
    const local = matches.startMatch({ players: ['claude'], files: [], efforts: {}, models: {} }, 'Released title', false);
    Object.assign(local, { connector_project: project, turns: [{ sequence: 1, side: 'left', attempts: [{ prompt: 'Ask',
      reply: 'Released reply', provider: { model: 'harbor-4' }, started_at: local.started_at, ended_at: local.started_at }] }] });
    matches.saveMatch(db, local);
    for (const [model, shown] of [['harbor-4', 'harbor-4'], ['zq-hidden-words', null]]) {
      const id = randomUUID();
      importMatch(db, dir, id, forged(id, { players: [{ side: 'left', id: 'claude@zq-secret' }] }));
      db.prepare('UPDATE messages SET model = ? WHERE id = ?').run(model, 'reply-' + id);
      db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(project, id);
      release(db, id);
      const [player] = read(db, id, true).players;
      assert.equal(player.id, 'claude');
      assert.equal(player.reported_model, shown);
    }
  },
  async 'A reply deleted through sync is gone from every answer'(hub) {
    const { db, project } = hub;
    const data = require('../lib/hub/sync-data');
    const { id } = localMatch(db, project, ['Released reply', 'ZqGone reply']);
    assert.match(JSON.stringify(read(db, id, true)), /ZqGone/, 'fixture');
    const gone = db.prepare("SELECT id FROM messages WHERE content = 'ZqGone reply'").get().id;
    const wire = data.outgoing(db, { entity: 'messages', id: gone, clock: 1 }, 'here');
    const changes = [{ ...wire, clock: 2, device: 'peer', origin: 'peer', row: null }];
    require('../lib/hub/store').transaction(db, () => {
      const natural = new Map();
      data.indexChanges(db, changes, natural);
      assert.equal(data.apply(db, 'here', changes, natural, () => {}, undefined, 10), true);
    });
    assert.equal(db.prepare('SELECT 1 FROM messages WHERE id = ?').get(gone), undefined, 'fixture');
    release(db, id);
    const found = await answers(hub, id);
    for (const [name, text] of Object.entries(found)) assert.doesNotMatch(text, /ZqGone|^ERROR/, name);
    for (const name of ['local player', 'local app conversation', 'remote shared conversation']) assert.match(found[name], /Released reply/, name);
    // An upgrade that finds the reply already gone must not take the match on trust.
    db.exec('DROP TABLE local_writes');
    assert.equal(q.ranHere(hub.reopen(), id), false);
  },
  async 'An old proof is never renewed and its match is shown rebuilt'(hub) {
    const { project } = hub;
    let { db } = hub;
    const change = (id, sql) => assert.equal(db.prepare(sql + ` AND segment_id IN (
      SELECT id FROM conversation_segments WHERE conversation_id = ?)`).run(id).changes, 1, 'fixture');
    const cases = [];
    for (const everyRow of [false, true]) {
      for (const [name, sql, replies] of [
        ['deleted reply', "DELETE FROM messages WHERE content = 'Second reply'", ['First reply']],
        ['deleted prompt of a second try', "DELETE FROM messages WHERE content = 'Second prompt'", ['First reply', 'Second reply']],
        ['moved reply', "UPDATE messages SET position = 90 WHERE content = 'Second reply'", ['First reply', 'Second reply']],
        ['nothing changed', null, ['First reply', 'Second reply']]]) {
        const id = twoTries(db, project);
        oldProof(hub, db, id, everyRow);
        if (sql) change(id, sql);
        release(db, id);
        cases.push({ name: `${name}, ${everyRow ? 'every row' : 'raw turns only'}`, id, replies });
      }
    }
    const fresh = localMatch(db, project).id;
    const check = when => {
      for (const { name, id, replies } of cases) {
        assert.equal(q.ranHere(db, id), false, `${name} ${when}`);
        const shown = read(db, id, true);
        assert.deepEqual(shown.turns.map(turn => turn.attempts[0].reply), replies, `${name} ${when}`);
        assert.doesNotMatch(JSON.stringify(shown), / prompt/, `${name} ${when}`);
        if (replies.length === 1) assert.doesNotMatch(JSON.stringify(shown), /Second reply/, `${name} ${when}`);
        // The owner still sees the whole saved turn.
        assert.deepEqual(read(db, id, false).turns[0].attempts.map(attempt => [attempt.prompt, attempt.reply]),
          [['First prompt', 'First reply'], ['Second prompt', 'Second reply']], `${name} ${when}`);
      }
      assert.ok(q.ranHere(db, fresh), when);
    };
    check('before the upgrade');
    for (const when of ['after the upgrade', 'after another open']) {
      db = hub.reopen();
      check(when);
      assert.deepEqual(db.prepare("SELECT id FROM local_writes WHERE entity = 'match'").all().map(row => row.id), [fresh], when);
    }
  },
  async 'Old proofs go even when the install ID is missing'(hub) {
    let { db } = hub;
    const { id } = localMatch(db, hub.project);
    oldProof(hub, db, id);
    fs.rmSync(path.join(hub.dir, 'install-id'));
    db = hub.reopen();
    assert.equal(db.prepare("SELECT count(*) n FROM local_writes WHERE entity = 'match'").get().n, 0);
  },
  async 'The upgrade compares each saved reply with its own message'(hub) {
    const { project } = hub;
    let { db } = hub;
    const run = (extra, turns) => {
      const record = matches.startMatch({ players: ['claude', 'codex'], files: [], efforts: {}, models: {} }, 'Released title', false);
      const at = { started_at: record.started_at, ended_at: record.started_at };
      Object.assign(record, extra, { connector_project: project, status: 'finished', ended_at: record.started_at });
      record.turns = turns.map(({ side, replies }, index) => ({ sequence: index + 1, side,
        attempts: replies.map(reply => ({ prompt: 'Ask', ...(reply !== null && { reply }), ...at })) }));
      matches.saveMatch(db, record);
      return record.id;
    };
    const change = (id, sql) => assert.equal(db.prepare(sql + ` AND segment_id IN (
      SELECT id FROM conversation_segments WHERE conversation_id = ?)`).run(id).changes, 1, 'fixture');
    // The first reply and the second prompt are gone: one saved reply and one reply row are left.
    const { id: counted } = localMatch(db, project, ['ZqGone reply', 'Released reply']);
    change(counted, "DELETE FROM messages WHERE content = 'ZqGone reply'");
    change(counted, "DELETE FROM messages WHERE content = 'Released prompt 1'");
    const turns = [{ side: 'left', replies: [null, 'Second try'] }, { side: 'right', replies: ['Nul \0 and \ud800'] },
      { side: 'left', replies: [''] }];
    const moved = run({}, turns);
    change(moved, "UPDATE messages SET position = 90 WHERE content = 'Second try'");
    const edited = run({}, turns);
    change(edited, "UPDATE messages SET content = 'Other' WHERE content = 'Second try'");
    const elsewhere = run({}, turns);
    change(elsewhere, `UPDATE messages SET segment_id = (SELECT o.id FROM conversation_segments o JOIN conversation_segments s
      ON s.conversation_id = o.conversation_id AND s.id <> o.id WHERE s.id = messages.segment_id) WHERE content = 'Second try'`);
    // The prompt of a second try is gone, and both replies are left.
    const retried = run({}, [{ side: 'left', replies: ['One', 'Two'] }]);
    change(retried, 'DELETE FROM messages WHERE position = 2');
    const whole = [run({}, turns), run({ run_mode: 'fast' }, turns)];
    // Every row that is left counts as released by a run here.
    db.exec("INSERT OR REPLACE INTO history_trust SELECT id, 'spar-run', 'released' FROM messages");
    db.exec('DROP TABLE local_writes');
    db = hub.reopen();
    for (const [name, id] of Object.entries({ counted, moved, edited, elsewhere, retried })) assert.equal(q.ranHere(db, id), false, name);
    assert.doesNotMatch(JSON.stringify(read(db, counted, true)), /ZqGone/);
    for (const id of whole) assert.ok(q.ranHere(db, id), 'a complete match stays proven');
  },
  async 'A chat that a paired computer gave to another account stays closed after a local write'(hub) {
    const data = require('../lib/hub/sync-data');
    const runs = require('../lib/hub/runs');
    const { createTools } = require('../lib/hub/mcp-tools');
    const { callTool } = require('../lib/hub/mcp');
    const { account, project } = hub;
    let { db } = hub;
    const other = addAccount(db, 'claude', 'Maple');
    grant(db, other, project);
    runs.initialize(db);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runs.historyScope);
    db.exec("INSERT INTO sync_config (singleton, enabled, device, folder, group_id) VALUES (1, 1, 'here', '', 'nest')");
    const save = chat => createTools(db, { id: account, label: 'Codex' }, { local: true, connector: {} })
      .get('spar_save_conversation').run({ project, chat_id: chat, title: 'Sedge grove',
        messages: [{ id: chat, role: 'user', content: 'Sedge words' }] }).conversation_id;
    const answer = (id, remote, conversation) => callTool(createTools(db, { id, label: id === account ? 'Codex' : 'Maple' },
      { local: !remote, remote }), { name: 'spar_get_messages', arguments: { conversation } });
    const noRevision = id => db.prepare(`DELETE FROM history_revision WHERE message_id IN (SELECT m.id FROM messages m
      JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ?)`).run(id);
    const publish = id => {
      const segment = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').get(id).id;
      const entry = { entity: 'conversation_segments', id: segment, clock: 1 };
      const sent = data.outgoing(db, entry, 'here');
      data.recordLocal(db, [sent], [entry], () => {});
      return sent;
    };
    const move = sent => {
      const owner = data.outgoing(db, { entity: 'provider_accounts', id: other, clock: 1 }, 'here').identity;
      const changes = [{ ...sent, clock: 5, device: 'away', row: { ...sent.row, provider_account_id: owner } }];
      db.exec('UPDATE sync_config SET applying = 1');
      const natural = new Map();
      data.indexChanges(db, changes, natural);
      assert.equal(data.apply(db, 'here', changes, natural, () => {}, undefined, 10), true);
      db.exec('UPDATE sync_config SET applying = 0');
    };
    const localWrite = () => {
      for (const { conversation_id } of db.prepare("SELECT conversation_id FROM conversation_segments WHERE provider_account_id = ?").all(other)) {
        publish(conversation_id);
      }
    };
    const denied = async (id, name) => {
      assert.equal(db.prepare('SELECT provider_account_id AS id FROM conversation_segments WHERE conversation_id = ?').get(id).id, other, 'fixture');
      for (const remote of [false, true]) assert.equal((await answer(other, remote, id)).isError, true, name);
    };
    const bare = save('bare');
    const sent = publish(bare);
    noRevision(bare);
    move(sent);
    localWrite();
    assert.equal(db.prepare(`SELECT v.capture_run FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
      LEFT JOIN history_revision v ON v.message_id = m.id WHERE s.conversation_id = ?`).get(bare).capture_run, 'sync');
    await denied(bare, 'no revision row');
    const match = localMatch(db, project);
    const shared = publish(match.id);
    noRevision(match.id);
    move(shared);
    localWrite();
    assert.equal(db.prepare(`SELECT count(*) AS n FROM messages m JOIN history_revision v ON v.message_id = m.id
      WHERE m.segment_id = ? AND v.capture_run = 'sync'`).get(match.segment).n, 2, 'both messages of a moved match');
    // The version before the lasting mark left the messages as the app saved them, or without a revision row.
    const asApp = () => db.exec("UPDATE history_revision SET capture_run = 'app'");
    for (const [name, unmark] of [['app', asApp], ['none', noRevision]]) {
      const early = save('early-' + name);
      move(publish(early));
      unmark(early);
      await denied(early, name + ' before the upgrade');
      db = hub.reopen();
      localWrite();
      await denied(early, name + ' with a local write after the upgrade');
      const late = save('late-' + name);
      move(publish(late));
      unmark(late);
      localWrite();
      db = hub.reopen();
      await denied(late, name + ' with a local write before the upgrade');
    }
    // A chat that is synced but never moved stays open to its own app.
    const own = save('own');
    publish(own);
    for (const remote of [false, true]) assert.match((await answer(account, remote, own)).content[0].text, /Sedge words/);
  },
  // Saving the chat again gives the first app a new segment, and publishing that takes over the sync row.
  async 'A moved chat stays closed after the first app really saves it again'(hub) {
    const chats = appChats(hub);
    try {
      chats.start();
      const steps = {
        async save(moved, chat) {
          const again = chats.save(chat);
          assert.notEqual(again, moved, 'fixture');
          chats.tick();
          assert.equal(chats.db.prepare("SELECT 1 FROM sync_versions WHERE entity = 'conversation_segments' AND id = ?")
            .get(chats.segment(moved).id), undefined, 'the real save took over the sync row');
          await chats.readable(hub.account, again, true, chat + ': the first app reads its new copy');
        },
        async publish(moved) {
          chats.db.prepare("UPDATE conversation_segments SET native_title = 'Claude' WHERE id = ?").run(chats.segment(moved).id);
          chats.tick();
        },
        async upgrade() { chats.upgrade(); }
      };
      for (const order of [['save', 'upgrade', 'publish'], ['upgrade', 'save', 'publish'], ['save', 'publish', 'upgrade']]) {
        const chat = order.join(' then ');
        const moved = chats.save(chat);
        chats.tick();
        await chats.readable(hub.account, moved, true, chat + ': own chat');
        chats.move(moved);
        await chats.readable(chats.other, moved, false, chat + ': moved');
        for (const step of order) {
          await steps[step](moved, chat);
          await chats.readable(chats.other, moved, false, `${chat}: after ${step}`);
        }
      }
    } finally { chats.close(); }
  },
  async 'An app reads its own chat in a hub that never used sync, also read-only'(hub) {
    const chats = appChats(hub);
    try {
      const own = chats.save('own');
      assert.equal(chats.db.prepare('SELECT count(*) n FROM sync_versions').get().n, 0, 'fixture');
      const reader = openHubReadOnly(hub.dir);
      try {
        for (const db of [chats.db, reader]) {
          await chats.readable(hub.account, own, true, 'own', db);
          await chats.readable(chats.other, own, false, 'other', db);
        }
      } finally { reader.close(); }
    } finally { chats.close(); }
  },
  async 'A renamed account keeps its own chats and gets no moved one'(hub) {
    const chats = appChats(hub);
    try {
      chats.start();
      const own = chats.save('own');
      const moved = chats.save('moved');
      chats.tick();
      chats.move(moved);
      const check = async name => {
        const reader = openHubReadOnly(hub.dir);
        try {
          for (const db of [chats.db, reader]) {
            await chats.readable(hub.account, own, true, name + ': own', db);
            await chats.readable(chats.other, moved, false, name + ': moved', db);
          }
        } finally { reader.close(); }
      };
      chats.rename(chats.other, 'Juniper');
      await check('receiving account renamed');
      chats.upgrade();
      chats.rename(hub.account, 'Alder');
      await check('both renamed');
      const early = chats.save('early');
      chats.tick();
      chats.move(early);
      chats.rename(chats.other, 'Fern', 60);
      chats.rename(hub.account, 'Oak', 60);
      chats.upgrade();
      chats.db.prepare("UPDATE conversation_segments SET native_title = 'Oak' WHERE id = ?").run(chats.segment(early).id);
      chats.tick();
      await chats.readable(chats.other, early, false, 'both renamed before upgrade');
      await check('after another rename');
    } finally { chats.close(); }
  },
  async 'The upgrade hides a moved chat when both accounts were renamed and it was published again'(hub) {
    const chats = appChats(hub);
    try {
      chats.start();
      const own = chats.save('own');
      const moved = chats.save('moved');
      chats.tick();
      chats.move(moved);
      chats.rename(chats.other, 'Fern');
      chats.rename(hub.account, 'Oak');
      chats.publish(moved);
      chats.firstUpgrade();
      await chats.readable(chats.other, moved, false, 'moved chat');
      await chats.readable(hub.account, own, false, 'no exception for a renamed account');
      for (const chat of [own, moved]) {
        assert.equal(q.titleVisible(chats.db, chat), false, 'players see nothing');
        assert.match(JSON.stringify(require('../lib/hub/continuity').showHistory(chats.db, chat, false)), /Sedge words/, 'the owner sees it');
      }
      assert.deepEqual(new Set(q.hiddenChats(chats.db)), new Set([own, moved]));
      release(chats.db, own);
      await chats.readable(hub.account, own, true, 'released by the owner');
      assert.deepEqual(q.hiddenChats(chats.db), [moved]);
      // The upgrade runs once. A later open hides nothing more.
      const later = chats.save('later');
      chats.upgrade();
      await chats.readable(hub.account, later, true, 'saved after the upgrade');
    } finally { chats.close(); }
  },
  async 'The upgrade of a paired hub hides a moved chat when its newer copy is gone, and every other app chat'(hub) {
    const chats = appChats(hub);
    try {
      chats.start();
      const own = chats.save('own');
      for (const published of [false, true]) {
        const name = published ? 'published again' : 'not published again';
        const chat = 'sedge ' + name;
        const moved = chats.save(chat);
        chats.tick();
        chats.move(moved);
        const again = chats.save(chat);
        assert.notEqual(again, moved, 'fixture');
        chats.tick();
        if (published) {
          // Then the segment and the chat have rows of their own, and only the message has none.
          chats.db.prepare("UPDATE conversations SET updated_at = '2099' WHERE id = ?").run(moved);
          chats.publish(moved);
        }
        require('../lib/hub/owner').deleteConversation(chats.db, again);
        chats.tick();
        chats.firstUpgrade();
        await chats.readable(chats.other, moved, false, name);
        assert.ok(q.hiddenChats(chats.db).includes(moved), name);
        await chats.readable(hub.account, own, false, name + ': no proof in a paired hub, also for a chat that never moved');
      }
      const waiting = chats.save('waiting');
      chats.firstUpgrade();
      await chats.readable(hub.account, waiting, false, 'no sync row in a paired hub');
    } finally { chats.close(); }
  },
  async 'The upgrade keeps every chat readable in a hub that was never paired'(hub) {
    const chats = appChats(hub);
    try {
      const own = chats.save('own');
      const theirs = chats.saveAs(chats.other, 'theirs', 'Sedge').conversation_id;
      chats.firstUpgrade();
      assert.deepEqual([chats.savedBy(own), chats.savedBy(theirs)], [hub.account, chats.other]);
      assert.deepEqual(q.hiddenChats(chats.db), []);
      assert.equal(chats.db.prepare('SELECT count(*) n FROM saved_by_notice').get().n, 0, 'nothing to tell');
      await chats.readable(hub.account, own, true, 'own');
      await chats.readable(chats.other, theirs, true, 'their own');
      await chats.readable(chats.other, own, false, 'the chat of the first account');
      await chats.readable(hub.account, theirs, false, 'the chat of the other account');
      // The row stays right when the hub is paired later and the chat moves.
      chats.start();
      chats.tick();
      chats.move(own);
      await chats.readable(chats.other, own, false, 'moved after the upgrade');
      assert.equal(chats.savedBy(own), hub.account);
    } finally { chats.close(); }
  },
  async 'The owner is told once, in a terminal, how many chats the upgrade hid'(hub) {
    const chats = appChats(hub);
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-copy-'));
    try {
      chats.start();
      chats.save('own');
      const moved = chats.save('moved');
      chats.tick();
      chats.move(moved);
      const owner = ownerCli(hub);
      // The count script upgrades a copy and counts there.
      chats.db.exec('DROP TABLE saved_by; DROP TABLE saved_by_notice');
      copyHub(chats.db, copy);
      assert.equal(owner.count(copy).hidden_chats, 2);
      assert.equal(chats.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'saved_by'").get(), undefined, 'only the copy');
      // A chat app makes the upgrade. The notice waits for the owner's terminal.
      chats.firstUpgrade();
      chats.db.exec('UPDATE sync_config SET enabled = 0');
      const status = (terminal, extra) => {
        const result = owner.spar(['history', 'status'], { tty: terminal ? ['stdin', 'stdout', 'stderr'] : [], extra });
        assert.equal(result.status, 0, result.stderr);
        assert.doesNotMatch(result.stdout, /now hidden/);
        return result.stderr;
      };
      assert.doesNotMatch(status(false), /now hidden/, 'no terminal');
      assert.doesNotMatch(status(true, { SPAR_PLAYER: '1' }), /now hidden/, 'a player');
      assert.doesNotMatch(status(true, { CLAUDECODE: '1' }), /now hidden/, 'an AI session');
      const told = status(true);
      assert.match(told, /2 saved app chats are now hidden from players and apps/);
      assert.deepEqual(told.match(/spar history .*/g), ['spar history release --account=<account>'], 'one command');
      assert.match(told, /"Codex" 1, "Maple" 1/);
      assert.doesNotMatch(status(true), /now hidden/, 'only once');
    } finally {
      chats.close();
      fs.rmSync(copy, { recursive: true, force: true });
    }
  },
  async 'Opening a hub for reading first changes nothing in it'(hub) {
    const { db, dir, project } = hub;
    const { id } = localMatch(db, project);
    oldProof(hub, db, id);
    const chats = appChats(hub);
    const own = chats.save('own');
    db.exec('DROP TABLE saved_by; DROP TABLE saved_by_notice');
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-copy-'));
    try {
      const file = copyHub(db, copy);
      fs.copyFileSync(path.join(dir, 'install-id'), path.join(copy, 'install-id'));
      const before = fs.readFileSync(file);
      const proofs = "SELECT count(*) n FROM local_writes WHERE entity = 'match'";
      const reader = openHubReadOnly(copy);
      try {
        assert.equal(q.ranHere(reader, id), false, 'an old proof never counts');
        assert.equal(reader.prepare(proofs).get().n, 1, 'and stays');
        assert.equal(reader.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'saved_by'").get(), undefined);
        // Before the upgrade no app chat has a row, so it is hidden and nothing breaks.
        await chats.readable(hub.account, own, false, 'before the upgrade', reader);
      } finally { reader.close(); }
      assert.ok(before.equals(fs.readFileSync(file)), 'the same bytes');
      const writer = openHub(copy);
      try {
        assert.equal(writer.prepare(proofs).get().n, 0, 'a later normal open removes it');
        await chats.readable(hub.account, own, true, 'after the upgrade', writer);
      } finally { writer.close(); }
    } finally {
      chats.close();
      fs.rmSync(copy, { recursive: true, force: true });
    }
  },
  async 'The upgrade works on the oldest hub, from before sync, and hides nothing'() {
    const DatabaseSync = require('../lib/hub/store').sqlite();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-oldest-'));
    try {
      const file = path.join(dir, 'spar.db');
      fs.closeSync(fs.openSync(file, 'wx', 0o600));
      const old = new DatabaseSync(file);
      try {
        old.exec(fs.readFileSync(path.join(__dirname, 'fixtures', 'hub-v1.sql'), 'utf8'));
        old.exec(`INSERT INTO migrations VALUES (1, '2026');
          INSERT INTO provider_accounts VALUES ('codex', 'codex', 'Codex', '2026');
          INSERT INTO projects VALUES ('p', 'History', '', '2026', '2026');
          INSERT INTO conversations VALUES ('chat', 'p', 'Sedge grove', '2026', '2026');
          INSERT INTO conversation_segments VALUES ('segment', 'chat', 'codex', 'native', NULL, 'spar-app', '2026');
          INSERT INTO messages VALUES ('message', 'segment', 'one', 0, 'user', 'Sedge words', NULL, '2026', NULL);`);
      } finally { old.close(); }
      const db = openHub(dir);
      try {
        assert.deepEqual({ ...db.prepare('SELECT * FROM saved_by').get() }, { segment_id: 'segment', account_id: 'codex' });
        assert.deepEqual(q.hiddenChats(db), []);
        assert.deepEqual(db.prepare(`SELECT m.id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
          WHERE ${q.readerMessage(false)}`).all('codex').map(row => row.id), ['message']);
      } finally { db.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  },
  async 'Saving a hidden chat again from the account that holds it does not open it'(hub) {
    const chats = appChats(hub);
    try {
      chats.start();
      const moved = chats.save('moved');
      chats.tick();
      chats.move(moved);
      chats.firstUpgrade();
      // The hidden piece takes nothing. A new piece starts, and later saves go on there.
      const { conversation_id: fresh, saved } = chats.saveAs(chats.other, 'moved', 'Reed');
      assert.notEqual(fresh, moved);
      assert.equal(saved, 1);
      chats.tick();
      assert.deepEqual(chats.saveAs(chats.other, 'moved', 'Reed'), { conversation_id: fresh, saved: 0 });
      assert.deepEqual(chats.saveAs(chats.other, 'moved', 'Reed', 'Fern'), { conversation_id: fresh, saved: 1 });
      chats.tick();
      await chats.readable(chats.other, moved, false, 'the hidden chat');
      const seen = await chats.everything(chats.other, fresh);
      assert.match(seen, /Reed words/);
      assert.match(seen, /Fern words/);
      assert.doesNotMatch(seen, /Sedge words/);
      assert.deepEqual([chats.savedBy(moved), chats.savedBy(fresh)], [undefined, chats.other]);
      assert.deepEqual(q.hiddenChats(chats.db), [moved]);
      // The owner deletes the hidden chat. The app goes on in its own piece.
      require('../lib/hub/owner').deleteConversation(chats.db, moved);
      assert.deepEqual(chats.saveAs(chats.other, 'moved', 'Clove'), { conversation_id: fresh, saved: 1 });
    } finally { chats.close(); }
  },
  async 'Deleting two earlier pieces keeps a retry in the same app chat'(hub) {
    const chats = appChats(hub);
    try {
      chats.start();
      chats.save('grove');
      const old = chats.saveAs(chats.other, 'grove', 'Oak').conversation_id;
      chats.tick();
      chats.firstUpgrade();
      const moved = chats.save('grove');
      chats.tick();
      chats.move(moved);
      const save = () => chats.saveAs(chats.other, 'grove', 'Fern');
      const fresh = save().conversation_id;
      for (const chat of [old, moved]) require('../lib/hub/owner').deleteConversation(chats.db, chat);
      assert.deepEqual(save(), { conversation_id: fresh, saved: 0 });
    } finally { chats.close(); }
  },
  // Every order of a move, the renames (one account takes the old name of the first), a local write and a
  // new save by the first app. Try every upgrade position and no upgrade.
  // All orders with syncIn and renameOne too would be 12960. For these two a fixed rule picks the orders:
  // start the list at each step in turn, and read it forwards and backwards.
  async 'No order of steps lets an account read a chat that another account saved'() {
    const actions = ['move', 'rename', 'publish', 'save'];
    const turns = steps => steps.flatMap((_, at) => {
      const turned = [...steps.slice(at), ...steps.slice(0, at)];
      return [turned, [...turned].reverse()];
    });
    const cases = [...orders(actions), ...orders([...actions, 'upgrade']),
      ...turns([...actions, 'syncIn', 'renameOne']), ...turns([...actions, 'upgrade', 'syncIn', 'renameOne'])];
    // A newer piece exists only when the move or upgrade came before the save.
    for (const order of cases.slice()) {
      const save = order.indexOf('save');
      if (!order.slice(0, save).some(step => step === 'move' || step === 'upgrade')) continue;
      for (let at = save + 1; at < order.length; at++) {
        cases.push([...order.slice(0, at), 'remove', ...order.slice(at)]);
      }
    }
    // Every pair of steps runs in both orders. Only a remove before the save cannot be.
    const names = [...actions, 'upgrade', 'syncIn', 'renameOne', 'remove'];
    for (const one of names) {
      for (const two of names) {
        if (one === two || (one === 'remove' && two === 'save')) continue;
        assert.ok(cases.some(order => order.includes(one) && order.indexOf(one) < order.indexOf(two)), `${one} before ${two}`);
      }
    }
    for (const order of cases) {
      await fixture(async hub => {
        const chats = appChats(hub);
        try {
          const birch = addAccount(chats.db, 'codex', 'Birch');
          grant(chats.db, birch, hub.project);
          chats.start();
          // Every chat has a title of its own, so a title in an answer names its chat.
          chats.title = 'Heron grove';
          const first = chats.save('sedge');
          // A chat of the second account, and whether that account can prove that it saved it.
          chats.title = 'Plover grove';
          const { conversation_id: grove } = chats.saveAs(chats.other, 'grove', 'Fern');
          let groveProven = true;
          // The chat the second account makes at the end, under the ID the first app uses for its own chat.
          let theirs = null, theirsProven = false;
          // Each rename is newer than the one before.
          let clock = 50;
          chats.tick();
          // Every chat an account may see now. The third account may see none.
          const visible = reader => reader === hub.account ? [...held.keys()].filter(chat => held.get(chat))
            : reader === chats.other ? [groveProven && grove, theirsProven && theirs].filter(Boolean) : [];
          // No account reads a word that the paired computer sent. Only the account that saved a chat reads it.
          // Any other account gets an error from each direct read, and no answer names the chat.
          const checkTools = async (chat, name) => {
            const facts = chats.facts(chat);
            for (const reader of [hub.account, chats.other, birch]) {
              const found = await chats.each(reader, chat);
              const seen = JSON.stringify(found.map(entry => entry.answer));
              const allowed = visible(reader);
              for (const { name: tool, remote, answer } of found) {
                const where = `${name}: ${remote ? 'remote' : 'local'} ${tool}`;
                const { text } = answer.content[0];
                const list = tool === 'list_conversations' || tool === 'search_history';
                if (!allowed.includes(chat)) {
                  for (const fact of facts) assert.ok(!text.includes(fact), `${where} shows ${fact}`);
                  if (!list) {
                    assert.equal(answer.isError, true, where);
                    assert.doesNotMatch(text, /(Sedge|Fern|Reed) words/, where);
                  }
                }
                if (!list) continue;
                // A list holds the chats of this account and nothing else, and its total counts no other chat.
                assert.notEqual(answer.isError, true, where);
                const { items, total } = JSON.parse(text);
                assert.deepEqual(new Set(items.map(item => item.conversation_id ?? item.id)), new Set(allowed), where);
                assert.equal(total, items.length, where);
              }
              assert.doesNotMatch(seen, /(Thistle|Bramble|Clove) words/, name);
              // The first account reads its words only while it can prove that it saved a chat.
              if (reader !== hub.account || !allowed.length) assert.doesNotMatch(seen, /Sedge words/, name);
              if (reader !== chats.other || !groveProven) assert.doesNotMatch(seen, /Fern words/, name);
              if (reader !== chats.other || !theirsProven) assert.doesNotMatch(seen, /Reed words/, name);
              if (reader === chats.other && allowed.includes(chat)) {
                for (const { name: tool, remote, answer } of found) {
                  const where = `${name}: ${remote ? 'remote' : 'local'} ${tool}`;
                  assert.notEqual(answer.isError, true, where);
                  // These two tools give no message text, so they must show the chat itself.
                  if (tool === 'get_conversation' || tool === 'list_conversations') assert.ok(answer.content[0].text.includes(chat), where);
                  else assert.match(answer.content[0].text, chat === grove ? /Fern words/ : /Reed words/, where);
                }
              }
            }
          };
          // The chats the first account holds, and whether it can prove that it saved them.
          const held = new Map([[first, true]]);
          const steps = {
            move() {
              chats.move(first);
              held.delete(first);
            },
            rename() {
              clock++;
              chats.rename(hub.account, 'Alder', clock);
              chats.rename(chats.other, 'Fern', clock);
              chats.rename(birch, 'Codex', clock);
            },
            renameOne() { chats.rename(hub.account, 'Oak', ++clock); },
            syncIn() { chats.syncIn(first, grove); },
            publish() {
              chats.db.prepare("UPDATE conversation_segments SET native_title = 'Sedge' WHERE id = ?").run(chats.segment(first).id);
              chats.tick();
            },
            save() {
              chats.title = 'Osprey grove'; // only a new chat takes it
              held.set(chats.save('sedge'), true);
              chats.tick();
            },
            remove() {
              const newer = [...held.keys()].find(chat => chat !== first);
              require('../lib/hub/owner').deleteConversation(chats.db, newer);
              held.delete(newer);
              chats.tick();
            },
            upgrade() {
              chats.firstUpgrade();
              for (const chat of held.keys()) held.set(chat, false);
              groveProven = false;
            }
          };
          for (const step of order) {
            steps[step]();
            const name = `${order.join(', ')}: after ${step}`;
            for (const [chat, proven] of held) await chats.readable(hub.account, chat, proven, name);
            for (const chat of new Set([first, ...held.keys()])) {
              for (const reader of [chats.other, birch]) await chats.readable(reader, chat, false, name);
            }
            // held also has every chat that save made in place of the first one.
            for (const chat of new Set([first, grove, ...held.keys()])) await checkTools(chat, name);
          }
          chats.title = 'Bittern grove';
          theirs = chats.saveAs(chats.other, 'sedge', 'Reed').conversation_id;
          theirsProven = true;
          chats.tick();
          const name = order.join(', ');
          for (const chat of new Set([first, grove, theirs, ...held.keys()])) await checkTools(chat, name + ': the second account saved');
          const seen = await chats.everything(chats.other, theirs);
          assert.match(seen, /Reed words/, name);
          assert.doesNotMatch(seen, /Sedge words/, name);
          for (const reader of [hub.account, birch]) assert.doesNotMatch(await chats.everything(reader, theirs), /Reed words/, name);
          // The newer copies of the first app go. A later open and an upgrade then open nothing either.
          for (const chat of held.keys()) if (chat !== first) require('../lib/hub/owner').deleteConversation(chats.db, chat);
          chats.tick();
          for (const open of ['upgrade', 'firstUpgrade']) {
            chats[open]();
            for (const reader of [chats.other, birch]) await chats.readable(reader, first, false, `${name}: newer copy deleted, ${open}`);
          }
          // The last upgrade hid every chat from every account.
          groveProven = theirsProven = false;
          held.clear();
          for (const chat of [first, grove, theirs]) await checkTools(chat, name + ': at the end');
        } finally { chats.close(); }
      });
    }
    return cases.length + ' orders';
  },
  async 'A chat that moves away and back holds nothing of the other account for its first app'(hub) {
    const chats = appChats(hub);
    try {
      chats.start();
      const moved = chats.save('moved');
      const older = chats.save('older');
      chats.tick();
      for (const chat of [moved, older]) chats.move(chat);
      const { conversation_id: theirs } = chats.saveAs(chats.other, 'moved', 'Reed');
      assert.notEqual(theirs, moved);
      // An older spar still writes into the piece itself.
      chats.db.prepare("INSERT INTO messages VALUES ('older-reed', ?, 'reed', 1, 'user', 'Reed words', NULL, '2026', NULL, NULL)")
        .run(chats.segment(older).id);
      chats.tick();
      chats.move(moved, hub.account, { clock: 90 });
      chats.move(older, hub.account, { clock: 90, marked: true });
      for (const chat of [moved, older]) {
        chats.publish(chat);
        assert.equal(chats.savedBy(chat), hub.account, 'no move changes the row');
        assert.doesNotMatch(await chats.everything(hub.account, chat), /Reed words/);
        await chats.readable(chats.other, chat, false, 'the account that lost it');
      }
      await chats.readable(hub.account, moved, true, 'back at its own account');
    } finally { chats.close(); }
  },
  async 'A chat saved by an older spar that shares the hub is hidden and breaks nothing'(hub) {
    const chats = appChats(hub);
    try {
      const older = olderSave(chats.db, hub.project, hub.account, 'sedge');
      chats.upgrade();
      assert.equal(chats.savedBy(older), undefined, 'a later open makes no row');
      await chats.readable(hub.account, older, false, 'no row');
      assert.match(JSON.stringify(require('../lib/hub/continuity').showHistory(chats.db, older, false)), /Sedge words/, 'the owner sees it');
      const fresh = chats.save('sedge');
      assert.notEqual(fresh, older);
      await chats.readable(hub.account, fresh, true, 'the new piece');
      await chats.readable(hub.account, older, false, 'still no row');
      release(chats.db, older);
      await chats.readable(hub.account, older, true, 'released by the owner');
    } finally { chats.close(); }
  },
  async 'Two apps of one account read and extend the same chat'(hub) {
    const chats = appChats(hub);
    try {
      const { conversation_id: chat } = chats.saveAs(hub.account, 'shared', 'Sedge');
      const { createTools } = require('../lib/hub/mcp-tools');
      const second = createTools(chats.db, { id: hub.account, label: 'Reader', remoteApp: 'Willow' },
        { remote: true, connector: {} }).get('spar_save_conversation');
      const messages = ['Sedge', 'Fern'].map(id => ({ id, role: 'user', content: id + ' words' }));
      assert.deepEqual(second.run({ project: hub.project, chat_id: 'shared', messages }), { conversation_id: chat, saved: 1 });
      const seen = await chats.everything(hub.account, chat);
      assert.match(seen, /Sedge words/);
      assert.match(seen, /Fern words/);
      await chats.readable(chats.other, chat, false, 'another account');
      assert.equal(chats.db.prepare('SELECT count(*) n FROM saved_by').get().n, 1);
    } finally { chats.close(); }
  },
  async 'One command releases all hidden app chats of one account, for the owner only'(hub) {
    const chats = appChats(hub);
    try {
      chats.start();
      const own = [chats.save('one'), chats.save('two')];
      const moved = chats.save('moved');
      chats.tick();
      chats.move(moved);
      chats.firstUpgrade();
      const later = olderSave(chats.db, hub.project, chats.other, 'later');
      chats.db.exec('UPDATE sync_config SET enabled = 0');
      const { spar } = ownerCli(hub);
      const release = (options, ...flags) => spar(['history', 'release', '--account=Codex', ...flags], options);
      const refused = (result, reason) => {
        assert.equal(result.status, 2, result.stdout + result.stderr);
        assert.match(result.stderr, reason);
        assert.equal(q.hiddenChats(chats.db, hub.account).length, 2, 'nothing was released');
      };
      refused(release({ extra: { SPAR_PLAYER: '1' } }, '--yes'), /Only the owner/);
      for (const session of ['CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'GEMINI_CLI']) {
        refused(release({ extra: { [session]: '1' }, tty: ['stdin'] }, '--yes'), /not inside an AI session/);
      }
      refused(release({ input: 'release\n' }), /interactive terminal or pass --yes/);
      const asked = release({ tty: ['stdin'], input: 'yes\n' });
      refused(asked, /cancelled/);
      assert.match(asked.stderr, /2 saved app chats of "Codex" \(2 messages\)/);
      for (const args of [['--yes'], [own[0], '--yes'], [own[0], '--account=Codex'], ['--source', 'sync', '--yes']]) {
        refused(spar(['history', 'release', ...args]), /Usage: spar history release/);
      }
      const done = release({ tty: ['stdin'], input: 'release\n' });
      assert.equal(done.status, 0, done.stderr);
      assert.equal(JSON.parse(done.stdout).released, 2);
      for (const chat of own) await chats.readable(hub.account, chat, true, 'released');
      assert.deepEqual(new Set(q.hiddenChats(chats.db)), new Set([moved, later]), 'the other account stays as it was');
      await chats.readable(chats.other, moved, false, 'still hidden');
      assert.match(release({}, '--yes').stdout, /No hidden app chats for "Codex"/);
      // A script passes --yes and needs no terminal.
      const script = spar(['history', 'release', '--account=Maple', '--yes']);
      assert.equal(script.status, 0, script.stderr);
      assert.match(script.stderr, /2 saved app chats of "Maple" \(2 messages\)/);
      assert.deepEqual(q.hiddenChats(chats.db), []);
      assert.deepEqual(chats.db.prepare('SELECT kind FROM history_release_targets ORDER BY log_id').all().map(row => row.kind), ['account', 'account']);
      assert.equal(chats.db.prepare('SELECT count(*) n FROM saved_by').get().n, 0, 'a release makes no row');
    } finally { chats.close(); }
  },
  async 'An app saves on in a piece of its own when the reader hides the piece it has'(hub) {
    const chats = appChats(hub);
    try {
      const goesOn = async (chat, hidden, word) => {
        const { conversation_id: fresh, saved } = chats.saveAs(hub.account, chat, word);
        assert.equal(saved, 1);
        assert.match(await chats.everything(hub.account, fresh), new RegExp(word + ' words'), 'the app reads what it saved');
        assert.notEqual(fresh, hidden);
        assert.equal(chats.savedBy(fresh), hub.account);
        assert.deepEqual(chats.saveAs(hub.account, chat, word), { conversation_id: fresh, saved: 0 });
        assert.deepEqual(chats.saveAs(hub.account, chat, word, 'Clove'), { conversation_id: fresh, saved: 1 });
        const seen = await chats.everything(hub.account, fresh);
        assert.match(seen, /Clove words/);
        assert.doesNotMatch(seen, /Sedge words/);
        await chats.readable(hub.account, hidden, false, 'the hidden piece');
        assert.equal(chats.db.prepare('SELECT count(*) n FROM messages WHERE segment_id = ?').get(chats.segment(hidden).id).n, 1,
          'the hidden piece takes nothing');
      };
      // An export of another hub brings a piece with the account, source and chat ID of this app.
      importFile(chats.db, hub.dir, [
        { type: 'account', id: hub.account, provider: 'codex', label: 'Codex' },
        { type: 'project', id: hub.project, name: 'History' },
        { type: 'conversation', id: 'imported', title: 'Sedge grove', project_id: hub.project },
        { type: 'segment', id: 'imported-s', conversation_id: 'imported', provider_account_id: hub.account, imported_from: 'spar-app',
          native_id: createHash('sha256').update(JSON.stringify([hub.project, 'grove'])).digest('hex') },
        { type: 'message', id: 'imported-m', segment_id: 'imported-s', native_id: 'one', role: 'user', content: 'Sedge words', position: 0 }
      ]);
      chats.firstUpgrade();
      assert.equal(chats.savedBy('imported'), hub.account, 'fixture: the upgrade without pairing makes a row');
      await goesOn('grove', 'imported', 'Reed');
      // The same for a piece that a paired computer changed last, with the same holder.
      chats.start();
      const changed = chats.save('changed');
      chats.tick();
      chats.move(changed, hub.account);
      assert.equal(chats.savedBy(changed), hub.account, 'fixture');
      await goesOn('changed', changed, 'Fern');
    } finally { chats.close(); }
  },
  async 'The account release counts and names the files it releases, also when only files wait'(hub) {
    const chats = appChats(hub);
    try {
      const first = olderSave(chats.db, hub.project, hub.account, 'first');
      const { spar } = ownerCli(hub);
      const release = input => {
        const result = spar(['history', 'release', '--account=Codex'], { tty: ['stdin'], input: input + '\n' });
        return { ...result, counts: result.stdout.startsWith('{') ? JSON.parse(result.stdout) : null };
      };
      const attach = (id, name) => chats.db.prepare(
        "INSERT INTO attachments VALUES (?, 'older-m-first', ?, 'file', 'present', NULL, x'4142')").run(id, name);
      const held = () => chats.db.prepare('SELECT count(*) n FROM attachment_trust WHERE released = 0').get().n;
      assert.deepEqual(release('release').counts, { released: 1, attachments: 0, changed: 0 });
      // Only a file waits: it came after the release of its chat.
      attach('fern-file', 'Fern.txt');
      assert.deepEqual(q.hiddenChats(chats.db, hub.account), [], 'fixture: no message waits');
      // Without --yes these are refused before any name is printed, and the file stays held.
      for (const [who, options, reason] of [
        ['a player', { tty: ['stdin'], extra: { SPAR_PLAYER: '1' } }, /Only the owner/],
        ['an AI session', { tty: ['stdin'], extra: { CLAUDECODE: '1' } }, /not inside an AI session/],
        ['no terminal', {}, /interactive terminal or pass --yes/]]) {
        const result = spar(['history', 'release', '--account=Codex'], { ...options, input: 'release\n' });
        assert.equal(result.status, 2, who + ': ' + result.stdout + result.stderr);
        assert.match(result.stderr, reason, who);
        assert.doesNotMatch(result.stdout + result.stderr, /Fern\.txt/, who);
        assert.equal(held(), 1, who);
      }
      const asked = release('no');
      assert.equal(asked.status, 2, asked.stdout + asked.stderr);
      assert.match(asked.stderr, /Attachment "Fern\.txt"\n/);
      assert.match(asked.stderr, /1 saved app chat of "Codex" \(1 attachment\)/);
      assert.match(asked.stderr, /cancelled/);
      assert.equal(held(), 1);
      assert.deepEqual(release('release').counts, { released: 0, attachments: 1, changed: 0 });
      assert.equal(held(), 0);
      assert.match(release('release').stdout, /No hidden app chats for "Codex"/);
      // A chat waits, and a file of another chat.
      attach('reed-file', 'Reed.txt');
      const second = olderSave(chats.db, hub.project, hub.account, 'second');
      assert.deepEqual(q.hiddenChats(chats.db, hub.account), [second], 'fixture');
      const both = release('release');
      assert.match(both.stderr, /Attachment "Reed\.txt"\n/);
      assert.match(both.stderr, /2 saved app chats of "Codex" \(1 message, 1 attachment\)/);
      assert.deepEqual(both.counts, { released: 1, attachments: 1, changed: 0 });
      assert.equal(held(), 0);
      for (const chat of [first, second]) await chats.readable(hub.account, chat, true, 'released');
    } finally { chats.close(); }
  },
  async 'The audit tells two account releases with the same numbers apart, and an older spar still reads them'(hub) {
    const chats = appChats(hub);
    try {
      olderSave(chats.db, hub.project, hub.account, 'first');
      olderSave(chats.db, hub.project, chats.other, 'second');
      const { spar } = ownerCli(hub);
      for (const label of ['Codex', 'Maple']) {
        const done = spar(['history', 'release', '--account=' + label, '--yes']);
        assert.equal(done.status, 0, done.stderr);
      }
      // What an older spar writes for an account release, by position into the tables it knows.
      chats.db.exec(`INSERT INTO history_release_log VALUES ('later', NULL, NULL, 1);
        INSERT INTO history_release_counts VALUES ((SELECT max(rowid) FROM history_release_log), 0, 0);
        INSERT INTO history_release_targets VALUES ((SELECT max(rowid) FROM history_release_log), 'account', NULL)`);
      const audit = spar(['runs', 'audit']);
      assert.equal(audit.status, 0, audit.stderr);
      const plain = entries => entries.map(({ released_at, ...entry }) => entry);
      const same = { conversation_id: null, source: null, messages: 1, files: 0, checkpoints: 0, kind: 'account' };
      assert.deepEqual(plain(audit.stdout.trim().split('\n').map(line => JSON.parse(line).history_release).filter(Boolean)),
        [{ ...same, account_id: hub.account }, { ...same, account_id: chats.other }, same]);
      // The query an older spar runs for its audit.
      assert.deepEqual(plain(chats.db.prepare(`SELECT l.*, c.files, c.checkpoints, t.kind, t.checkpoint_id FROM history_release_log l
        LEFT JOIN history_release_counts c ON c.log_id = l.rowid
        LEFT JOIN history_release_targets t ON t.log_id = l.rowid ORDER BY l.rowid`).all()), Array(3).fill({ ...same, checkpoint_id: null }));
    } finally { chats.close(); }
  },
  async 'The proof of who saved a chat never leaves the hub, goes with the chat and is one key lookup'(hub) {
    const chats = appChats(hub);
    try {
      const chat = chats.save('sedge');
      const plan = chats.db.prepare(`EXPLAIN QUERY PLAN SELECT m.id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
        WHERE s.conversation_id = ? AND ${q.readableMessage}`).all(chat, hub.account).map(require('./plan-detail')).join('\n');
      assert.match(plan, /SEARCH b USING PRIMARY KEY \(segment_id=\?/);
      assert.doesNotMatch(plan, /SCAN b\b/);
      assert.ok(!Object.hasOwn(require('../lib/hub/sync-data').tables, 'saved_by'));
      const file = path.join(hub.dir, 'export.jsonl');
      require('../lib/hub/owner').exportCanonical(chats.db, file);
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /saved_by/);
      require('../lib/hub/owner').deleteConversation(chats.db, chat);
      assert.equal(chats.db.prepare('SELECT count(*) n FROM saved_by').get().n, 0);
      // A save that is refused leaves no row behind.
      assert.throws(() => chats.saveAs(hub.account, 'empty'), /at least one message/);
      assert.equal(chats.db.prepare('SELECT count(*) n FROM saved_by').get().n, 0);
    } finally { chats.close(); }
  },
  async 'A renamed account reads its own chats when another account takes its old name'(hub) {
    const chats = appChats(hub);
    try {
      const birch = addAccount(chats.db, 'codex', 'Birch');
      grant(chats.db, birch, hub.project);
      chats.start();
      const own = chats.save('own');
      const moved = chats.save('moved');
      chats.tick();
      chats.move(moved);
      chats.rename(hub.account, 'Alder');
      chats.rename(birch, 'Codex');
      const reader = openHubReadOnly(hub.dir);
      try {
        for (const db of [chats.db, reader]) {
          await chats.readable(hub.account, own, true, 'the first account', db);
          await chats.readable(birch, own, false, 'the account with the old name', db);
          await chats.readable(chats.other, moved, false, 'a moved chat', db);
        }
      } finally { reader.close(); }
    } finally { chats.close(); }
  },
  async 'Two prompts at one position give one reply'({ db, dir, project }) {
    const id = randomUUID();
    const account = 'account-' + id;
    const message = (name, role, position, day) => ({ type: 'message', id: name + id, segment_id: 'segment-' + id, native_id: name,
      role, content: 'Released ' + name, position, created_at: `2026-01-0${day}T00:00:00.000Z` });
    importFile(db, dir, [
      { type: 'account', id: account, provider: 'codex', label: 'Imported pair' },
      { type: 'conversation', id, title: 'Released title', match: { mode: 'chat', raw_json: JSON.stringify(forged(id)) } },
      { type: 'segment', id: 'segment-' + id, native_id: `spar-match:${id}:left`, imported_from: 'spar-match',
        provider_account_id: account, conversation_id: id },
      message('later', 'user', 0, 2), message('first', 'user', 0, 1), message('answer', 'assistant', 1, 3)
    ]);
    db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(project, id);
    release(db, id);
    const page = matches.matchDetails(db, stored(db, id), 1, 0, true);
    assert.deepEqual([page.total, page.has_more, page.next_offset], [1, false, null]);
    assert.deepEqual(page.turns.map(turn => turn.attempts), [[{ reply: 'Released answer',
      started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-03T00:00:00.000Z' }]]);
  },
  async 'A rebuilt match saved before records had a status still shows one'({ db, project }) {
    const { id } = localMatch(db, project, ['Released reply', 'Held reply']);
    db.exec("DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE content = 'Held reply')");
    db.prepare("UPDATE matches SET raw_json = json_remove(raw_json, '$.status') WHERE id = ?").run(id);
    assert.equal(matches.listMatches(db, true).find(match => match.id === id).status, 'finished');
  },
  async 'A paired computer that changes an app chat opens it to nobody and shows no title of its own'({ db, account, project }) {
    const data = require('../lib/hub/sync-data');
    const runs = require('../lib/hub/runs');
    const { createTools } = require('../lib/hub/mcp-tools');
    const { callTool } = require('../lib/hub/mcp');
    const other = addAccount(db, 'claude', 'Maple');
    grant(db, other, project);
    runs.initialize(db);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runs.historyScope);
    const saver = createTools(db, { id: account, label: 'Codex' }, { local: true, connector: {} });
    const save = chat => saver.get('spar_save_conversation').run({ project, chat_id: chat, title: 'Sedge grove',
      messages: [{ id: chat, role: 'user', content: 'Sedge words' }] }).conversation_id;
    const ask = (id, remote, name, args) => callTool(createTools(db, { id, label: id === account ? 'Codex' : 'Maple' },
      { local: !remote, remote }), { name: 'spar_' + name, arguments: args });
    const selectors = ['get_conversation', 'get_messages', 'resume_context'];
    const everything = async (id, remote, conversation) => JSON.stringify([
      ...await Promise.all(selectors.map(name => ask(id, remote, name, { conversation }))),
      await ask(id, remote, 'list_conversations', {}), await ask(id, remote, 'search_history', { query: 'Sedge' })]);
    const moved = save('moved');
    const segment = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').get(moved).id;
    db.exec("INSERT INTO sync_config (singleton, enabled, device, folder, group_id) VALUES (1, 1, 'here', '', 'nest')");
    const entry = { entity: 'conversation_segments', id: segment, clock: 1 };
    const sent = data.outgoing(db, entry, 'here');
    data.recordLocal(db, [sent], [entry], () => {});
    const owner = data.outgoing(db, { entity: 'provider_accounts', id: other, clock: 1 }, 'here').identity;
    const changes = [{ ...sent, clock: 5, device: 'away', row: { ...sent.row, provider_account_id: owner, native_title: 'ZqPlanted' } }];
    db.exec('UPDATE sync_config SET applying = 1');
    const natural = new Map();
    data.indexChanges(db, changes, natural);
    assert.equal(data.apply(db, 'here', changes, natural, () => {}, undefined, 10), true);
    db.exec('UPDATE sync_config SET applying = 0');
    assert.equal(db.prepare('SELECT provider_account_id AS id FROM conversation_segments WHERE id = ?').get(segment).id, other, 'fixture');
    const denied = async name => {
      for (const remote of [false, true]) {
        for (const tool of selectors) {
          const answer = await ask(other, remote, tool, { conversation: moved });
          assert.equal(answer.isError, true, name + ' ' + tool);
          assert.deepEqual(answer, await ask(other, remote, tool, { conversation: 'absent' }), name + ' ' + tool);
        }
        assert.doesNotMatch(await everything(other, remote, moved), /Sedge words|ZqPlanted/, name);
        assert.doesNotMatch(await everything(account, remote, moved), /ZqPlanted/, name);
      }
    };
    await denied('after sync');
    // A later write from here makes this computer the last writer again. The chat stays closed.
    db.exec("UPDATE sync_versions SET device = 'here' WHERE entity = 'conversation_segments'");
    await denied('after a local write');
    // A change that arrived before this version left no mark on the messages.
    db.exec("UPDATE sync_versions SET device = 'away' WHERE entity = 'conversation_segments'; UPDATE history_revision SET capture_run = 'app'");
    await denied('before the upgrade');
    // A title changed around spar: the app still reads its own chat, without that title.
    const kept = save('kept');
    db.prepare("UPDATE conversation_segments SET native_title = 'ZqPlanted' WHERE conversation_id = ?").run(kept);
    for (const remote of [false, true]) {
      const answer = await ask(account, remote, 'get_messages', { conversation: kept });
      assert.match(answer.content[0].text, /Sedge words/);
      assert.doesNotMatch(await everything(account, remote, kept), /ZqPlanted/);
    }
  },
  async 'A computer that changes its name keeps every proof'({ db, project }) {
    const first = localMatch(db, project).id;
    const hostname = os.hostname;
    let second;
    try {
      os.hostname = () => 'other-name';
      assert.ok(q.ranHere(db, first));
      second = localMatch(db, project).id;
      assert.ok(q.ranHere(db, second));
    } finally { os.hostname = hostname; }
    for (const id of [first, second]) assert.ok(q.ranHere(db, id));
  },
  async 'Earlier matches saved under two computer names are both proven at the upgrade'(hub) {
    let { db } = hub;
    const { project, dir } = hub;
    const hostname = os.hostname;
    let first;
    try {
      os.hostname = () => 'other-name';
      first = localMatch(db, project).id;
    } finally { os.hostname = hostname; }
    const second = localMatch(db, project).id;
    db.exec('DROP TABLE local_writes');
    fs.rmSync(path.join(dir, 'install-id'), { force: true });
    db = hub.reopen();
    for (const id of [first, second]) assert.ok(q.ranHere(db, id));
  },
  async 'The database copied alone proves nothing, and the whole folder carries the proof'({ db, dir, project }) {
    const { id } = localMatch(db, project);
    const file = path.join(dir, 'install-id');
    assert.match(fs.readFileSync(file, 'utf8'), /^[0-9a-f]{64}\n$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-copy-'));
    try {
      db.exec(`VACUUM INTO '${path.join(copy, 'spar.db').replaceAll("'", "''")}'`);
      fs.chmodSync(path.join(copy, 'spar.db'), 0o600);
      let other = openHub(copy);
      try {
        assert.equal(q.ranHere(other, id), false);
        assert.equal(prompts(read(other, id, true))[0], undefined);
        assert.ok(!fs.existsSync(path.join(copy, 'install-id')), 'a read makes no file');
        fs.copyFileSync(file, path.join(copy, 'install-id'));
        assert.ok(q.ranHere(other, id));
      } finally { other.close(); }
    } finally { fs.rmSync(copy, { recursive: true, force: true }); }
  },
  // The whole folder on a second computer carries the proof of the owner's own runs, and no more.
  async 'Two copies of the whole folder that later sync prove nothing from each other'({ db, dir, project }) {
    const shared = localMatch(db, project).id;
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-copy-'));
    const data = require('../lib/hub/sync-data');
    const { transaction } = require('../lib/hub/store');
    // Carries these rows from one hub into the other, the way sync applies them.
    const send = (from, to, entries) => {
      const changes = entries.map(([entity, id, change], index) => {
        const wire = data.outgoing(from, { entity, id, clock: 10 + index }, 'peer');
        return { ...wire, clock: 10 + index, device: 'peer', origin: 'peer', row: { ...wire.row, ...change } };
      });
      transaction(to, () => {
        const natural = new Map();
        data.indexChanges(to, changes, natural);
        changes.forEach(change => assert.equal(data.apply(to, 'here', [change], natural, () => {}, undefined, 10), true));
      });
    };
    let other;
    try {
      db.exec(`VACUUM INTO '${path.join(copy, 'spar.db').replaceAll("'", "''")}'`);
      fs.chmodSync(path.join(copy, 'spar.db'), 0o600);
      fs.copyFileSync(path.join(dir, 'install-id'), path.join(copy, 'install-id'));
      other = openHub(copy);
      assert.ok(q.ranHere(other, shared), 'the proof travels with the folder');
      // The second computer runs a match of its own, and reports a change to the shared one.
      const theirs = localMatch(other, project, ['ZqTheirReply']).id;
      const rows = (entity, sql) => other.prepare(sql).all(theirs).map(row => [entity, row.id]);
      send(other, db, [['conversations', theirs],
        ...rows('conversation_segments', 'SELECT id FROM conversation_segments WHERE conversation_id = ?'),
        ...rows('messages', `SELECT m.id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
          WHERE s.conversation_id = ? ORDER BY m.position`), ['matches', theirs]]);
      send(other, db, [['matches', shared, { task: 'ZqTheirTask', notices: ['ZqTheirNotice'], revision: 50 }]]);
      // The receiving hub gives a new row its own ID.
      const arrived = db.prepare('SELECT id FROM matches WHERE id <> ?').get(shared).id;
      assert.equal(JSON.parse(stored(db, arrived).raw_json).id, theirs, 'fixture');
      assert.equal(JSON.parse(stored(db, shared).raw_json).revision, 50, 'fixture');
      assert.equal(q.ranHere(db, arrived), false);
      assert.equal(q.ranHere(db, theirs), false);
      release(db, arrived);
      assert.equal(prompts(read(db, arrived, true))[0], undefined);
      assert.doesNotMatch(JSON.stringify(read(db, shared, true)), /Zq/);
      assert.doesNotMatch(db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(shared).raw_json, /Zq/);
    } finally {
      other?.close();
      fs.rmSync(copy, { recursive: true, force: true });
    }
  },
  async 'An install ID without its database proves nothing that arrives later'({ db, dir, project }) {
    localMatch(db, project);
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-copy-'));
    fs.copyFileSync(path.join(dir, 'install-id'), path.join(copy, 'install-id'));
    fs.chmodSync(path.join(copy, 'install-id'), 0o600);
    let fresh;
    try {
      fresh = openHub(copy);
      const there = addProject(fresh, 'History');
      addAccount(fresh, 'codex', 'Codex');
      assert.equal(fresh.prepare('SELECT count(*) n FROM local_writes').get().n, 0);
      const id = randomUUID();
      importMatch(fresh, copy, id, forged(id), rawTurn('ZqRaw'));
      release(fresh, id);
      assert.equal(q.ranHere(fresh, id), false);
      assert.ok(q.ranHere(fresh, localMatch(fresh, there).id));
      assert.equal(fs.readFileSync(path.join(copy, 'install-id'), 'utf8'), fs.readFileSync(path.join(dir, 'install-id'), 'utf8'));
    } finally {
      fresh?.close();
      fs.rmSync(copy, { recursive: true, force: true });
    }
  },
  async 'An upgrade that cannot make the install ID is tried again'(hub) {
    let { db } = hub;
    const { project, dir } = hub;
    const { id } = localMatch(db, project);
    const file = path.join(dir, 'install-id');
    db.exec('DROP TABLE local_writes');
    fs.rmSync(file);
    fs.mkdirSync(file);
    db = hub.reopen();
    assert.equal(q.ranHere(db, id), false);
    fs.rmdirSync(file);
    // The hub that is still open has no proof table. A save there works and proves nothing.
    const early = localMatch(db, project).id;
    assert.equal(q.ranHere(db, early), false);
    db = hub.reopen();
    for (const match of [id, early]) assert.ok(q.ranHere(db, match));
  },
  async 'The count script names why each match is unproven'({ db, dir, project }) {
    localMatch(db, project);
    const imported = randomUUID();
    importMatch(db, dir, imported, forged(imported));
    directMatch(db, project, forged(randomUUID(), { sync_origin: 'peer' }));
    directMatch(db, project, forged(randomUUID(), { branch_outcome: undefined }));
    db.exec('DROP TABLE local_writes');
    const result = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
      path.resolve(__dirname, '../scripts/proof-count.js'), dir],
    { encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { matches: 4, proven: 1, rebuilt: 0, unproven: {
      'imported conversation': 1, 'record names a sync origin': 1, 'no row that a run here released': 1 }, hidden_chats: 0 });
  },
  async 'The count script says how many matches are shown rebuilt'(hub) {
    const { db, dir, project } = hub;
    localMatch(db, project);
    oldProof(hub, db, localMatch(db, project).id);
    const { id: held } = localMatch(db, project, ['Released reply', 'Held reply']);
    db.exec("DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE content = 'Held reply')");
    assert.ok(q.ranHere(db, held), 'fixture');
    const result = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
      path.resolve(__dirname, '../scripts/proof-count.js'), dir],
    { encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { matches: 3, proven: 2, rebuilt: 2,
      unproven: { 'passes the upgrade checks but has no matching proof': 1 }, hidden_chats: 0 });
  },
  async 'A missing or damaged install ID proves nothing until a writer makes a new one'({ db, dir, project }) {
    const file = path.join(dir, 'install-id');
    for (const [name, damage] of [['missing', () => fs.rmSync(file)], ['empty', () => fs.writeFileSync(file, '')],
      ['damaged', () => fs.writeFileSync(file, 'not an id')],
      ...(process.platform === 'win32' || process.getuid() === 0 ? [] : [['unreadable', () => fs.chmodSync(file, 0)]])]) {
      const old = localMatch(db, project).id;
      assert.ok(q.ranHere(db, old), name + ' before');
      damage();
      assert.equal(q.ranHere(db, old), false, name);
      assert.doesNotThrow(() => read(db, old, true), name);
      assert.equal(fs.existsSync(file), name !== 'missing', 'a read makes no file');
      const next = localMatch(db, project).id;
      if (name === 'unreadable') {
        // Left as it is: the save still works and proves nothing.
        assert.equal(q.ranHere(db, next), false);
        fs.chmodSync(file, 0o600);
        continue;
      }
      assert.ok(q.ranHere(db, next), name + ' after');
      assert.equal(q.ranHere(db, old), false, name + ' old proof');
    }
  },
  async 'Two processes at the first start end with one install ID'({ dir: home }) {
    // A folder with no hub and no ID yet.
    const dir = path.join(home, 'first');
    const script = `const path = require('node:path');
      const [root, dir, go] = process.argv.slice(1);
      const matches = require(path.join(root, 'matches'));
      while (Date.now() < Number(go));
      const db = require(path.join(root, 'store')).openHub(dir);
      const record = matches.startMatch({ players: ['claude'], files: [], efforts: {}, models: {} }, 'Released title', false);
      matches.saveMatch(db, record);
      db.close();
      console.log(record.id);`;
    const go = String(Date.now() + 1500);
    const run = () => new Promise((resolve, reject) => require('node:child_process').execFile(process.execPath,
      [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '-e', script,
        path.resolve(__dirname, '../lib/hub'), dir, go],
      { env: { ...process.env, SPAR_HUB_DIR: dir, HOME: dir, USERPROFILE: dir } },
      (error, stdout) => error ? reject(error) : resolve(stdout.trim())));
    assert.ok(!fs.existsSync(path.join(dir, 'install-id')), 'fixture');
    const ids = await Promise.all([run(), run(), run()]);
    const db = openHub(dir);
    try {
      for (const id of ids) assert.ok(q.ranHere(db, id));
    } finally { db.close(); }
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('install-id')), ['install-id']);
  },
  async 'Two players of one provider stay apart in a rebuilt match'({ db, dir, account, project }) {
    const id = randomUUID();
    const header = forged(id, { mode: 'chat', status: 'finished',
      players: [{ side: 'left', id: 'codex@rowan' }, { side: 'right', id: 'codex@maple' }] });
    importFile(db, dir, [
      { type: 'account', id: 'two-' + id, provider: 'codex', label: 'Two' },
      { type: 'conversation', id, title: 'Released title', match: { mode: 'chat', raw_json: JSON.stringify(header) } },
      ...['left', 'right'].flatMap((side, index) => [
        { type: 'segment', id: side + id, native_id: `spar-match:${id}:${side}`, imported_from: 'spar-match',
          provider_account_id: 'two-' + id, conversation_id: id },
        { type: 'message', id: 'r' + side + id, segment_id: side + id, role: 'assistant', content: 'Reply ' + side,
          position: 0, created_at: `2026-01-0${index + 1}T00:00:00.000Z` }
      ])
    ]);
    db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(project, id);
    release(db, id);
    require('../lib/hub/runs').initialize(db);
    db.prepare(`INSERT INTO connector_runs (id, account_id, project_id, plan, created, started)
      VALUES (?, ?, ?, '{}', '2026', '2026')`).run(id, account, project);
    const tools = require('../lib/hub/mcp-tools').createTools(db, { id: account, label: 'Codex' },
      { local: true, connector: { stops: new Set() } });
    const result = await tools.get('spar_get_run_result').run({ run_id: id });
    assert.deepEqual(result.player_replies.map(entry => [entry.player, entry.reply]),
      [['codex', 'Reply left'], ['codex 2', 'Reply right']]);
    const second = await tools.get('spar_get_run_result').run({ run_id: id, player: 'codex 2' });
    assert.deepEqual(second.player_replies.map(entry => entry.reply), ['Reply right']);
    const events = await tools.get('spar_get_run_events').run({ run_id: id });
    assert.match(JSON.stringify(events), /codex 2/);
    assert.doesNotMatch(JSON.stringify([result, events]), /rowan|maple/);
  },
  async 'Redacting the hub keeps the proof'({ db, project }) {
    const { id } = localMatch(db, project);
    const secret = 'ghp_' + 'a1B2c3D4'.repeat(5).slice(0, 36);
    q.keepingProof(db, id, () => {
      db.prepare("UPDATE matches SET raw_json = json_set(raw_json, '$.task', ?) WHERE id = ?").run(secret, id);
      db.prepare("UPDATE messages SET raw_json = replace(raw_json, 'Released prompt 0', ?) WHERE raw_json IS NOT NULL").run(secret);
    });
    assert.ok(q.ranHere(db, id), 'fixture');
    require('../lib/hub/owner').redactHub(db);
    assert.doesNotMatch(db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(id).raw_json, /ghp_/, 'fixture');
    assert.ok(q.ranHere(db, id));
  },
  async 'Deleting a conversation removes its proof'({ db, project }) {
    const { id } = localMatch(db, project);
    require('../lib/hub/owner').deleteConversation(db, id);
    assert.equal(db.prepare('SELECT count(*) n FROM local_writes WHERE id = ?').get(id).n, 0);
  },
  async 'A rebuilt match counts no file row'({ db, project }) {
    const { id, segment } = localMatch(db, project, ['Released reply', 'Held reply']);
    db.prepare("INSERT INTO messages VALUES ('file-row', ?, 'artifact:clove:abc', 1000000, 'assistant', 'File copy', 'file-model', '2099-01-01T00:00:00.000Z', NULL, NULL)")
      .run(segment);
    db.exec(`INSERT INTO history_trust VALUES ('file-row', 'spar-run', 'released');
      DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE content = 'Held reply')`);
    const match = read(db, id, true);
    assert.equal(match.total, 1);
    assert.equal(match.outcome.completed_turns, 1);
    assert.notEqual(match.players[0].reported_model, 'file-model');
    assert.doesNotMatch(match.ended_at, /^2099/);
  }
};

module.exports = async function historyHeader(ok) {
  for (const [name, check] of Object.entries(proofs)) {
    const note = await fixture(check);
    ok(note ? `${name} (${note})` : name);
  }
  const table = {};
  const leaks = [];
  const hidden = [];
  const wrong = [];
  for (const [source, build] of Object.entries(sources)) {
    await fixture(async hub => {
      const id = build(hub);
      for (const [name, text] of Object.entries(await answers(hub, id))) {
        const words = [...new Set(text.match(/Zq\w{0,20}|zq-secret/g))];
        const cell = words.length ? 'LEAK' : text.startsWith('ERROR: ') ? text.slice(0, 160) : text.startsWith('refused: ') ? 'refused' : 'ok';
        (table[name] ??= {})[source] = cell;
        if (words.length) leaks.push(`${source} / ${name}: ${words.join(' ')}`);
        // A remote app is refused a run that did not start on its account. Only a synced archive is shared with it.
        const expected = name === 'recall spar_get_memory' ||
          (name.startsWith('remote shared spar_get_run') && source !== 'synced') ? 'refused' : 'ok';
        if (!words.length && cell !== expected) wrong.push(`${source} / ${name}: ${cell}, expected ${expected}`);
      }
      const owner = JSON.stringify(matches.matchDetails(hub.db,
        hub.db.prepare('SELECT id, raw_json FROM matches WHERE id = ?').get(id), -1, 0, false));
      if (!source.startsWith('local, one') && !source.startsWith('local plus') && !source.startsWith('mixed')) {
        assert.match(owner, /Zq/, source + ': the owner still sees the record');
      }
      // The answers are not empty refusals: a local player still reads the released reply.
      if (!/Released reply/.test((await answers(hub, id))['local player'])) hidden.push(source);
    });
  }
  if (process.env.SPAR_TEST_TABLE) console.log(JSON.stringify(table));
  assert.deepEqual(leaks, []);
  assert.deepEqual(wrong, []);
  assert.deepEqual(hidden, [], 'a local player still reads the released reply');
  ok('No reader but the owner gets an unreleased word from any kind of match record');
};
