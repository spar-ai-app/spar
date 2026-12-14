'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID, hkdfSync, createCipheriv } = require('node:crypto');
const { openHub, transaction, addAccount, addProject } = require('../lib/hub/store');
const { deleteConversation, changeMemory } = require('../lib/hub/owner');
const sync = require('../lib/hub/sync');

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

  try {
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
    keys.set(cDevice, randomBytes(32));
    assert.equal(peer(tick(c)).failures, 1);
    assert.deepEqual(all(c, 'SELECT instructions FROM projects'), [['While paused']]);
    keys.set(cDevice, cKey);
    assert.equal(peer(tick(c)).seq, 4);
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
