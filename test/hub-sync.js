'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID, hkdfSync, createCipheriv } = require('node:crypto');
const { openHub, transaction, addAccount, addProject } = require('../lib/hub/store');
const { deleteConversation, changeMemory } = require('../lib/hub/owner');
const sync = require('../lib/hub/sync');
const { readCloudFile, downloadWait } = require('../lib/hub/sync-download');
const planDetail = require('./plan-detail');

module.exports = function testSync(ok) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-journal-'));
  const shared = fs.mkdirSync(path.join(temp, 'shared'), { recursive: true });
  const a = openHub(path.join(temp, 'a'));
  const b = openHub(path.join(temp, 'b'));
  const c = openHub(path.join(temp, 'c'));
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device),
    remove: ({ device }) => keys.delete(device) };
  const tick = db => sync.syncIfEnabled(db, keystore);
  const date = '2026-12-04T00:00:00.000Z';
  const root = path.join(fs.realpathSync.native(shared), 'spar-sync', 'v2');
  const all = (db, sql) => db.prepare(sql).all().map(row => Object.values(row));
  const edit = (db, text) => db.prepare('UPDATE projects SET instructions = ?').run(text);
  const aFolder = () => path.join(root, sync.status(a).device_id, String(sync.status(a).epoch));
  const text = 'journal-canary-45';
  const secret = 'environment-canary-45';
  const oldSecret = process.env.SPAR_TEST_PASSWORD;
  process.env.SPAR_TEST_PASSWORD = secret;

  function seed(db) {
    const account = addAccount(db, 'codex', 'Owner', date);
    const project = addProject(db, 'Orchard', 'Start', date);
    const conversation = randomUUID();
    const segment = randomUUID();
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(conversation, project, 'Session', date, date);
    db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      segment, conversation, account, 'session-1', null, '/private/machine/archive.jsonl', date, null);
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      randomUUID(), segment, 'message-1', 0, 'user', text, null, date, JSON.stringify({ authorization: secret }), null);
    return { account, project, conversation };
  }

  function dbApplying(db, applying) {
    db.prepare('UPDATE sync_config SET applying = ?').run(Number(applying));
  }

  function checkpoint(db, title) {
    db.prepare(`INSERT INTO checkpoints SELECT ?, NULL, projects.id, ?, '[]', '[]', '[]',
      '[]', '[]', '["/private/machine/file"]', '[]', provider_accounts.id, ? FROM projects, provider_accounts
      WHERE provider_accounts.label = 'Owner'`)
      .run(randomUUID(), title, date);
  }

  function privateMatch(allPrivate) {
    const original = openHub(fs.mkdtempSync(path.join(temp, 'source-')));
    const copy = openHub(fs.mkdtempSync(path.join(temp, 'copy-')));
    const data = require('../lib/hub/sync-data');
    const { startMatch, saveMatch, findMatch, changeOutcome } = require('../lib/hub/matches');
    const here = 'a'.repeat(32);
    const away = 'b'.repeat(32);
    function receive(db, device, changes) {
      data.validate(changes);
      const index = new Map();
      data.indexChanges(db, changes, index);
      transaction(db, () => assert.equal(data.apply(db, device, changes, index, () => {}, undefined, 20), true));
    }
    try {
      const record = startMatch({ code: true, players: ['claude'], files: [], efforts: {}, models: {} }, 'Tree', false);
      record.git = { spar_branch: 'spar/private-tree' };
      record.host.hostname_hash = 'original-host';
      const later = '2026-12-05T00:00:00.000Z';
      Object.assign(record, { started_at: date, ended_at: later, status: 'finished', connector_project: addProject(original, 'Orchard'),
        revision: 8, duration_ms: 4321, exit_code: 0, turn_limit: 5,
        outcome: { completed_turns: 1, ended_reason: 'limit', duration_ms: 1234, stood: true, refused: true, stopped: true, score: { left: 7 } } });
      record.players[0].reported_model = record.players[0].requested_model = 'Willow';
      record.turns.push({ side: 'left', sequence: 1, attempts: [
        { prompt: 'Tree', started_at: date, ended_at: date },
        { prompt: 'Tree', reply: 'Oak', started_at: '2026-12-04T01:00:00.000Z', ended_at: later, provider: { model: 'Willow' } }
      ] });
      saveMatch(original, record);
      original.prepare("INSERT INTO local_only_messages SELECT id FROM messages WHERE position=0 OR role='assistant' OR ?").run(Number(allPrivate));
      const send = (entity, id) => data.outgoing(original, { entity, id, clock: 1 }, here);
      const chat = send('conversations', record.id);
      const match = send('matches', record.id);
      receive(copy, away, [send('projects', record.connector_project), chat, match]);
      const stored = db => JSON.parse(db.prepare('SELECT raw_json FROM matches').get().raw_json);
      const reduced = stored(copy);
      assert.deepEqual(match.row.outcome, { completed_turns: 0, ended_reason: 'limit' });
      assert.equal(match.row.has_spar_branch, true);
      assert.deepEqual(Object.keys(match.row).sort(), ['conversation_id', 'ended_at', 'has_spar_branch', 'id', 'mode',
        'outcome', 'players', 'started_at', 'status', 'task', 'updated_at']);
      const branch = { value: 'kept', source: 'owner', recorded_at: later };
      const validate = fields => data.validate([{ ...match, row: { ...match.row, ...fields } }]);
      validate({ branch_outcome: branch });
      for (const invalid of [null, {}, { ...branch, value: 'lost' }, { ...branch, source: 'app' },
        { ...branch, recorded_at: 'yesterday' }, { ...branch, recorded_at: '2026-02-30T12:00:00Z' }]) {
        assert.throws(() => validate({ branch_outcome: invalid }), /Invalid run record/);
      }
      for (const value of [false, 1, 'true', null]) assert.throws(() => validate({ has_spar_branch: value }), /Invalid run record/);
      assert.equal(reduced.outcome.completed_turns, 0);
      assert.equal(reduced.players[0].reported_model, null);
      if (allPrivate) {
        assert.deepEqual([chat.row.created_at, chat.row.updated_at, reduced.started_at, reduced.updated_at, reduced.ended_at],
          [date, date, date, date, date]);
        assert.doesNotMatch(JSON.stringify([chat, match]), /2026-12-05/);
        return;
      }
      const before = stored(original);
      const dates = ['started_at', 'updated_at', 'ended_at'];
      for (const field of dates) assert.notEqual(reduced[field], before[field]);
      copy.exec("UPDATE matches SET raw_json=json_set(raw_json,'$.task','Juniper','$.revision',10,'$.outcome.score',json('{\"left\":1}'))");
      const row = findMatch(copy, record.id);
      const { id } = row;
      const edit = changeOutcome(copy, row, 'kept');
      assert.equal(stored(copy).branch_outcome.value, 'kept');
      receive(original, here, [data.outgoing(copy, { entity: 'matches', id, clock: 2 }, away)]);
      const after = stored(original);
      assert.deepEqual(after.outcome.score, { left: 7 });
      assert.deepEqual(after, { ...before, branch_outcome: edit.branch_outcome, revision: 11 });
      assert.deepEqual(after.branch_outcome, edit.branch_outcome);
      assert.equal(after.branch_outcome.value, 'kept');
      assert.deepEqual(after.players, before.players);
      for (const field of dates) assert.equal(after[field], before[field]);
      assert.equal(after.outcome.completed_turns, 1);
      assert.equal(after.outcome.duration_ms, 1234);
      assert.deepEqual(after.host, before.host);
      assert.equal(after.host.hostname_hash, 'original-host');
      copy.exec("UPDATE matches SET raw_json=json_remove(json_set(raw_json,'$.task','Orchard','$.revision',2),'$.outcome')");
      receive(original, here, [data.outgoing(copy, { entity: 'matches', id, clock: 3 }, away)]);
      assert.equal(stored(original).task, 'Tree');
      assert.equal(stored(original).revision, 11);
      assert.deepEqual(stored(original).outcome, after.outcome);
    } finally { original.close(); copy.close(); }
  }

  try {
    const q = require('../lib/hub/quarantine');
    const sender = openHub(path.join(temp, 'sender'));
    const folder = fs.mkdtempSync(path.join(temp, 'release-'));
    const archive = path.join(temp, 'import.jsonl');
    try {
      seed(sender);
      sync.init(sender, folder, { keystore });
      tick(sender);
      const { group_id: group, device } = sync.config(sender);
      fs.writeFileSync(archive, [
        { type: 'account', id: 'orchard', provider: 'claude', label: 'Orchard' },
        { type: 'conversation', id: 'poplar', title: 'Poplar' },
        { type: 'segment', id: 'twig', provider_account_id: 'orchard', conversation_id: 'poplar', native_id: 'twig' },
        { type: 'message', id: 'leaf', segment_id: 'twig', role: 'user', content: 'Poplar', position: 0 }
      ].map(row => JSON.stringify(row)).join('\n'));
      for (const name of ['export', 'sync']) {
        const db = openHub(path.join(temp, name));
        try {
          sync.configure(db, folder, { group, key: keys.get(device), keystore });
          tick(db);
          const synced = db.prepare('SELECT id FROM conversations').get().id;
          require('../lib/hub/import').importCanonical(db, archive, null, true);
          assert.deepEqual(q.counts(db).map(row => [row.source, row.held]), [['export', 1], ['sync', 1]]);
          assert.equal(q.release(db, null, name).released, 1);
          assert.deepEqual(q.marker(db, 'poplar'), { source: 'export', trust: name === 'export' ? 'released' : 'quarantined' });
          assert.deepEqual(q.marker(db, synced), { source: 'sync', trust: name === 'sync' ? 'released' : 'quarantined' });
        } finally { db.close(); }
      }
    } finally { sender.close(); }
    ok('Releasing export or sync leaves the other source held');

    // A player name that is no known provider must still reach the other computer as some ID.
    for (const lost of ['nothing', 'proof', 'install-id']) {
      const { startMatch, saveMatch } = require('../lib/hub/matches');
      const home = path.join(temp, 'named-' + lost);
      const one = openHub(home);
      const two = openHub(path.join(temp, 'copy-' + lost));
      try {
        const record = startMatch({ players: ['lantern@rowan'], files: [], efforts: {}, models: {} }, 'Tree', false);
        Object.assign(record, { connector_project: addProject(one, 'Orchard'), status: 'finished', ended_at: record.started_at });
        record.turns = ['Birch', 'Oak'].map((reply, index) => ({ side: 'left', sequence: index + 1, attempts: [
          { prompt: 'Tree', reply, started_at: record.started_at, ended_at: record.started_at }] }));
        saveMatch(one, record);
        require('../lib/hub/sync-data').markLocalMessage(one, one.prepare("SELECT id FROM messages WHERE content = 'Oak'").get().id);
        if (lost === 'proof') one.prepare("DELETE FROM local_writes WHERE entity = 'match' AND id = ?").run(record.id);
        if (lost === 'install-id') fs.rmSync(path.join(home, 'install-id'));
        const nest = fs.mkdtempSync(path.join(temp, 'nest-'));
        sync.init(one, nest, { keystore });
        tick(one);
        const { group_id: group, device } = sync.config(one);
        sync.configure(two, nest, { group, key: keys.get(device), keystore });
        tick(two);
        const received = two.prepare('SELECT raw_json FROM matches').all().map(row => JSON.parse(row.raw_json));
        assert.deepEqual(received.map(match => match.players.map(player => player.id)), [['left']], lost);
        assert.doesNotMatch(JSON.stringify(received), /rowan/, lost);
        assert.deepEqual(two.prepare("SELECT content FROM messages WHERE role = 'assistant'").all().map(row => row.content), ['Birch'], lost);
      } finally { one.close(); two.close(); }
    }
    ok('A match with an unknown player name and a local-only reply syncs without the name');

    privateMatch(true);
    ok('An entirely local-only match timeline syncs with only its creation date');
    privateMatch(false);
    ok('A returned outcome keeps original models, dates and completed turns');
    const alder = path.join(temp, 'alder');
    const local = openHub(alder);
    try {
      const runs = require('../lib/hub/runs');
      const continuity = require('../lib/hub/continuity');
      const account = { id: addAccount(local, 'claude-desktop', 'Wren'), label: 'Wren' };
      const project = addProject(local, 'Alder');
      require('../lib/hub/store').grant(local, account.id, project);
      runs.initialize(local);
      local.prepare('INSERT INTO connector_permissions VALUES (?,?,?)').run(account.id, project, runs.historyScope);
      const tools = require('../lib/hub/mcp-tools').createTools(local, account, { local: true, connector: {} });
      const start = (rotate = false) => sync.init(local, fs.mkdtempSync(path.join(temp, 'birch-')), { keystore, rotate, replace: rotate });
      const chats = [];
      const verify = () => {
        const rows = tools.get('spar_list_conversations').run({}).items;
        for (const chat of chats) {
          assert.equal(rows.find(row => row.id === chat.id)?.title, chat.title);
          assert.equal(tools.get('spar_get_messages').run({ conversation: chat.id }).items[0].content, chat.title);
          assert.equal(continuity.latestCheckpoint(local, account.id, { project, conversation: chat.id }).objective, chat.title);
        }
        assert.deepEqual(rows.map(row => row.id).sort(), chats.map(chat => chat.id).sort());
        assert(local.prepare(`SELECT ${q.externalCheckpoint} held FROM checkpoints k WHERE objective='Larch'`).get().held);
      };
      start();
      for (const title of ['Larch', 'Elm', 'Pine', 'Ash', 'Fir']) {
        const { conversation_id: id } = tools.get('spar_save_conversation').run({ project, chat_id: title, title,
          messages: [{ id: title, role: 'user', content: title }] });
        continuity.createCheckpoint(local, account.id, { project, conversation: id, objective: title });
        tick(local);
        assert.equal(local.prepare("SELECT count(*) n FROM sync_versions WHERE entity IN ('messages','checkpoints')").get().n,
          title === 'Larch' ? 2 : 4 + 2 * chats.length);
        if (title === 'Larch') {
          local.exec("UPDATE sync_versions SET origin='elsewhere' WHERE entity IN ('messages','checkpoints')");
          continue;
        }
        chats.push({ id, title });
        verify();
        if (chats.length % 2) {
          sync.leave(local, keystore);
          verify();
          start();
        } else start(true);
        verify();
      }
      // Simulate a pre-upgrade hub after rotation with one retained key and one forgotten ID.
      local.exec(`DROP TRIGGER remember_sync_device; DROP TRIGGER retain_sync_device; DROP TABLE local_sync_devices;
        DELETE FROM sync_settings WHERE key GLOB 'key:*';
        INSERT INTO sync_settings VALUES ('key:prior', '{"device":"prior","folder":"alder"}');`);
    } finally { local.close(); }
    for (const open of [require('../lib/hub/store').openHubReadOnly, openHub]) {
      const upgraded = open(alder);
      try {
        const ids = upgraded.prepare('SELECT device FROM local_sync_devices').all().map(row => row.device);
        assert.deepEqual(ids.sort(), ['prior', sync.status(upgraded).device_id].sort());
      } finally { upgraded.close(); }
    }
    ok('Repeated leave, restart and rotation preserve local app titles and checkpoints while foreign rows stay held');

    // A partial trigger upgrade must also repair deletion capture without rebuilding it on every open.
    const dir = path.join(temp, 'local-only');
    const old = openHub(dir);
    old.exec('DROP TRIGGER sync_matches_DELETE; CREATE TRIGGER sync_matches_DELETE BEFORE DELETE ON matches BEGIN SELECT 1; END');
    old.close();
    let schema;
    for (let i = 0; i < 2; i++) {
      const reopened = openHub(dir);
      try {
        assert.match(reopened.prepare("SELECT sql FROM sqlite_schema WHERE name = 'sync_matches_DELETE'").get().sql, /local_only/);
        const version = reopened.prepare('PRAGMA schema_version').get().schema_version;
        if (i) assert.equal(version, schema);
        schema = version;
      } finally { reopened.close(); }
    }
    const source = seed(a);
    const localMessage = randomUUID();
    transaction(a, () => {
      a.prepare(`INSERT INTO messages (id,segment_id,native_id,position,role,content,created_at)
        SELECT ?,id,'local-file',1,'user','Local file text',? FROM conversation_segments`).run(localMessage, date);
      require('../lib/hub/sync-data').markLocalMessage(a, localMessage);
    });
    const match = { id: source.conversation, mode: 'code', task: `Run ${secret}`, players: [], outcome: { score: { left: 0, right: 1 } },
      git: { repo: '/local/repo', spar_branch: 'private-branch' }, working_directory: '/local/cwd',
      status: 'finished', started_at: date, ended_at: date, revision: 1, files: ['/local/file'],
      piped_input: 'private input', host: { platform: 'win32', os: 'Windows_NT', hostname_hash: 'private host' } };
    a.prepare('INSERT INTO matches VALUES (?, ?, ?)').run(match.id, match.mode, JSON.stringify(match));
    seed(b);
    assert.deepEqual(tick(a), { enabled: false });
    assert.deepEqual(fs.readdirSync(shared), []);
    assert.deepEqual(all(a, 'SELECT * FROM sync_outbox'), []);
    ok('hub sync is off by default');

    const { recovery_code: code } = sync.init(a, shared, { keystore, recovery: true });
    const group = sync.config(a).group_id;
    const join = db => sync.configure(db, shared, { group, key: keys.get(sync.config(a).device), keystore });
    join(b);
    const memory = randomUUID();
    a.prepare(`INSERT INTO memory_entries (id,scope,kind,status,content,created_at,updated_at)
      VALUES (?, 'global', 'fact', 'pending', ?, ?, ?)`).run(memory, `Visible ${secret} /docs/notes.txt`, date, date);
    a.prepare('INSERT INTO access_grants VALUES (?, ?, ?)').run(source.account, source.project, date);
    const { createTools } = require('../lib/hub/mcp-tools');
    const tool = (remote, name, args) => createTools(a, { id: source.account }, { remote }).get(name).run(args);
    require('../lib/hub/quarantine').release(a, source.conversation);
    const messageTools = [
      ['spar_get_messages', { conversation: source.conversation }],
      ['spar_search_history', { query: '"Local file text"' }],
      ['spar_resume_context', { project: source.project, conversation: source.conversation }]
    ];
    for (const [name, args] of messageTools) {
      assert.match(JSON.stringify(tool(false, name, args)), /Local file text/i);
      assert.doesNotMatch(JSON.stringify(tool(true, name, args)), /Local file text/i);
    }
    const copy = openHub(path.join(temp, 'canonical'));
    try {
      const file = path.join(temp, 'owner-export.jsonl');
      require('../lib/hub/owner').exportCanonical(a, file);
      require('../lib/hub/import').importCanonical(copy, file);
      assert.equal(copy.prepare(`SELECT m.content FROM local_only_messages l JOIN messages m ON m.id = l.message_id`)
        .get().content, 'Local file text');
    } finally { copy.close(); }
    ok('local-only file text stays out of remote messages, search and resume and retains its marker through a backup');

    const partial = require('../lib/hub/sync-data').outgoing(a, { entity: 'matches', id: match.id, clock: 1 }, sync.config(a).device);
    assert.equal(partial.row.host, undefined);
    assert.equal(partial.row.outcome.score, undefined);
    // A file copy is local-only without making the match timeline private.
    transaction(a, () => {
      a.prepare("DELETE FROM messages WHERE id=?").run(localMessage);
      a.exec("UPDATE conversation_segments SET imported_from='spar-match'");
      require('../lib/hub/artifacts').saveArtifacts(a, match, [
        { name: 'Aster.txt', path: '/private/machine/Aster.txt', sha256: 'aster', text: 'Local file text' }
      ]);
    });
    const { initialize } = require('../lib/hub/runs');
    initialize(b);
    const executionRows = db => ['connector_runs', 'connector_run_leases', 'connector_run_settings']
      .map(table => db.prepare(`SELECT * FROM ${table}`).all());
    const beforeImport = executionRows(b);
    tick(a);
    tick(b);
    assert.deepEqual(executionRows(b), beforeImport);
    const imported = () => b.prepare('SELECT raw_json FROM matches').all().map(row => JSON.parse(row.raw_json));
    assert.equal(imported().length, 1, 'first snapshot carries an existing finished match');
    assert.equal(imported()[0].id, match.id);
    assert.equal(imported()[0].task, 'Run [redacted]');
    assert.deepEqual(imported()[0].host, { os: 'Windows_NT', platform: 'win32' });
    assert.equal(imported()[0].files, undefined);
    assert.equal(imported()[0].piped_input, undefined);
    assert.equal(imported()[0].working_directory, undefined);
    assert.equal(imported()[0].git, undefined);
    assert.equal(imported()[0].sync_origin, sync.config(a).device);
    // A match saved before records had a status is sent with the status history lists show.
    a.exec('SAVEPOINT old_match');
    a.prepare("UPDATE matches SET raw_json = json_remove(json_set(raw_json, '$.outcome.ended_reason', 'interrupted'), '$.status') WHERE id = ?").run(match.id);
    assert.equal(require('../lib/hub/sync-data').outgoing(a, { entity: 'matches', id: match.id, clock: 1 }, sync.config(a).device).row.status, 'interrupted');
    a.exec('ROLLBACK TO old_match; RELEASE old_match');
    tick(a);
    assert.deepEqual(all(a, 'SELECT content FROM messages ORDER BY position'), [[text], ['Local file text']]);
    assert.deepEqual(all(b, 'SELECT content FROM messages'), [[text]]);
    assert.deepEqual(all(b, 'SELECT * FROM access_grants'), []);
    assert.deepEqual(all(b, 'SELECT content FROM memory_entries'), [['Visible [redacted] /docs/notes.txt']]);
    ok('independently populated hubs dedupe source messages and exclude grants and sensitive metadata');

    const device = sync.status(a).device_id;
    const first = fs.readFileSync(path.join(aFolder(), '1.bin'));
    const coordinates = { ...sync.config(a), head: null };
    const changes = sync.unseal(keys.get(device), coordinates, 1, first).changes;
    const wire = JSON.stringify(changes);
    const data = require('../lib/hub/sync-data');
    const db = openHub(path.join(temp, 'indexed'));
    try {
      seed(db);
      const oldIdentity = data.hash(db.prepare('SELECT identity FROM sync_identity_messages').get().identity);
      db.exec(`INSERT INTO conversations SELECT 'other', project_id, title, created_at, updated_at FROM conversations;
        UPDATE conversation_segments SET conversation_id = 'other';
        UPDATE provider_accounts SET label = 'Renamed';
        WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i < 100000)
        INSERT INTO messages SELECT 'm'||i, s.id, CASE WHEN i != 3 THEN 'n'||i END, 0,
          'user', 'local', NULL, 'date', NULL, NULL FROM n CROSS JOIN conversation_segments s`);
      data.markLocalMessage(db, 'm4');
      const device = 'a'.repeat(32);
      const change = id => data.outgoing(db, { entity: 'messages', id, clock: 1 }, device);
      const native = change('m2');
      const positional = change('m3');
      const fresh = { ...native, identity: data.hash(JSON.stringify(['message', 'codex', 'Renamed', 'session-1', 'new', null])),
        row: { ...native.row, native_id: 'new' } };
      const privateRow = { ...native, identity: data.hash(db.prepare("SELECT identity FROM sync_identity_messages WHERE id='m4'").get().identity),
        row: { ...native.row, native_id: 'n4' } };
      const prepare = db.prepare.bind(db);
      const scans = [];
      let reads = 0;
      db.prepare = sql => {
        const statement = prepare(sql);
        if (/FROM (sync_identity_)?messages\b/i.test(sql)) {
          const plan = prepare('EXPLAIN QUERY PLAN ' + sql).all().map(planDetail);
          const get = statement.get.bind(statement);
          const iterate = statement.iterate.bind(statement);
          statement.get = (...args) => {
            const row = get(...args);
            if (row) reads++;
            return row;
          };
          statement.iterate = function* (...args) {
            for (const row of iterate(...args)) {
              reads++;
              yield row;
            }
          };
          if (plan.some(line => /^SCAN (messages|r)\b/.test(line))) scans.push({ sql, plan });
        }
        return statement;
      };
      const apply = changes => {
        const natural = new Map();
        data.indexChanges(db, changes, natural);
        assert.equal(data.apply(db, device, changes, natural, () => {}, null, 100), true);
      };
      const version = change => prepare("SELECT id FROM sync_versions WHERE entity='messages' AND identity=?").get(change.identity)?.id;
      const segment = data.outgoing(db, { entity: 'conversation_segments', clock: 1,
        id: prepare('SELECT id FROM conversation_segments').get().id }, device);
      const parent = { ...segment, identity: data.hash(JSON.stringify(['segment', 'codex', 'Renamed', 'second'])),
        row: { ...segment.row, native_id: 'second' } };
      const child = { ...native, identity: data.hash(JSON.stringify(['message', 'codex', 'Renamed', 'second', 'n2', null])),
        row: { ...native.row, segment_id: parent.identity } };
      apply([parent, child, native, positional, privateRow, fresh]);
      assert.equal(data.hash(prepare('SELECT identity FROM sync_identity_messages WHERE id=?').get(version(child)).identity), child.identity);
      // An old account identity must not adopt a row just because its coordinates still match.
      const stale = { ...native, identity: oldIdentity, row: { ...native.row, native_id: 'message-1' } };
      assert.throws(() => apply([stale]), /UNIQUE constraint failed/);
      assert.equal(version(stale), undefined);
      assert.equal(version(native), 'm2');
      assert.equal(version(positional), 'm3');
      assert.equal(version(privateRow), undefined);
      assert.ok(version(fresh));
      assert.deepEqual(scans, []);
      assert.ok(reads > 0 && reads < 10, `${reads} message rows read`);
      db.exec('DELETE FROM sync_versions');
      const tombstones = [native, positional, privateRow, { identity: 'f'.repeat(64), entity: 'messages' }]
        .map(change => ({ ...change, device, origin: device, clock: 2, row: null }));
      apply(tombstones);
      assert.equal(version(native), 'm2');
      assert.equal(version(positional), 'm3');
      assert.equal(version(privateRow), undefined);
      assert.deepEqual(prepare("SELECT id FROM messages WHERE id IN ('m2','m3','m4')").all().map(r => r.id), ['m4']);
      assert.equal(scans.length, 2);
      assert.match(scans[0].plan.join(), /USING COVERING INDEX sqlite_autoindex_messages_2/);
      assert.match(scans[1].plan.join(), /USING (COVERING )?INDEX message_position/);
      // SQLite can omit "COVERING" for a partial index. Check the actual cursor reads too.
      const root = prepare("SELECT rootpage FROM sqlite_schema WHERE name='messages'").get().rootpage;
      for (const { sql } of scans) {
        const ops = prepare('EXPLAIN ' + sql).all();
        const table = ops.find(op => op.opcode === 'OpenRead' && op.p2 === root);
        assert.ok(!table || !ops.some(op => op.opcode === 'Column' && op.p1 === table.p1));
      }
      scans.length = 0;
      apply(tombstones.slice(0, 2));
      assert.deepEqual(scans, []);
      const early = change('m10');
      reads = 0;
      apply([{ ...early, row: null }]);
      assert.equal(version(early), 'm10');
      assert.ok(reads < 10, 'stop at the first matching index entry');
      assert.equal(scans.length, 1);
      ok('100,000 messages use point lookups and only unresolved deletions walk the two indexes');
    } finally { db.close(); }
    const runChange = changes.find(change => change.entity === 'matches');
    transaction(b, () => {
      const index = new Map();
      data.indexChanges(b, [runChange], index);
      dbApplying(b, true);
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.equal(data.apply(b, sync.config(b).device, [runChange], index, () => {}, undefined, 10), true);
      }
      dbApplying(b, false);
    });
    assert.equal(imported().length, 1);
    const runInfo = b.prepare(`SELECT m.id, c.project_id FROM matches m JOIN conversations c ON m.id = c.id`).get();
    const localReader = addAccount(b, 'claude-desktop', 'Fixture Desktop', date);
    const remoteReader = addAccount(b, 'remote', 'Fixture Phone', date);
    const runTools = (id, remote) => createTools(b, { id }, { connector: {}, local: !remote, remote });
    for (const [reader, remote] of [[localReader, false], [remoteReader, true]]) {
      const tools = runTools(reader, remote);
      assert.throws(() => tools.get('spar_get_run_result').run({ run_id: match.id }), /Run access denied/);
      assert.deepEqual(tools.get('spar_list_runs').run({}).items, []);
    }
    for (const reader of [localReader, remoteReader]) {
      b.prepare('INSERT INTO access_grants VALUES (?, ?, ?)').run(reader, runInfo.project_id, date);
    }
    const cli = (...args) => {
      const result = require('node:child_process').spawnSync(process.execPath,
        [path.join(__dirname, '../bin/spar.js'), 'history', ...args], {
          env: { ...process.env, HOME: temp, USERPROFILE: temp, SPAR_HUB_DIR: path.join(temp, 'b') },
          encoding: 'utf8', timeout: 10_000
        });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.equal(cli('matches')[0].ran_on, 'other device');
    const archived = cli('match', match.id);
    assert.equal(archived.ran_on, 'other device');
    assert.deepEqual(archived.outcome.score, match.outcome.score);
    assert.equal(archived.trust, 'quarantined');
    assert.equal(b.prepare('SELECT count(*) n FROM history_release_log').get().n, 0);
    for (const [reader, remote] of [[localReader, false], [remoteReader, true]]) {
      const result = runTools(reader, remote).get('spar_get_run_result');
      let missing;
      assert.throws(() => result.run({ run_id: 'absent' }), error => {
        missing = error.message;
        return /held conversation/.test(missing);
      });
      assert.throws(() => result.run({ run_id: match.id }), error => error.message === missing);
    }
    require('../lib/hub/quarantine').release(b, runInfo.id);
    for (const [reader, remote] of [[localReader, false], [remoteReader, true]]) {
      const tools = runTools(reader, remote);
      assert.equal(tools.get('spar_list_runs').run({}).items[0].run_id, match.id);
      const result = tools.get('spar_get_run_result').run({ run_id: match.id });
      assert.equal(result.ran_on, 'other device');
      assert.deepEqual(result.score, archived.outcome.score);
    }
    assert.equal(require('../lib/hub/matches').listMatches(a)[0].ran_on, undefined);
    ok('a finished snapshot and replay keep one match, show origin in terminal and grant-scoped connectors, and leave execution tables untouched');
    for (const canary of [secret, '/private/machine/', '/local/', 'private-branch', 'authorization', 'Local file text', code]) assert.ok(!wire.includes(canary), canary);
    for (const canary of [secret, '/private/machine/', text, code]) assert.ok(!first.includes(canary), canary);
    assert.throws(() => sync.unseal(keys.get(device), coordinates, 2, first));
    assert.throws(() => sync.unseal(keys.get(device), { ...coordinates, device: 'f'.repeat(32) }, 1, first));
    assert.throws(() => sync.unseal(randomBytes(32), coordinates, 1, first));
    ok('journal files are opaque and authenticate the key, device and sequence');

    edit(a, 'Mac edit');
    edit(b, 'PC edit');
    checkpoint(a, 'Mac checkpoint');
    checkpoint(b, 'PC checkpoint');
    changeMemory(a, memory, 'delete');
    b.prepare("UPDATE memory_entries SET content = 'Concurrent edit'").run();
    deleteConversation(a, source.conversation);
    b.prepare(`INSERT INTO messages (id,segment_id,native_id,position,role,content,created_at)
      SELECT ?, id, 'message-2', 1, 'user', 'Concurrent addition', ? FROM conversation_segments`).run(randomUUID(), date);
    tick(a);
    tick(b);
    tick(a);
    assert.deepEqual(all(a, 'SELECT instructions FROM projects'), all(b, 'SELECT instructions FROM projects'));
    assert.equal(imported().length, 0);
    for (const db of [a, b]) {
      assert.deepEqual(all(db, 'SELECT objective FROM checkpoints ORDER BY objective'),
        [['Mac checkpoint'], ['PC checkpoint']]);
      for (const table of ['conversations', 'messages', 'memory_entries']) assert.deepEqual(all(db, 'SELECT id FROM ' + table), []);
    }
    assert.deepEqual(all(a, "SELECT files FROM checkpoints WHERE objective = 'PC checkpoint'"), [['[]']]);
    assert.deepEqual(all(b, "SELECT files FROM checkpoints WHERE objective = 'Mac checkpoint'"), [['[]']]);
    ok('concurrent edits converge, checkpoint siblings survive and deletes win over edits and additions');

    const rollback = () => transaction(a, () => { edit(a, 'rolled back'); throw new Error('rollback'); });
    assert.throws(rollback);
    assert.deepEqual(all(a, 'SELECT * FROM sync_outbox'), []);
    sync.setEnabled(a, false);
    const published = sync.status(a).last_publish;
    edit(a, 'While paused');
    assert.equal(tick(a).last_publish, published);
    sync.setEnabled(a, true);
    tick(a);
    tick(b);
    assert.deepEqual(all(b, 'SELECT instructions FROM projects'), [['While paused']]);
    ok('the outbox rolls back with its source transaction and pauses journal I/O while off');

    join(c);
    const secondPath = path.join(aFolder(), '2.bin');
    const second = fs.readFileSync(secondPath);
    fs.unlinkSync(secondPath);
    const peer = status => status.peers.find(row => row.device === device);
    assert.equal(peer(tick(c)).gap, 2);
    fs.writeFileSync(secondPath, second.subarray(0, 25));
    for (let count = 1; count <= 3; count++) assert.equal(peer(tick(c)).failures, count);
    assert.equal(peer(sync.status(c)).flagged, true);
    assert.equal(fs.statSync(secondPath).size, 25);
    fs.writeFileSync(secondPath, second);
    const applied = peer(tick(c));
    assert.equal(applied.gap, null);
    assert.equal(applied.failures, 0);
    assert.equal(applied.seq, 3);
    assert.deepEqual(peer(tick(c)), applied);
    assert.deepEqual(all(c, 'SELECT instructions FROM projects'), [['While paused']]);
    assert.deepEqual(all(c, 'SELECT content FROM messages'), []);
    ok('missing and partial batches wait in order, flag repeated failures and replay idempotently');

    const cDevice = sync.status(c).device_id;
    const cKey = keys.get(cDevice);
    edit(a, 'After restart');
    const link = fs.linkSync;
    let attempted;
    try {
      fs.linkSync = (from, to) => {
        if (to === path.join(aFolder(), '4.bin')) {
          attempted = fs.readFileSync(from);
          throw Object.assign(new Error('fixture publish interrupted'), { code: 'EIO' });
        }
        return link(from, to);
      };
      assert.throws(() => tick(a), /fixture publish interrupted/);
    } finally { fs.linkSync = link; }
    assert.ok(attempted);
    assert.ok(!fs.existsSync(path.join(aFolder(), '4.bin')));
    let busy = 0;
    try {
      fs.linkSync = (from, to) => {
        if (to === path.join(aFolder(), '4.bin') && busy++ < 2) {
          throw Object.assign(new Error('fixture Dropbox busy'), { code: busy === 1 ? 'EBUSY' : 'EPERM' });
        }
        return link(from, to);
      };
      tick(a);
    } finally { fs.linkSync = link; }
    assert.equal(busy, 3);
    assert.deepEqual(fs.readFileSync(path.join(aFolder(), '4.bin')), attempted);
    const open = fs.openSync;
    const fourthPath = path.join(aFolder(), '4.bin');
    const child = require('node:child_process');
    const spawn = child.spawnSync;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const advice = "This Mac's background sync cannot download online-only files. In Dropbox (or iCloud, OneDrive), make the spar sync folder available offline.";
    let run;
    try {
      const preload = path.join(temp, 'dataless.cjs');
      // Match applied, pending and local journals. Only the pending peer journal
      // should reach the detector, and neither command should open it.
      fs.writeFileSync(preload, `
        const keys = require(${JSON.stringify(require.resolve('../lib/hub/sync-keystore'))});
        keys.keystore = () => ({ get: () => Buffer.from(${JSON.stringify(cKey.toString('hex'))}, 'hex') });
        if (!process.argv.includes('--now')) {
          const sync = require(${JSON.stringify(require.resolve('../lib/hub/sync'))});
          const onlineOnlyJournals = sync.onlineOnlyJournals;
          sync.onlineOnlyJournals = db => onlineOnlyJournals(db, 'darwin');
        }
        const child = require('node:child_process');
        const spawn = child.spawnSync;
        const fs = require('node:fs');
        const open = fs.openSync;
        fs.openSync = (file, ...args) => {
          if (file === ${JSON.stringify(fourthPath)} && !process.argv.includes('--now')) {
            throw new Error('Status opened a journal.');
          }
          return open(file, ...args);
        };
        child.spawnSync = (command, args, options) => {
          if (command === '/usr/bin/stat' && args[1] === '%Xf') {
            require('node:assert/strict').equal(args[2], ${JSON.stringify(fourthPath)});
            return { status: 0, stdout: '40000000' };
          }
          if (command.endsWith('/fileproviderctl')) throw new Error('Unexpected provider command.');
          if (command === process.execPath && args.includes('--now')) args = ['--require', __filename, ...args];
          return spawn(command, args, options);
        };
      `);
      run = args => spawn(process.execPath, ['--require', preload,
        path.join(__dirname, '../bin/spar.js'), ...args], {
        env: { ...process.env, HOME: temp, USERPROFILE: temp, SPAR_HUB_DIR: sync.dbFolder(c), NO_COLOR: '1',
          PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH },
        encoding: 'utf8', timeout: 10_000
      });
      Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
      child.spawnSync = (command, args) => {
        assert.equal(command, '/usr/bin/stat');
        assert.deepEqual(args, ['-f', '%Xf', fourthPath]);
        return { status: 0, stdout: '40000000' };
      };
      for (const errno of ['EDEADLK', 'EPERM', 'EDEADLK', 'EPERM']) {
        fs.openSync = (file, ...args) => {
          if (file === fourthPath) throw Object.assign(new Error('fixture online-only journal'), { code: errno });
          return open(file, ...args);
        };
        const waiting = peer(tick(c));
        assert.equal(waiting.waiting, 'journal downloading');
        assert.equal(waiting.failures, 0);
        assert.equal(waiting.flagged, false);
        assert.equal(waiting.last_error.code, 'dataless');
        assert.equal(waiting.last_error.errno, errno);
        assert.equal(waiting.last_error.message, '4.bin: Could not read or verify journal batch.');
        assert.equal(waiting.hint, advice);
        assert.equal(waiting.seq, 3);
      }
      const statusRun = run(['hub', 'sync', 'status']);
      assert.equal(statusRun.status, 0, statusRun.stderr);
      const status = JSON.parse(statusRun.stdout);
      assert.equal(peer(status).waiting, 'journal downloading');
      assert.equal(peer(status).last_error.errno, 'EPERM');
      assert.equal(status.online_only_journals, 1);
      assert.ok(status.download_warning.includes(advice));

      const doctor = run(['doctor']);
      // Doctor exits non-zero when players are missing (as on CI machines); only the warning matters here.
      assert.match(doctor.stderr, /1 online-only journal file/);
      assert.ok(doctor.stderr.includes(advice), doctor.stderr);
      ok('Mac journal read denials wait, and terminal status and doctor warn about pending online-only files');
    } finally {
      fs.openSync = open;
      child.spawnSync = spawn;
      Object.defineProperty(process, 'platform', platform);
    }
    const lstat = fs.lstatSync;
    let inspected = 0;
    try {
      fs.lstatSync = (file, ...args) => {
        const found = lstat(file, ...args);
        if (file === fourthPath && ++inspected === 2) found.ino += 1n;
        return found;
      };
      const changing = peer(tick(c));
      assert.equal(changing.waiting, 'journal downloading');
      assert.equal(changing.last_error.code, 'EAGAIN');
      assert.equal(changing.failures, 0);
    } finally { fs.lstatSync = lstat; }
    keys.set(cDevice, randomBytes(32));
    assert.equal(peer(tick(c)).failures, 1);
    assert.deepEqual(all(c, 'SELECT instructions FROM projects'), [['While paused']]);
    keys.set(cDevice, cKey);
    const nowRun = run(['hub', 'sync', 'now']);
    assert.equal(nowRun.status, 0, nowRun.stderr);
    const resumed = peer(JSON.parse(nowRun.stdout));
    assert.equal(resumed.seq, 4);
    const caughtUp = run(['hub', 'sync', 'status']);
    assert.equal(caughtUp.status, 0, caughtUp.stderr);
    assert.equal(JSON.parse(caughtUp.stdout).download_warning, undefined);
    assert.equal(resumed.last_error, null);
    assert.equal(resumed.waiting, null);
    assert.deepEqual(all(c, 'SELECT instructions FROM projects'), [['After restart']]);
    ok('publication retries reuse staged bytes and a wrong key cannot advance the receiver');

    const clone = openHub(path.join(temp, 'clone'));
    try {
      const previous = sync.config(a);
      clone.prepare('INSERT INTO sync_config (singleton, enabled, device, folder, group_id, epoch, seq) VALUES (1, 1, ?, ?, ?, ?, ?)')
        .run(device, previous.folder, group, previous.epoch, previous.seq - 1);
      assert.throws(() => tick(clone), /Cloned device/);
      const restored = sync.restore(clone, shared, code, { keystore });
      assert.notEqual(restored.device_id, device);
      tick(clone);
      assert.ok(fs.existsSync(path.join(root, restored.device_id, '1', '1.bin')));
      ok('restored device rejects reused sequences and recovery generates a fresh identity');
    } finally { clone.close(); }

    fs.writeFileSync(path.join(aFolder(), '5 (conflicted copy).bin'), 'garbage');
    edit(a, 'First local revision');
    a.exec("UPDATE projects SET instructions = 'Older wall clock wins', updated_at = '1900-01-01T00:00:00Z'");
    b.exec("UPDATE projects SET instructions = 'Future wall clock loses', updated_at = '2099-01-01T00:00:00Z'");
    tick(a);
    tick(b);
    tick(a);
    assert.deepEqual(all(a, 'SELECT instructions FROM projects'), all(b, 'SELECT instructions FROM projects'));
    assert.deepEqual(all(a, 'SELECT instructions FROM projects'), [['Older wall clock wins']]);
    assert.equal(peer(tick(c)).failures, 0);
    ok('clock skew does not drive conflicts and Dropbox conflicted copies are ignored');

    const latest = sync.config(a);
    const tuple = { schema: 4, group, epoch: latest.epoch, device, seq: latest.seq + 1,
      previous: latest.head, snapshot: false };
    const aad = Buffer.from(JSON.stringify(tuple));
    const nonce = randomBytes(12);
    const futureKey = hkdfSync('sha256', keys.get(device), nonce, Buffer.concat([Buffer.from('spar-sync-v2'), aad]), 32);
    const cipher = createCipheriv('aes-256-gcm', futureKey, nonce);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update('[]'), cipher.final()]);
    const future = path.join(aFolder(), tuple.seq + '.bin');
    fs.writeFileSync(future, Buffer.concat([aad, Buffer.from('\n'), nonce, cipher.getAuthTag(), encrypted]));
    assert.throws(() => sync.unseal(keys.get(device), { ...latest, head: 'z'.repeat(64) }, latest.seq,
      fs.readFileSync(path.join(aFolder(), latest.seq + '.bin'))), /chain/);
    const waiting = peer(tick(c));
    assert.equal(waiting.waiting, 'newer schema');
    assert.equal(waiting.seq, latest.seq);
    assert.equal(waiting.failures, 0);
    fs.unlinkSync(future);
    ok('an authenticated batch from a newer schema waits without counting as a failure');

    const unavailable = fs.openSync;
    try {
      fs.openSync = (file, ...args) => {
        if (file === secondPath) throw Object.assign(new Error('offline placeholder'), { code: 'ENODATA' });
        return unavailable(file, ...args);
      };
      const fresh = openHub(path.join(temp, 'placeholder'));
      try {
        join(fresh);
        const offline = peer(tick(fresh));
        assert.equal(offline.waiting, 'file unavailable');
        assert.equal(offline.failures, 0);
      } finally { fresh.close(); }
    } finally { fs.openSync = unavailable; }
    ok('an unreadable online-only placeholder waits without counting as a failure');

    const systemRoot = process.env.SystemRoot;
    const cloudFile = path.join(shared, "online-only with 'quotes'.bin");
    let probes = 0;
    let reads = 0;
    const read = () => ++reads;
    try {
      child.spawnSync = (command, args, options) => {
        assert.equal(options.shell, false);
        assert.equal(command, '/usr/bin/stat');
        ++probes;
        assert.deepEqual(args, ['-f', '%Xf', cloudFile]);
        return { status: 0, stdout: '40000020' };
      };
      assert.equal(readCloudFile(cloudFile, read, 'darwin'), 1);
      assert.equal(probes, 0, 'A readable journal does not spawn stat.');
      const denied = Object.assign(new Error('fixture dataless read'), {
        code: 'UNKNOWN', errno: -os.constants.errno.EDEADLK
      });
      assert.throws(() => readCloudFile(cloudFile, () => { throw denied; }, 'darwin'),
        { code: 'dataless', errno: 'EDEADLK', downloadPending: true });
      assert.equal(readCloudFile(cloudFile, read, 'darwin'), 2);
      assert.equal(probes, 1);

      for (const error of [denied, Object.assign(new Error('fixture deadlock'), { code: 'EDEADLK' })]) {
        assert.throws(() => readCloudFile(cloudFile, () => { throw error; }, 'linux'),
          actual => actual === error);
      }

      process.env.SystemRoot = 'C:\\Windows';
      let flags = 0;
      child.spawnSync = (command, args, options) => {
        assert.equal(command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
        assert.equal(options.shell, false);
        assert.equal(Buffer.from(options.input, 'base64').toString('utf8'), cloudFile);
        assert.ok(args.every(arg => !arg.includes(cloudFile)));
        return { status: 0, stdout: String(flags) };
      };
      const io = Object.assign(new Error('fixture access failure'), { code: 'EPERM' });
      for (flags of [0x400000, 0x1000, 0]) {
        assert.throws(() => readCloudFile(cloudFile, () => { throw io; }, 'win32'),
          error => flags ? error.downloadPending === true && error.code === io.code : error === io);
      }
      for (const error of [denied, Object.assign(new Error('fixture deadlock'), { code: 'EDEADLK' })]) {
        assert.throws(() => readCloudFile(cloudFile, () => { throw error; }, 'win32'),
          actual => actual === error);
      }
      assert.equal(readCloudFile(cloudFile, read, 'win32'), 3);
    } finally {
      child.spawnSync = spawn;
      if (systemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = systemRoot;
    }
    ok('Mac stat gets a literal path and Windows recall attributes distinguish download errors');

    const keyWait = sync.syncIfEnabled(c, { get() { throw downloadWait('dataless', 'EPERM'); } });
    assert.equal(keyWait.waiting, 'journal downloading');
    assert.equal(sync.status(c).last_error.code, 'dataless');
    assert.equal(sync.status(c).last_error.errno, 'EPERM');
    assert.equal(keyWait.hint, advice);
    assert.equal(sync.status(c).last_error.message, 'Could not read sync key file.');
    assert.equal(tick(c).last_error, undefined);
    ok('a pending protected key download appears in status and clears when readable');

    const lagging = openHub(path.join(temp, 'lagging'));
    try {
      join(lagging);
      fs.unlinkSync(secondPath);
      assert.equal(peer(tick(lagging)).gap, 2);
      sync.compact(a);
      tick(a);
      const recovered = peer(tick(lagging));
      assert.equal(recovered.epoch, 2);
      assert.equal(recovered.gap, null);
      ok('new epoch snapshot recovers a lagging device without the missing batch');
    } finally { lagging.close(); }

    const markedRoot = fs.mkdirSync(path.join(temp, 'marked'), { recursive: true });
    fs.writeFileSync(path.join(markedRoot, '.spar-no-sync'), '');
    const insideMarked = fs.mkdirSync(path.join(markedRoot, 'dropbox'), { recursive: true });
    assert.throws(() => sync.init(a, markedRoot, { keystore, rotate: true, replace: true }), /\.spar-no-sync/);
    assert.throws(() => sync.init(a, insideMarked, { keystore, rotate: true, replace: true }), /\.spar-no-sync/);
    const containsMarked = fs.mkdirSync(path.join(temp, 'outer', 'nested', 'secret'), { recursive: true });
    fs.writeFileSync(path.join(containsMarked, '.spar-no-sync'), '');
    assert.throws(() => sync.init(a, path.join(temp, 'outer'), { keystore, rotate: true, replace: true }), /\.spar-no-sync/);
    const plainNamed = fs.mkdirSync(path.join(temp, 'private-work', 'dropbox'), { recursive: true });
    assert.equal(sync.sharedFolder(a, plainNamed), fs.realpathSync.native(plainNamed));
    const markerDirectory = path.join(plainNamed, '.spar-no-sync');
    fs.mkdirSync(markerDirectory);
    assert.equal(sync.sharedFolder(a, plainNamed), fs.realpathSync.native(plainNamed));
    assert.equal(sync.sharedFolder(a, markerDirectory), fs.realpathSync.native(markerDirectory));
    assert.throws(() => sync.init(a, temp, { keystore, rotate: true, replace: true }), /local hub/);
    const replacement = fs.mkdirSync(path.join(temp, 'replacement'), { recursive: true });
    const rotated = sync.init(a, replacement, { keystore, rotate: true, replace: true });
    assert.notEqual(rotated.device_id, device);
    assert.equal(rotated.epoch, 3);
    assert.notEqual(sync.config(a).group_id, group);
    assert.notDeepEqual(keys.get(rotated.device_id), keys.get(device));
    const oldKey = keys.get(device);
    tick(a);
    assert.equal(keys.has(device), false);
    const snapshot = fs.readFileSync(path.join(sync.journal(replacement, false), rotated.device_id, String(rotated.epoch), '1.bin'));
    assert.throws(() => sync.unseal(oldKey, { ...sync.config(a), head: null }, 1, snapshot));
    assert.ok(fs.existsSync(path.join(root, device, '2', '1.bin')));
    ok('rotation rejects unsafe folders and publishes in a new folder with a new identity and key');


  } finally {
    if (oldSecret === undefined) delete process.env.SPAR_TEST_PASSWORD;
    else process.env.SPAR_TEST_PASSWORD = oldSecret;
    for (const db of [a, b, c]) db.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
