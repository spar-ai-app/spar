'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { openHub, accountByLabel, addAccount, addProject, grant, projectByName, chatsId } = require('../lib/hub/store');
const { importCanonical } = require('../lib/hub/import');
const { searchMessages, searchMemory } = require('../lib/hub/search');
const { createCheckpoint, latestCheckpoint, resumeContext, appendSegment } = require('../lib/hub/continuity');

module.exports = function testHub(ok) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-hub-'));
  const sqliteArgs = process.execArgv.filter(arg => arg === '--experimental-sqlite');
  const config = path.join(dir, 'claude-fixture');
  const env = { ...process.env, SPAR_HUB_DIR: dir, CLAUDE_CONFIG_DIR: config, CODEX_HOME: path.join(dir, 'codex'), NO_COLOR: '1' };
  const db = openHub(dir);
  try {
    const spawnCli = (args, input, label, extraEnv) => spawnSync(process.execPath, [
      ...sqliteArgs, '--require', path.join(dir, 'offline.cjs'), path.join(__dirname, '../bin/spar.js'), ...args
    ], { env: { ...env, SPAR_ACCOUNT: label, SPAR_MACHINE: undefined, ...extraEnv }, input, encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
    const command = (...args) => spawnCli(args);
    // One request at a time: replies keep their order, and no search is refused as busy.
    const spawnOne = (args, input, label, extraEnv) => spawnSync(process.execPath, [
      path.join(__dirname, 'fakes', 'one-at-a-time.js'), process.execPath, ...sqliteArgs, '--require', path.join(dir, 'offline.cjs'),
      path.join(__dirname, '../bin/spar.js'), ...args
    ], { env: { ...env, SPAR_ACCOUNT: label, SPAR_MACHINE: undefined, ...extraEnv }, input, encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    fs.writeFileSync(path.join(dir, 'offline.cjs'), `
      const fs = require('node:fs');
      for (const method of ['openSync', 'readFileSync']) {
        const original = fs[method];
        fs[method] = function (file, ...args) {
          if (typeof file === 'string' && /(?:credential|outside|skip-me)\\.jsonl$/.test(file)) {
            process.exit(97);
          }
          if (typeof file === 'string' && /(?:^|\\/)codex\\/(?:auth[.]json|config[.]toml|state[.]sqlite|rollout-)/.test(file.split(require('node:path').sep).join('/'))) {
            process.exit(98);
          }
          return original.call(this, file, ...args);
        };
      }
      if (process.env.TEST_LONG_MACHINE_TOOL === '1') {
        const toolModule = require(${JSON.stringify(require.resolve('../lib/hub/mcp-tools'))});
        const createTools = toolModule.createTools;
        toolModule.createTools = (...args) => createTools(...args).set('spar_' + 'a'.repeat(35), {});
      }
      global.fetch = () => { throw new Error('Network used'); };
      const net = require('node:net');
      net.Socket.prototype.connect = net.Server.prototype.listen = global.fetch;
      require('node:dgram').createSocket = global.fetch;
      require('node:dns').lookup = global.fetch;
      for (const name of ['http', 'https']) {
        const mod = require('node:' + name);
        mod.request = mod.get = global.fetch;
      }
      require('node:http2').connect = global.fetch;
      const cp = require('node:child_process');
      const spawnSync = cp.spawnSync;
      const fork = cp.fork;
      cp.spawn = cp.spawnSync = cp.exec = cp.execSync = cp.execFile = cp.execFileSync = global.fetch;
      // A search runs in spar's own child process, which gets these same blocks.
      cp.fork = (file, args, options) => /search-process[.]js$/.test(file)
        ? fork(file, args, { ...options, execArgv: [...options.execArgv, '--require', __filename] }) : global.fetch();
      // Windows verifies hub storage ACLs with these two built-in tools; everything else stays blocked.
      if (process.platform === 'win32') cp.spawnSync = (file, ...rest) =>
        /\\\\System32\\\\(?:whoami|icacls)[.]exe$/i.test(file) ? spawnSync(file, ...rest) : global.fetch();
    `);
    const cli = (...args) => {
      const result = command(...args);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      return JSON.parse(result.stdout);
    };
    {
      const home = path.join(dir, 'remove');
      const hub = openHub(home);
      const account = (...args) => spawnCli(['account', ...args], undefined, undefined, { SPAR_HUB_DIR: home });
      const refused = (label, reason) => {
        const result = account('remove', label);
        assert.equal(result.status, 2);
        assert.ok((result.stdout + result.stderr).includes(reason), result.stdout + result.stderr);
      };
      try {
        require('../lib/hub/runs').initialize(hub);
        require('../lib/hub/runs').createChats(hub);
        const id = addAccount(hub, 'local', 'Empty');
        assert.equal(spawnCli(['history', 'cross-account-resume', 'Empty', 'on'], undefined, undefined, { SPAR_HUB_DIR: home }).status, 0);
        const resumeKey = hub.prepare('SELECT 1 FROM connector_run_settings WHERE key = ?');
        assert.ok(resumeKey.get('cross-account-resume:' + id));
        const grants = hub.prepare('SELECT project_id FROM access_grants WHERE provider_account_id = ?');
        assert.equal(grants.get(id).project_id, chatsId);
        const result = account('remove', 'Empty');
        assert.equal(result.status, 0, result.stderr + result.stdout);
        assert.equal(result.stderr, '');
        assert.deepEqual(JSON.parse(result.stdout), { removed: true, id, label: 'Empty', grants_removed: 1, synced: false });
        assert.equal(grants.get(id), undefined);
        assert.equal(resumeKey.get('cross-account-resume:' + id), undefined, 'the cross-account resume switch goes with the account');
        assert.deepEqual(JSON.parse(account('list').stdout), { accounts: [] });
        refused('Empty', 'No account called "Empty"');
        addAccount(hub, 'remote', 'Phone');
        refused('Phone', 'This account belongs to a remote chat app. Use spar remote revoke <client> instead.');

        const owner = addAccount(hub, 'local', 'Owner');
        hub.exec("INSERT INTO conversations VALUES ('c', NULL, 'Chat', 'now', 'now')");
        hub.prepare(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at)
          VALUES ('s', 'c', ?, 'native', 'now')`).run(owner);
        refused('Owner', 'Account "Owner" still has data (conversation_segments: 1). Nothing was removed.');
        assert.equal(accountByLabel(hub, 'Owner').id, owner);
        assert.equal(grants.get(owner).project_id, chatsId);

        const other = addAccount(hub, 'local', 'Other');
        hub.exec(`CREATE TABLE "future data" (creator TEXT REFERENCES provider_accounts(id) ON DELETE CASCADE,
          editor TEXT REFERENCES provider_accounts(id))`);
        hub.prepare('INSERT INTO "future data" VALUES (?, ?)').run(other, other);
        refused('Other', 'future data: 1');
        hub.prepare("INSERT INTO connector_runs (id, account_id, project_id, plan, created) VALUES ('r', ?, ?, '{}', 'now')")
          .run(other, chatsId);
        refused('Other', 'connector_runs: 1, future data: 1');
      } finally {
        hub.close();
      }

      const syncedHome = path.join(dir, 'synced');
      const paired = openHub(syncedHome);
      try {
        const sync = require('../lib/hub/sync');
        const shared = fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
        const keys = new Map();
        const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device),
          remove: ({ device }) => keys.delete(device) };
        sync.init(paired, shared, { keystore, recovery: true });
        const id = addAccount(paired, 'local', 'Paired');
        sync.syncIfEnabled(paired, keystore);
        paired.prepare('UPDATE provider_accounts SET label = ? WHERE id = ?').run('Sent', id);
        const counts = () => ['sync_versions', 'sync_outbox'].map(table =>
          paired.prepare(`SELECT count(*) AS n FROM ${table} WHERE entity = 'provider_accounts' AND id = ?`).get(id).n);
        assert.deepEqual(counts(), [1, 1]);
        const result = spawnCli(['account', 'remove', 'Sent'], undefined, undefined, { SPAR_HUB_DIR: syncedHome });
        assert.equal(result.status, 0, result.stderr + result.stdout);
        assert.equal(JSON.parse(result.stdout).synced, true);
        assert.equal(result.stderr, 'This account was already sent to your other paired devices. Hub sync does not remove accounts, so run the same command there too.\n');
        assert.deepEqual(counts(), [0, 0]);
      } finally {
        paired.close();
      }
      ok('account remove protects data and clears only unused accounts and their local sync records');
    }

    const missingHub = path.join(dir, 'missing');
    const missing = spawnSync(process.execPath, [
      ...sqliteArgs, path.join(__dirname, '../bin/spar.js'), 'account', 'list'
    ], { env: { ...env, SPAR_HUB_DIR: missingHub }, encoding: 'utf8', timeout: 10000 });
    assert.equal(missing.status, 2, missing.stderr);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /No continuity hub here yet/);
    assert.equal(fs.existsSync(missingHub), false);
    assert.equal(cli('hub', 'init').schema_version, 12);
    const empty = command('account', 'list');
    assert.equal(empty.status, 0, empty.stderr);
    assert.equal(empty.stdout, '{"accounts":[]}\n');
    assert.equal(empty.stderr, '');
    const status = cli('hub', 'status');
    assert.equal(status.schema_version, 12);
    assert.equal(status.node_version, process.version);
    assert.equal(status.sqlite_available, true);
    assert.equal(status.problem, undefined);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 1);
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.equal(db.prepare('PRAGMA secure_delete').get().secure_delete, 1);
    if (['darwin', 'linux'].includes(process.platform)) {
      const sidecars = ['spar.db-wal', 'spar.db-shm'].map(name => path.join(dir, name));
      for (const file of sidecars) {
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        fs.chmodSync(file, 0o644);
      }
      cli('hub', 'status');
      for (const file of sidecars) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    db.exec(`
      CREATE TABLE compact_fixture (content BLOB);
      INSERT INTO compact_fixture VALUES (zeroblob(1048576));
      DROP TABLE compact_fixture;
      PRAGMA wal_checkpoint(FULL);
    `);
    const compactedSizes = cli('hub', 'compact');
    assert.ok(compactedSizes.before.database_bytes > 0);
    assert.ok(compactedSizes.before.wal_bytes > 0);
    assert.equal(compactedSizes.after.wal_bytes, 0);
    assert.ok(compactedSizes.after.database_bytes < compactedSizes.before.database_bytes);
    ok('hub uses secure deletion, repairs sidecar permissions and compacts the database and WAL');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(dir, 'spar.db')).mode & 0o777, 0o600);
    }
    const reader = cli('account', 'add', 'codex', 'Reader').id;
    const outsider = cli('account', 'add', 'chatgpt', 'Outsider').id;
    cli('project', 'add', 'X');
    cli('grant', 'Reader', 'X');
    const listed = command('account', 'list');
    assert.equal(listed.status, 0, listed.stderr);
    const accounts = [
      { id: outsider, label: 'Outsider', provider: 'chatgpt', created_at: accountByLabel(db, 'Outsider').created_at, latest_conversation_updated_at: null },
      { id: reader, label: 'Reader', provider: 'codex', created_at: accountByLabel(db, 'Reader').created_at, latest_conversation_updated_at: null }
    ];
    assert.equal(listed.stdout, JSON.stringify({ accounts }) + '\n');
    assert.equal(listed.stderr, '');
    ok('hub lists only account metadata in label order and handles empty and missing hubs');
    const date = '2026-11-01T12:00:00.000Z';
    const content = '  A quiet lunar   orchard.\nOriginal spacing stays.  ';
    const raw = '{ "tool_calls": [ { "name": "synthetic" } ] }';
    const record = (type, id, rest) => ({ type, id, ...rest });
    const conversation = (suffix, project_id) => record('conversation', 'c' + suffix, { project_id, title: 'Chat ' + suffix });
    const segment = suffix => record('segment', 's' + suffix, {
      conversation_id: 'c' + suffix, provider_account_id: 'author', native_id: 'chat-' + suffix
    });
    const message = (suffix, text = content) => record('message', 'm' + suffix, {
      segment_id: 's' + suffix, native_id: 'native-' + suffix, position: 0,
      role: 'user', model: 'synthetic-model', content: text, raw_json: raw, created_at: date
    });
    const memory = (id, rest) => record('memory', id, {
      scope: 'project', project_id: 'x', kind: 'fact', status: 'verified', content: 'orchard fact ' + id, ...rest
    });
    const prefix = [
      record('account', 'author', { provider: 'claude', label: 'Author' }),
      record('project', 'x', { name: 'X' }),
      record('project', 'y', { name: 'Y', instructions: 'Y instructions' }),
      memory('known', { source_message_id: null }),
      memory('pending', { status: 'pending', content: 'excluded pending' }),
      memory('rejected', { status: 'rejected', content: 'excluded rejected' }),
      memory('global', { scope: 'global', project_id: null, content: 'global orchard fact' }),
      conversation('X', 'x'), segment('X'), message('X'),
      record('attachment', 'lost', { message_id: 'mX', name: 'absent.txt', status: 'present' }),
      record('attachment', 'kept', { message_id: 'mX', name: 'saved.txt', content_base64: 'YWJj' }),
      conversation('Y', 'y'), segment('Y')
    ];
    const suffix = [message('Y', 'Private lunar orchard'), memory('secret', { project_id: 'y', source_message_id: 'mY' })];
    const file = path.join(dir, 'canonical.jsonl');
    const write = (records, bad = '') => {
      const lines = records.map(item => JSON.stringify(item)).join('\n') + '\n' + bad;
      fs.writeFileSync(file, lines);
      return lines;
    };
    const growing = openHub(path.join(dir, 'willow'));
    try {
      const trust = require('../lib/hub/quarantine');
      const load = count => {
        const rows = [record('account', 'wren', { provider: 'claude', label: 'Wren' }), prefix[1],
          conversation('Willow', 'x'), { ...segment('Willow'), provider_account_id: 'wren', current_leaf_native_id: 'twig' + count }];
        for (let n = 1; n <= count; n++) rows.push({ ...message('Willow', 'WillowLeaf' + n),
          id: 'leaf' + n, native_id: 'twig' + n, position: n, parent_native_id: n === 1 ? null : 'twig' + (n - 1) });
        write(rows);
        assert.equal(importCanonical(growing, file).status, 'completed');
      };
      load(2);
      const conversationId = growing.prepare('SELECT id FROM conversations').get().id;
      const account = growing.prepare('SELECT * FROM provider_accounts').get();
      grant(growing, account.id, growing.prepare('SELECT id FROM projects').get().id);
      const held = () => [...trust.preview(growing, conversationId).messages.keys()];
      assert.equal(trust.release(growing, conversationId).released, 2);
      load(2);
      assert.deepEqual(held(), []);
      // An existing hub still has the original trigger until the next open.
      growing.exec(`DROP TRIGGER history_conversation_segments_revision;
        CREATE TRIGGER history_conversation_segments_revision AFTER UPDATE OF current_leaf_native_id ON conversation_segments
        BEGIN DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE segment_id=new.id); END`);
      trust.install(growing);
      growing.prepare("UPDATE conversation_segments SET current_leaf_native_id='twig4'").run();
      assert.deepEqual(held(), []);
      const args = { conversation: conversationId };
      const detail = require('../lib/hub/mcp-tools').createTools(growing, account, { local: true }).get('spar_get_conversation');
      assert.equal(detail.run(args).segments[0].current_leaf_native_id, null);
      load(4);
      assert.equal(resumeContext(growing, null, { ...args, owner: true }).held_messages, 2);
      for (const remote of [false, true]) {
        const tools = require('../lib/hub/mcp-tools').createTools(growing, account, { remote, local: !remote });
        for (const name of ['list_conversations', 'get_conversation', 'get_messages', 'search_history', 'resume_context']) {
          const input = name === 'list_conversations' ? {} : name === 'search_history' ? { query: 'WillowLeaf3' } : args;
          const result = tools.get('spar_' + name).run(input);
          const text = JSON.stringify(result);
          assert.doesNotMatch(text, /twig[34]|WillowLeaf[34]/);
          for (const id of held()) assert(!text.includes(id));
          if (['get_messages', 'resume_context'].includes(name)) {
            assert.match(text, /WillowLeaf1/);
            assert.match(text, /WillowLeaf2/);
          }
        }
      }
      assert.equal(trust.release(growing, conversationId).released, 2);
      assert.equal(detail.run(args).segments[0].current_leaf_native_id, 'twig4');
      const edited = growing.prepare("UPDATE messages SET content='Alder' WHERE native_id='twig1' RETURNING id").get();
      assert.deepEqual(held(), [edited.id]);
      ok('Willow keeps releases on replay and growth, hides the held leaf and holds only an edited row');
    } finally { growing.close(); }
    const original = write(prefix, '{ broken\n');
    const failed = importCanonical(db, file);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.counts.message, 1, JSON.stringify(failed));
    assert.equal(failed.problems.at(-1).line, prefix.length + 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM conversations WHERE title = 'Chat Y'").get().n, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), original);

    const repaired = write([...prefix, ...suffix]);
    const loaded = importCanonical(db, file);
    assert.equal(loaded.status, 'completed', JSON.stringify(loaded));
    assert.equal(loaded.counts.message, 1);
    assert.equal(loaded.counts.attachment, 0);
    const repeated = importCanonical(db, file);
    assert.ok(Object.values(repeated.counts).every(value => value === 0));
    const run = db.prepare('SELECT * FROM import_runs WHERE id = ?').get(repeated.id);
    assert.equal(JSON.parse(run.problems)[0].code, 'attachment_missing');
    assert.match(run.source_sha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(file, 'utf8'), repaired);
    ok('hub import rolls back a malformed conversation, records its problems, and retries without duplicates');

    const fillDir = path.join(dir, 'fill');
    const filling = openHub(fillDir);
    try {
      filling.prepare(`INSERT INTO sync_config (singleton, enabled, device, folder, group_id)
        VALUES (1, 1, 'device', ?, 'group')`).run(fillDir);
      const retry = (...files) => {
        write([prefix[0], conversation('A', null), segment('A'), message('A'),
          ...files.map(({ id, ...fields }) => record('attachment', id, { message_id: 'mA', name: id, ...fields })),
          conversation('B', null), segment('B'), message('B'),
          record('attachment', 'other', { message_id: 'mB', name: 'other' })]);
        return importCanonical(filling, file, null, true);
      };
      const info = id => filling.prepare('SELECT * FROM attachments WHERE id = ?').get(id);
      const artifact = { id: 'copy', kind: 'spar-file', note: JSON.stringify({
        sha256: createHash('sha256').update('abc').digest('hex'), size: 3, name: 'copy', path: 'copy'
      }) };
      assert.equal(retry({ id: 'one' }, { id: 'zero' }, { id: 'large' }, artifact).status, 'completed');
      retry({ id: 'one', status: 'inaccessible' });
      assert.equal(info('one').status, 'inaccessible');
      retry({ id: 'one', status: 'missing' });
      assert.equal(info('one').status, 'inaccessible');
      const query = (label, ...args) => spawnCli(['account', 'attachments-missing', label, '--json', ...args],
        undefined, undefined, { SPAR_HUB_DIR: fillDir });
      const page = (...args) => JSON.parse(query('Author', ...args).stdout);
      const updated = filling.prepare("SELECT updated_at FROM conversations WHERE id = 'cA'").get().updated_at;
      assert.deepEqual(page('--limit', '1'), {
        conversations: [{ native_id: 'chat-A', updated_at: updated, missing: 3 }], next_after: 'chat-A'
      });
      const last = page('--after', 'chat-A');
      assert.equal(last.next_after, null);
      assert.deepEqual(last.conversations.map(c => c.native_id), ['chat-B']);
      assert.equal(query('unknown').status, 2);
      for (const n of ['0', '501', '1.5']) assert.equal(query('Author', '--limit', n).status, 2);
      const one = { id: 'one', name: 'changed', kind: 'image', content_base64: 'YWJj' };
      const conflict = retry(one, { id: 'other' });
      assert.equal(conflict.status, 'failed');
      assert.match(conflict.problems.at(-1).message, /different message/);
      assert.equal(conflict.counts.attachments_filled, 0);
      assert.equal(info('one').status, 'inaccessible');
      assert.equal(retry({ ...artifact, content_base64: 'YWJk' }).status, 'failed');
      const large = Buffer.from('x'.repeat(4194305) + ' password=exampleSecret123').toString('base64');
      const result = retry(one, { id: 'zero', content_base64: '' }, { id: 'large', content_base64: large },
        { id: 'copy', content_base64: 'YWJj' });
      assert.equal(result.counts.attachments_filled, 3);
      assert.equal(info('copy').status, 'missing');
      assert.ok(filling.prepare("SELECT 1 FROM sync_outbox WHERE entity = 'messages'").get());
      assert.equal(filling.prepare("SELECT 1 FROM sync_outbox WHERE entity LIKE 'attachment%'").get(), undefined);
      addAccount(filling, 'claude', 'Elsewhere');
      assert.deepEqual(JSON.parse(query('Elsewhere').stdout), { conversations: [], next_after: null });
      assert.deepEqual(page().conversations.map(c => c.missing), [1, 1]);
      assert.equal(info('zero').content.length, 0);
      assert.equal(info('one').name, 'one');
      assert.equal(info('one').kind, 'file');
      const chunks = filling.prepare("SELECT content FROM attachment_chunks WHERE attachment_id = 'large' ORDER BY position").all();
      assert.ok(Buffer.concat(chunks.map(row => row.content)).toString().endsWith('[redacted]'));
      for (const fields of [{ content_base64: 'ZA==' }, { status: 'missing' }, { status: 'inaccessible' }]) {
        const repeat = retry({ id: 'one', ...fields });
        assert.equal(repeat.status, 'completed');
        assert.equal(repeat.counts.attachments_filled, 0);
      }
      require('../lib/hub/quarantine').release(filling, 'cA');
      const context = resumeContext(filling, null, { conversation: 'cA', owner: true });
      assert.ok(context.reference_material.files.some(f => f.content === 'abc'));
      const exported = path.join(fillDir, 'owner.jsonl');
      require('../lib/hub/owner').exportCanonical(filling, exported);
      const rows = fs.readFileSync(exported, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.equal(rows.find(row => row.id === 'one').content_base64, 'YWJj');
      ok('hub pages missing files and fills them once for resume and export');
    } finally { filling.close(); }
    write([...prefix, ...suffix]);

    const mergeDir = path.join(dir, 'merge');
    const merging = openHub(mergeDir);
    try {
      const fileA = path.join(dir, 'merge-a.jsonl');
      const fileB = path.join(dir, 'merge-b.jsonl');
      const save = (target, records) => fs.writeFileSync(target, records.map(item => JSON.stringify(item)).join('\n'));
      const owner = (id, label) => record('account', id, { provider: 'chatgpt', label });
      const chat = (key, native_id, provider_account_id, project_id = null, messages = ['first']) => [
        record('conversation', key, { project_id, title: key }),
        record('segment', key + '-segment', { conversation_id: key, provider_account_id, native_id }),
        ...messages.map((native_id, position) => record('message', key + '-' + native_id, {
          segment_id: key + '-segment', native_id, position, role: 'user', content: native_id
        }))
      ];
      const a = [owner('a-owner', 'Juniper'), ...chat('a-one', 'N1', 'a-owner'), ...chat('a-two', 'N2', 'a-owner')];
      const b = [owner('b-owner', 'Juniper'), ...chat('b-one', 'N1', 'b-owner', null, ['first', 'second']),
        ...chat('b-two', 'N2', 'b-owner'), ...chat('b-three', 'N3', 'b-owner')];
      save(fileA, a);
      save(fileB, b);
      const load = (target, as = null) => importCanonical(merging, target, as, as === null, { chunkSize: 57 });
      assert.equal(load(fileA).status, 'completed');
      const result = load(fileB);
      assert.equal(result.status, 'completed', JSON.stringify(result));
      assert.equal(result.counts.conversation, 1);
      assert.equal(result.counts.segment, 1);
      assert.equal(result.counts.message, 2);
      assert.deepEqual(merging.prepare('SELECT id FROM conversations ORDER BY id').all().map(row => row.id),
        ['a-one', 'a-two', 'b-three']);
      const archived = merging.prepare(`
        SELECT s.conversation_id, s.native_id AS chat, m.native_id AS message
        FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
        ORDER BY s.conversation_id, m.position
      `).all().map(row => [row.conversation_id, row.chat, row.message]);
      assert.deepEqual(archived, [['a-one', 'N1', 'first'], ['a-one', 'N1', 'second'],
        ['a-two', 'N2', 'first'], ['b-three', 'N3', 'first']]);
      const retry = load(fileB);
      assert.equal(retry.status, 'completed', JSON.stringify(retry));
      assert.ok(Object.values(retry.counts).every(value => value === 0));
      ok('changed canonical keys merge history and retry with zero new records or empty chats');

      save(fileB, [owner('other-owner', 'Maple'), ...chat('other-one', 'N1', 'other-owner')]);
      assert.equal(load(fileB).counts.conversation, 1);
      assert.deepEqual(merging.prepare("SELECT conversation_id FROM conversation_segments WHERE native_id = 'N1' ORDER BY conversation_id")
        .all().map(row => row.conversation_id), ['a-one', 'other-one']);
      save(fileB, chat('b-one', 'N2', 'b-owner'));
      const conflict = load(fileB);
      assert.equal(conflict.status, 'failed');
      assert.match(conflict.problems[0].message, /already linked elsewhere/);

      save(fileB, [record('project', 'garden', { name: 'Garden' }), ...chat('garden-one', 'N1', 'b-owner', 'garden')]);
      assert.match(load(fileB).problems[0].message, /different project/);
      const account = accountByLabel(merging, 'Juniper').id;
      save(fileB, chat('ungranted-one', 'N1', 'b-owner'));
      assert.match(load(fileB, account).problems[0].message, /Access denied/);
      assert.equal(merging.prepare('SELECT count(*) AS n FROM conversations').get().n, 4);
      ok('native chat identity preserves account boundaries, canonical key conflicts, projects and grants');

      grant(merging, account, null);
      const later = chat('later-two', 'N2', 'b-owner');
      const earlier = chat('later-two', 'N2-extra', 'b-owner');
      const earlierSegment = { ...earlier[1], id: 'extra-segment' };
      const earlierMessage = { ...earlier[2], id: 'extra-message', segment_id: earlierSegment.id };
      save(fileB, [later[0], earlierSegment, earlierMessage, ...later.slice(1)]);
      const scoped = load(fileB, account);
      assert.equal(scoped.status, 'completed', JSON.stringify(scoped));
      assert.equal(scoped.counts.conversation, 0);
      assert.equal(scoped.counts.segment, 1);
      assert.equal(merging.prepare("SELECT conversation_id FROM conversation_segments WHERE native_id = 'N2-extra'").get()
        .conversation_id, 'a-two');
      assert.throws(() => appendSegment(merging, account, 'a-one', { provider: 'chatgpt', nativeId: 'N2' }),
        /already linked elsewhere/);
      ok('scoped import resolves a later matching segment and explicit continuity links still reject conflicts');
    } finally {
      merging.close();
    }

    // Pin the old parser's results with CRLF, an empty line, and a final unterminated message.
    const unicode = 'A🏡 café 雪';
    const chunkedFile = path.join(dir, 'chunked.jsonl');
    const records = [prefix[0], prefix[1], null, conversation('X', 'x'), segment('X'), message('X', unicode)];
    const compactJson = records.map(item => item === null ? '' : JSON.stringify(item)).join('\r\n');
    const pad = (6 - Buffer.byteLength(compactJson.slice(0, compactJson.indexOf('🏡'))) % 7 + 7) % 7;
    const chunkedBytes = ' '.repeat(pad) + compactJson;
    fs.writeFileSync(chunkedFile, chunkedBytes);
    for (const options of [undefined, { chunkSize: 7 }]) {
      const isolated = openHub(path.join(dir, options ? 'tiny-chunks' : 'default-chunks'));
      try {
        const result = importCanonical(isolated, chunkedFile, null, true, options);
        assert.equal(result.status, 'completed');
        assert.deepEqual(result.counts, { account: 1, project: 1, conversation: 1, segment: 1,
          message: 1, attachment: 0, attachments_filled: 0, memory: 0, checkpoint: 0, grant: 0 });
        assert.deepEqual(result.problems, []);
        assert.equal(isolated.prepare('SELECT content FROM messages WHERE id = ?').get('mX').content, unicode);
        assert.equal(isolated.prepare('SELECT source_sha256 FROM import_runs WHERE id = ?').get(result.id).source_sha256,
          createHash('sha256').update(chunkedBytes).digest('hex'));
        const malformed = chunkedBytes + '\r\n{ broken\r\nunread source tail';
        fs.writeFileSync(chunkedFile, malformed);
        const failed = importCanonical(isolated, chunkedFile, null, true, options);
        assert.deepEqual(failed.problems, [{ line: 7, code: 'invalid_record', message: 'Invalid JSON.' }]);
        assert.equal(isolated.prepare('SELECT source_sha256 FROM import_runs WHERE id = ?').get(failed.id).source_sha256,
          createHash('sha256').update(malformed).digest('hex'));
        fs.writeFileSync(chunkedFile, chunkedBytes);
      } finally {
        isolated.close();
      }
    }
    ok('canonical import preserves CRLF, final lines, split UTF-8, error line numbers and exact source hashes');

    require('./file-ids')(ok, dir);

    require('./hub-large-import')(ok, dir, [prefix[0], prefix[1], conversation('Large', 'x'), segment('Large'), message('Large')]);

    // Problem details are capped so a huge import cannot grow memory without bound; the rest are counted.
    const manyProblems = path.join(dir, 'many-problems.jsonl');
    const lostAttachments = Array.from({ length: 5 }, (_, i) =>
      record('attachment', 'many-lost-' + i, { message_id: 'mMany', name: 'absent-' + i + '.txt', status: 'present' }));
    fs.writeFileSync(manyProblems, [prefix[0], prefix[1], conversation('Many', 'x'), segment('Many'), message('Many'), ...lostAttachments]
      .map(item => JSON.stringify(item)).join('\n') + '\n');
    const capped = openHub(path.join(dir, 'capped-problems'));
    try {
      const result = importCanonical(capped, manyProblems, null, true, { maxProblems: 3 });
      assert.equal(result.status, 'completed', JSON.stringify(result.problems));
      assert.deepEqual(result.problems.map(problem => problem.code),
        ['attachment_missing', 'attachment_missing', 'attachment_missing', 'more_problems']);
      assert.equal(result.problems.at(-1).count, 2);
      // A fatal error keeps its own detail; the detail it displaces is counted.
      fs.appendFileSync(manyProblems, JSON.stringify(conversation('Next', 'x')) + '\n{ broken\n');
      const freshHub = openHub(path.join(dir, 'capped-failure'));
      let cappedFailure;
      try {
        cappedFailure = importCanonical(freshHub, manyProblems, null, true, { maxProblems: 3 });
      } finally {
        freshHub.close();
      }
      assert.equal(cappedFailure.status, 'failed');
      assert.deepEqual(cappedFailure.problems.map(problem => problem.code),
        ['attachment_missing', 'attachment_missing', 'invalid_record', 'more_problems']);
      assert.equal(cappedFailure.problems.at(-1).count, 3);
    } finally {
      capped.close();
    }

    // A read failure while draining the rest of a broken file still finalizes the run as failed.
    const drainFailure = path.join(dir, 'drain-failure.jsonl');
    fs.writeFileSync(drainFailure, '{ broken\n' + 'x'.repeat(4096));
    const draining = openHub(path.join(dir, 'drain-failure-hub'));
    const originalRead = fs.readSync;
    let drainReads = 0;
    fs.readSync = (...args) => {
      if (++drainReads === 3) throw Object.assign(new Error('simulated drain failure'), { syscall: 'read', code: 'EIO' });
      return originalRead(...args);
    };
    try {
      const result = importCanonical(draining, drainFailure, null, true, { chunkSize: 16 });
      assert.equal(result.status, 'failed');
      assert.equal(draining.isTransaction, false);
      const run = draining.prepare('SELECT status, source_sha256 FROM import_runs WHERE id = ?').get(result.id);
      assert.deepEqual({ ...run }, { status: 'failed', source_sha256: 'incomplete' });
    } finally {
      fs.readSync = originalRead;
      draining.close();
    }

    // A read failure mid-file is recorded as a failed run with the right line and an honest checksum.
    const readFailure = path.join(dir, 'read-failure.jsonl');
    fs.writeFileSync(readFailure, [prefix[0], prefix[1], conversation('Read', 'x'), segment('Read'), message('Read'), conversation('Later', 'x')]
      .map(item => JSON.stringify(item)).join('\n') + '\n');
    const failing = openHub(path.join(dir, 'read-failure-hub'));
    const realRead = fs.readSync;
    let reads = 0;
    fs.readSync = (...args) => {
      if (++reads === 40) throw Object.assign(new Error('simulated read failure'), { syscall: 'read', code: 'EIO' });
      return realRead(...args);
    };
    try {
      const result = importCanonical(failing, readFailure, null, true, { chunkSize: 16 });
      assert.equal(result.status, 'failed');
      const run = failing.prepare('SELECT status, source_sha256, finished_at FROM import_runs WHERE id = ?').get(result.id);
      assert.equal(run.status, 'failed');
      assert.ok(run.finished_at);
      assert.equal(run.source_sha256, 'incomplete');
      const failure = result.problems.at(-1);
      assert.equal(failure.message, 'simulated read failure');
      const before = fs.readFileSync(readFailure).subarray(0, 39 * 16).toString('utf8');
      assert.equal(failure.line, before.split('\n').length);
    } finally {
      fs.readSync = realRead;
      failing.close();
    }
    ok('canonical import caps problem details and records read failures with the right line and an incomplete checksum');

    const phrase = '"lunar orchard"';
    const hits = cli('history', 'search', phrase, '--as', 'Reader', '--project', 'X', '--provider', 'claude',
      '--since', date, '--until', date);
    assert.equal(hits.length, 1);
    const searchDebug = { SPAR_SEARCH_DEBUG: '1' };
    const debugSearch = spawnCli(['history', 'search', '  ' + phrase + '  ', '--as', 'Reader', '--project', 'X'],
      undefined, undefined, searchDebug);
    assert.equal(debugSearch.status, 0, debugSearch.stderr);
    assert.match(debugSearch.stderr, /spar search messages results: .*query_length=15/);
    assert.doesNotMatch(debugSearch.stderr, /lunar orchard/);
    const [hit] = hits;
    assert.ok(content.includes(hit.excerpt));
    assert.match(hit.excerpt, /lunar   orchard/);
    assert.equal(hit.provider, 'claude');
    assert.equal(hit.account_label, 'Author');
    assert.equal(hit.native_conversation_id, 'chat-X');
    assert.equal(hit.native_message_id, 'native-X');
    assert.equal(hit.message_timestamp, date);
    assert.equal(db.prepare('SELECT raw_json FROM messages WHERE id = ?').get(hit.message_id).raw_json, raw);
    assert.deepEqual(hit.attachments.map(a => a.status), ['missing', 'present']);
    assert.equal(searchMessages(db, reader, phrase, { account: 'Someone else' }).length, 0);
    assert.equal(searchMessages(db, reader, phrase, { since: '2026-12-01' }).length, 0);
    assert.equal(searchMessages(db, outsider, phrase).length, 0);
    assert.equal(searchMemory(db, reader, 'orchard').length, 1);
    assert.equal(searchMemory(db, reader, 'orchard', { project: 'Y' }).length, 0);
    const author = accountByLabel(db, 'Author').id;
    grant(db, author, projectByName(db, 'Y').id);
    assert.equal(searchMemory(db, author, 'orchard', { provider: 'claude', account: 'Author' })[0].native_message_id, 'native-Y');
    assert.equal(searchMessages(db, author, phrase)[0].message_timestamp, date);
    createCheckpoint(db, author, { project: 'Y', objective: 'Private objective' });
    assert.throws(() => latestCheckpoint(db, reader, { project: 'Y' }), /Access denied/);
    assert.throws(() => resumeContext(db, reader, { project: 'Y' }), /Access denied/);
    {
      // A project resume still returns instructions and the project checkpoint when no chat in it is readable.
      const quiet = cli('project', 'add', 'Quiet Fixture').id;
      grant(db, author, quiet);
      createCheckpoint(db, author, { project: 'Quiet Fixture', objective: 'Quiet objective' });
      db.prepare(`INSERT INTO memory_entries
        (id, scope, project_id, kind, status, content, created_at, updated_at)
        VALUES ('quiet-memory', 'project', ?, 'fact', 'verified', 'Quiet project fact', ?, ?)`).run(quiet, date, date);
      const resumed = resumeContext(db, author, { project: 'Quiet Fixture' });
      assert.equal(resumed.conversation_id, null);
      assert.equal(resumed.checkpoint.objective, 'Quiet objective');
      assert.ok(resumed.reference_material.memories.some(memory => memory.id === 'quiet-memory'));
      db.prepare("DELETE FROM memory_entries WHERE id = 'quiet-memory'").run();
      db.prepare('DELETE FROM checkpoints WHERE project_id = ?').run(quiet);
      db.prepare('DELETE FROM access_grants WHERE project_id = ?').run(quiet);
      db.prepare('DELETE FROM projects WHERE id = ?').run(quiet);
    }
    ok('hub search returns exact excerpts, provenance and attachment status within account grants');

    const save = cli('checkpoint', 'save', '--as', 'Reader', '--project', 'X', '--conversation', hit.conversation_id,
      '--objective', 'Continue the work', '--open-issues', 'An issue', '--next-actions', 'The next step',
      '--source-refs', hit.message_id);
    assert.equal(latestCheckpoint(db, reader, { project: 'X', conversation: hit.conversation_id }).id, save.id);
    const id = appendSegment(db, reader, hit.conversation_id, { provider: 'codex', nativeId: 'codex-X', title: 'Continued' });
    assert.equal(appendSegment(db, reader, hit.conversation_id, { provider: 'codex', nativeId: 'codex-X' }), id);
    assert.equal(db.prepare('SELECT conversation_id FROM conversation_segments WHERE id = ?').get(id).conversation_id, hit.conversation_id);
    assert.throws(() => appendSegment(db, outsider, hit.conversation_id, { provider: 'chatgpt', nativeId: 'no' }), /Access denied/);

    assert.equal(cli('history', 'cross-account-resume', 'Reader', 'on').cross_account_resume, true);
    require('../lib/hub/quarantine').release(db, hit.conversation_id);
    const context = cli('resume', '--as', 'Reader', '--project', 'X', '--budget-chars', '2500');
    assert.equal(context.checkpoint.id, save.id);
    assert.deepEqual(context.open_issues, ['An issue']);
    assert.deepEqual(context.next_actions, ['The next step']);
    assert.deepEqual(context.source_refs, [hit.message_id]);
    assert.equal(context.reference_material.messages[0].content, content);
    assert.deepEqual(context.reference_material.memories.map(m => m.content), ['orchard fact known']);
    cli('grant', 'Reader', 'global');
    const withGlobal = resumeContext(db, reader, { project: 'X', budgetChars: 2500 });
    assert.ok(withGlobal.reference_material.memories.some(m => m.scope === 'global'));
    const budget = 580;
    const small = resumeContext(db, reader, { project: 'X', budgetChars: budget });
    assert.ok(JSON.stringify(small).length <= budget);
    assert.equal(small.reference_material.messages.length, 0);
    ok('hub checkpoint and bounded resume preserve references, exclude unverified memory and link a second account');

    const allowed = write([
      record('account', 'author', { provider: 'claude', label: 'Author' }),
      record('project', 'x', { name: 'X' }), conversation('X', 'x'), segment('X'), message('X')
    ]);
    assert.equal(cli('history', 'import', file, '--as', 'Reader').status, 'completed');
    assert.equal(fs.readFileSync(file, 'utf8'), allowed);
    const denied = command('history', 'import', file, '--as', 'Outsider');
    assert.equal(denied.status, 1);
    assert.match(denied.stdout, /Access denied/);
    ok('hub commands work with network and child-process entry points disabled');

    grant(db, author, projectByName(db, 'X').id);
    const machineSession = (args = [], extraEnv, calls = []) => {
      const input = [
        ['initialize', { protocolVersion: '2025-06-18' }],
        ['tools/list', {}],
        ...calls.map(([name, args]) => ['tools/call', { name, arguments: args }])
      ].map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n') + '\n';
      return spawnCli(['mcp', '--as', 'Author', ...args], input, undefined, extraEnv);
    };
    const machineReplies = result => {
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      return result.stdout.trim().split('\n').map(line => JSON.parse(line).result);
    };
    const [plainInit, plainList] = machineReplies(machineSession());
    for (const name of ['spar_plan_run', 'spar_run', 'spar_start_run']) {
      const tool = plainList.tools.find(entry => entry.name === name);
      assert.equal(tool.inputSchema.properties.wait_for_busy.type, 'boolean');
    }
    // Snapshot of the pre-machine instructions and full tool list on the same account (includes spar_list_runs).
    // The tools option is newer than the snapshot. It is checked here and left out, so the rest stays pinned.
    const snapshot = structuredClone(plainList);
    for (const name of ['spar_plan_run', 'spar_run', 'spar_consult']) {
      const schema = snapshot.tools.find(entry => entry.name === name).inputSchema.properties;
      assert.equal(schema.tools.type, 'boolean', name);
      delete schema.tools;
    }
    assert.equal(createHash('sha256').update(JSON.stringify([plainInit.instructions, snapshot])).digest('hex'),
      'f8c9773ebeeae5f7ea85835a09ae13213025ef9891ef9ed1093550195f81bd21');
    const { initialize, setRunsEverywhere } = require('../lib/hub/runs');
    initialize(db);
    db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created) VALUES (?, ?, ?, ?, ?)')
      .run('fixture-machine-plan', author, projectByName(db, 'X').id, '{}', new Date().toISOString());
    const [taggedInit, taggedList, players, unknown, refusal, machineStatus] = machineReplies(machineSession(
      ['--machine', 'Office PC'], { SPAR_MACHINE: 'Ignored' }, [
        ['office_pc_spar_list_players', {}], ['spar_list_players', {}],
        ['office_pc_spar_list_players', { project: 'Missing fixture project' }],
        ['office_pc_spar_get_run', { run_id: 'fixture-machine-plan' }]
      ]));
    const rule = "Runs on Office PC only. In a phone or claude.ai web chat, use the SPAR connector's tools instead unless the user asks for Office PC.";
    assert.deepEqual(taggedList.tools.map(tool => tool.name),
      plainList.tools.map(({ name }) => 'office_pc_spar_' + name.replace(/^spar_/, '')));
    assert.ok(taggedList.tools.every(({ name, description }) => /^[a-zA-Z0-9_-]{1,64}$/.test(name) && description.startsWith(rule + ' ')));
    assert.match(taggedList.tools.find(tool => tool.name === 'office_pc_spar_resume_context').description, /call office_pc_spar_resume_context/);
    assert.ok(taggedInit.instructions.startsWith(rule + '\n'));
    assert.doesNotMatch(taggedInit.instructions, /\bspar_[a-z]/);
    assert.match(taggedInit.instructions, /call office_pc_spar_run/);
    assert.ok(Array.isArray(JSON.parse(players.content[0].text).items));
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /Unknown tool/);
    assert.equal(refusal.isError, true);
    assert.match(refusal.content[0].text, /Use office_pc_spar_list_projects/);
    assert.match(JSON.parse(machineStatus.content[0].text).next, /call office_pc_spar_start_run/);
    db.prepare('DELETE FROM connector_runs WHERE id = ?').run('fixture-machine-plan');
    assert.equal(machineReplies(machineSession([], { SPAR_MACHINE: 'Other--PC' }))[1].tools[0].name,
      'other_pc_' + plainList.tools[0].name);
    for (const invalid of ['', 'a'.repeat(25), 'PC!', 'PC\n']) {
      const result = machineSession(['--machine=' + invalid], { SPAR_MACHINE: 'Valid' });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Invalid machine name/);
    }
    const invalidEnv = machineSession([], { SPAR_MACHINE: 'Office!' });
    assert.notEqual(invalidEnv.status, 0);
    assert.match(invalidEnv.stderr, /Invalid machine name/);
    setRunsEverywhere(db, author, false);
    const [, , machineProjects] = machineReplies(machineSession(['--machine', 'Office PC'], undefined,
      [['office_pc_spar_list_projects', {}]]));
    assert.ok(JSON.parse(machineProjects.content[0].text).items.some(item => item.runs_hint?.includes('office_pc_spar_request_run_access')));
    db.prepare('DELETE FROM connector_runs_everywhere WHERE account_id = ?').run(author);
    const tooLong = machineSession(['--machine', 'a'.repeat(24)], { TEST_LONG_MACHINE_TOOL: '1' });
    assert.notEqual(tooLong.status, 0);
    assert.match(tooLong.stderr, /at most 64 characters/);
    ok('local MCP machine names route listings, calls, refusals and run follow-ups while preserving the default wire format');

    function mcp(label, calls, useEnv = false) {
      const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
      const input = [
        request(0, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
        request(undefined, 'notifications/initialized'),
        request(1, 'ping'),
        request(2, 'tools/list'),
        ...calls.map(([name, args], i) => request(i + 3, 'tools/call', { name: 'spar_' + name, arguments: args }))
      ].map(value => JSON.stringify(value)).join('\n') + '\n';
      const result = spawnOne(useEnv ? ['mcp'] : ['mcp', '--as', label], input, useEnv ? label : 'Outsider');
      assert.equal(result.status, 0, result.error?.message || result.stderr);
      assert.equal(result.stderr, '');
      const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(replies.map(reply => reply.id), Array.from({ length: calls.length + 3 }, (_, i) => i));
      assert.ok(replies.every(reply => reply.jsonrpc === '2.0'));
      assert.equal(replies[0].result.protocolVersion, '2025-06-18');
      assert.deepEqual(replies[1].result, {});
      const tools = replies[2].result.tools;
      // No account here has the history write grant, so spar_save_conversation is not listed
      // (test/runs.js checks that the grant adds it). Local accounts run everywhere by default, so
      // spar_request_run_access is not listed (test/run-access.js checks the rule in full).
      assert.deepEqual(tools.map(tool => tool.name).sort(), [
        'append_segment', 'health', 'enterprise_context', 'cancel_run', 'consult', 'create_checkpoint', 'get_checkpoint', 'get_conversation', 'get_memory', 'get_messages',
        'get_run', 'get_run_events', 'get_run_result',
        'get_project', 'get_working_state', 'list_conversations', 'list_players', 'list_project_files', 'list_projects', 'list_runs', 'plan_run', 'propose_alias', 'propose_memory', 'read_project_file',
        'resume_context', 'run', 'search_history', 'search_memory', 'search_project_files', 'start_run'
      ].map(name => 'spar_' + name).concat('generate_image').sort());
      assert.ok(tools.every(tool => tool.description && tool.inputSchema.type === 'object'));
      return replies.slice(3).map(({ result: { isError, content: [item] } }) => {
        assert.equal(item.type, 'text');
        if (isError) {
          assert.doesNotMatch(item.text, /\n\s+at /);
          return { error: item.text };
        }
        return JSON.parse(item.text);
      });
    }

    {
      const secondClaude = cli('account', 'add', 'claude', 'Fixture Claude B').id;
      const archive = (id, title, account, project = null) => {
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, project, title, date, date);
        db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(id + '-segment', id, account, id + '-native', date);
      };
      archive('lantern', 'Blue Lantern', author);
      archive('lantern-notes', 'Blue Lantern Notes', author);
      archive('violet', 'Violet Telescope', secondClaude);
      const hiddenProject = cli('project', 'add', 'Hidden Fixture').id;
      archive('hidden-lantern', 'Secret Blue Lantern', author, hiddenProject);
      const fixtureKey = 'sk-proj-' + 'aB7_'.repeat(24);
      const insertMessage = db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
        VALUES (?, 'lantern-segment', ?, ?, ?, ?)`);
      insertMessage.run('lantern-first', 0, 'user', 'Earlier note', date);
      insertMessage.run('lantern-last', 1, 'assistant', 'Key: ' + fixtureKey, date);
      const insertFile = db.prepare(`INSERT INTO attachments (id, message_id, name, kind, status, content)
        VALUES (?, 'lantern-first', ?, ?, ?, ?)`);
      insertFile.run('inline-file', 'plan.txt', 'file', 'present', Buffer.from('Draft ' + fixtureKey));
      insertFile.run('lost-file', 'map.txt', 'file', 'present', null);
      insertFile.run('blob-file', 'artifact.txt', 'spar-file', 'present', null);
      insertFile.run('second-blob-file', 'second.txt', 'spar-file', 'present', null);
      insertMessage.run('lantern-artifact', 2, 'system', 'Artifact metadata', date);
      for (const [id, content] of [['blob-file', 'Saved artifact text'], ['second-blob-file', 'Second artifact text']]) {
        const blob = Buffer.from(content);
        const sha256 = createHash('sha256').update(blob).digest('hex');
        db.prepare("UPDATE attachments SET message_id = 'lantern-artifact', note = ? WHERE id = ?")
          .run(JSON.stringify({ sha256 }), id);
        require('../lib/hub/artifacts').saveBlob(db, 'lantern-artifact', sha256, blob);
      }
      db.prepare(`INSERT INTO memory_entries (id, scope, conversation_id, kind, status, content, created_at, updated_at)
        VALUES ('lantern-memory', 'conversation', 'lantern', 'decision', 'verified', 'Use the blue draft', ?, ?)`).run(date, date);

      let [refusal] = mcp('Author', [['resume_context', { conversation: 'lantern' }]]);
      assert.match(refusal.error, /spar grant "Author" global/);
      grant(db, author, null);
      const [byName, held] = mcp('Author', [
        ['resume_context', { chat: 'blue' }], ['resume_context', { conversation: 'lantern' }]
      ]);
      assert.match(held.error, /held conversations/);
      assert.deepEqual(byName, held);
      require('../lib/hub/quarantine').release(db, 'lantern');
      const approveChat = id => {
        db.prepare("INSERT INTO messages (id,segment_id,position,role,content,created_at) VALUES (?,?,99,'user','Quartz',?)")
          .run(id + '-quartz', id + '-segment', date);
        require('../lib/hub/quarantine').release(db, id);
      };
      assert.equal(mcp('Author', [['resume_context', { chat: 'blue' }]])[0].conversation_id, 'lantern');
      approveChat('lantern-notes');
      approveChat('violet');
      const [ambiguous] = mcp('Author', [['resume_context', { chat: 'blue' }]]);
      const [unfiled, exact, partial] = mcp('Author', [
        ['resume_context', { conversation: 'lantern' }],
        ['resume_context', { chat: 'BLUE lantern' }],
        ['resume_context', { chat: 'lantern notes' }]
      ]);
      assert.equal(unfiled.conversation_id, 'lantern', JSON.stringify(unfiled));
      assert.deepEqual(exact, unfiled);
      assert.equal(partial.conversation_id, 'lantern-notes');
      assert.match(ambiguous.question, /Which chat/);
      assert.deepEqual(ambiguous.candidates.map(c => c.conversation_id).sort(), ['lantern', 'lantern-notes']);
      assert.deepEqual(ambiguous.candidates.find(c => c.conversation_id === 'lantern'), {
        source: 'sync', trust: 'released', title: 'Blue Lantern', conversation_id: 'lantern', provider: 'claude', account_label: 'Author', last_message_date: date
      });
      assert.match(JSON.stringify(exact), /\[redacted\]/i);
      assert.ok(!JSON.stringify(exact).includes(fixtureKey));
      assert.equal(exact.reference_material.memories[0].content, 'Use the blue draft');
      assert.deepEqual(exact.reference_material.messages.map(m => m.message_id), ['lantern-first', 'lantern-last', 'lantern-artifact']);
      assert.deepEqual(exact.reference_material.files.map(f => [f.name, f.status, f.content]).sort(), [
        ['artifact.txt', 'present', 'Saved artifact text'], ['map.txt', 'missing', undefined],
        ['plan.txt', 'present', 'Draft [redacted]'], ['second.txt', 'present', 'Second artifact text']
      ]);
      assert.deepEqual(cli('history', 'resume', 'Blue Lantern'), exact);
      assert.deepEqual(cli('history', 'resume', '--conversation', 'lantern'), exact);
      const [smallResume] = mcp('Author', [['resume_context', { chat: 'Blue Lantern', budget_chars: 850 }]]);
      assert.ok(JSON.stringify(smallResume).length <= 850);
      assert.equal(smallResume.conversation_id, 'lantern');

      // Leave room for all three messages in the first pass, but only part of the file.
      db.prepare("UPDATE attachments SET content = ? WHERE id = 'inline-file'").run(Buffer.from('Draft text '.repeat(125)));
      assert.equal(resumeContext(db, author, { chat: 'Blue Lantern' }).held_attachments, 1);
      require('../lib/hub/quarantine').release(db, 'lantern');
      const budgetChars = JSON.stringify(exact).length + 800;
      const bounded = resumeContext(db, author, { chat: 'Blue Lantern', budgetChars });
      assert.deepEqual(bounded.reference_material.messages, exact.reference_material.messages);
      const clipped = bounded.reference_material.files.find(f => f.name === 'plan.txt');
      assert.equal(clipped.content_omitted, 'budget');
      assert.match(clipped.content, /^Draft text /);
      assert.ok(JSON.stringify(bounded).length <= budgetChars);
      db.prepare("UPDATE attachments SET content = ? WHERE id = 'inline-file'").run(Buffer.from('Draft ' + fixtureKey));
      require('../lib/hub/quarantine').release(db, 'lantern');

      const project = addProject(db, 'Resume Project Fixture');
      grant(db, author, project);
      archive('project-resume', 'Project Resume Fixture', author, project);
      archive('project-memory', 'Project Memory Fixture', author, project);
      addProject(db, 'Chats', '', date, date, chatsId);
      grant(db, author, chatsId);
      archive('chats-resume', 'Chats Resume Fixture', author, chatsId);
      db.prepare("UPDATE conversations SET updated_at = '2099-01-01' WHERE id = 'project-resume'").run();
      db.prepare("INSERT INTO messages (id, segment_id, position, role, content, created_at) VALUES ('project-source', 'project-memory-segment', 0, 'user', 'Project memory source', ?)").run(date);
      const memory = db.prepare(`INSERT INTO memory_entries
        (id, scope, project_id, conversation_id, source_message_id, kind, status, content, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'fact', 'verified', ?, ?, ?)`);
      memory.run('linked-memory', 'conversation', project, 'project-resume', null, 'Linked fact', date, date);
      memory.run('project-fact', 'project', project, null, 'project-source', 'Other chat project fact', date, date);
      approveChat('project-resume');
      approveChat('chats-resume');
      const projectResume = resumeContext(db, author, { project });
      assert.equal(projectResume.conversation_id, 'project-resume');
      assert.ok(projectResume.reference_material.memories.some(m => m.id === 'project-fact'));
      const named = resumeContext(db, author, { chat: 'Project Resume Fixture' });
      assert.deepEqual(named.reference_material.memories.map(m => m.id), ['linked-memory', 'project-fact']);

      db.exec("DELETE FROM messages WHERE id='project-resume-quartz'");
      const budgetProject = addProject(db, 'Budget Fixture', 'Budget instructions');
      grant(db, author, budgetProject);
      archive('budget-resume', 'Budget Chat Fixture', author, budgetProject);
      createCheckpoint(db, author, { project: budgetProject, conversation: 'budget-resume', objective: 'Budget objective' });
      const budgetTarget = { conversation: 'budget-resume' };
      const insertBudgetMessage = db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
        VALUES (?, 'budget-resume-segment', ?, 'user', ?, ?)`);
      insertBudgetMessage.run('budget-newest', 1, 'a'.repeat(4000), date);
      require('../lib/hub/quarantine').release(db, 'budget-resume');
      const budgetForNewest = 1500;
      const boundedNewest = () => resumeContext(db, author, { ...budgetTarget, budgetChars: budgetForNewest });
      const newestOnly = boundedNewest();
      assert.equal(newestOnly.instructions, 'Budget instructions');
      assert.equal(newestOnly.checkpoint.objective, 'Budget objective');
      assert.equal(newestOnly.reference_material.messages[0].message_id, 'budget-newest');
      assert.equal(JSON.stringify(newestOnly).length, budgetForNewest, 'Newest message should fill the available budget');

      db.prepare("UPDATE messages SET content = 'Newest turn' WHERE id = 'budget-newest'").run();
      insertBudgetMessage.run('budget-older', 0, 'Older turn '.repeat(30), date);
      require('../lib/hub/quarantine').release(db, 'budget-resume');
      const bothTurns = resumeContext(db, author, budgetTarget);
      const backfillBudget = JSON.stringify(bothTurns).length;
      const baseSize = JSON.stringify({
        ...bothTurns, reference_material: { ...bothTurns.reference_material, messages: [] }
      }).length;
      const left = backfillBudget - baseSize;
      const firstPassRoom = left - Math.floor(left * 0.2);
      assert.ok(JSON.stringify(bothTurns.reference_material.messages[1]).length <= firstPassRoom);
      assert.ok(firstPassRoom < left);
      memory.run('budget-memory', 'conversation', budgetProject, 'budget-resume', null, 'm'.repeat(4000), date, date);
      const backfilled = resumeContext(db, author, { ...budgetTarget, budgetChars: backfillBudget });
      assert.deepEqual(backfilled.reference_material.messages.map(m => m.message_id), ['budget-older', 'budget-newest']);
      assert.equal(JSON.stringify(backfilled).length, backfillBudget);
      db.prepare("UPDATE messages SET content = ? WHERE id = 'budget-newest'").run('a'.repeat(4000));
      require('../lib/hub/quarantine').release(db, 'budget-resume');
      assert.deepEqual(boundedNewest(), newestOnly);
      ok('resume fills the budget with the newest turn and backfills in chronological order');

      archive('long-resume', 'Long Resume Fixture', author);
      const longMessage = db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`);
      const longFile = db.prepare(`INSERT INTO attachments (id, message_id, name, kind, status, content)
        VALUES (?, ?, ?, 'file', 'present', ?)`);
      memory.run('long-linked', 'conversation', null, 'long-resume', null, 'Long chat fact', date, date);
      for (const [id, target, memoryId, budgetChars] of [
        ['long-resume', { chat: 'Long Resume Fixture' }, 'long-linked', 2000],
        ['project-resume', { project }, 'project-fact', 2100]
      ]) {
        for (let position = 0; position < 12; position++) {
          longMessage.run(id + '-old-' + position, id + '-segment', position, 'user', 'Old turn '.repeat(24), date);
        }
        longMessage.run(id + '-question', id + '-segment', 12, 'user', 'Latest question', date);
        longMessage.run(id + '-answer', id + '-segment', 13, 'assistant', 'Latest answer', date);
        for (const name of ['draft.txt', 'notes.txt']) {
          longFile.run(id + name, id + '-old-0', name, Buffer.from('File text '.repeat(600)));
        }
        require('../lib/hub/quarantine').release(db, id);
        const resumed = resumeContext(db, author, { ...target, budgetChars });
        const { messages, memories, files } = resumed.reference_material;
        assert.equal(resumed.conversation_id, id);
        assert.ok(memories.some(m => m.id === memoryId), 'Long resume must retain ' + memoryId);
        assert.deepEqual(messages.slice(-2).map(m => m.message_id), [id + '-question', id + '-answer']);
        assert.deepEqual(files.map(f => [f.name, f.status, f.content_omitted]), [
          ['draft.txt', 'present', 'budget'], ['notes.txt', 'present', 'budget']
        ]);
        assert.ok(JSON.stringify(resumed).length <= budgetChars);

        db.prepare('UPDATE attachments SET content = ? WHERE message_id = ?')
          .run(Buffer.from('Small file'), id + '-old-0');
        const full = resumeContext(db, author, { ...target });
        const expected = full.reference_material.messages.slice(-3);
        full.reference_material.messages = expected;
        const backfillBudget = JSON.stringify(full).length;
        const withRoom = resumeContext(db, author, { ...target, budgetChars: backfillBudget });
        assert.deepEqual(withRoom.reference_material.messages, expected);
        assert.ok(JSON.stringify(withRoom).length <= backfillBudget);
      }
      ok('long chat and project resumes keep memory and file entries, then backfill older turns when space allows');

      const remoteId = addAccount(db, 'remote', 'Remote Resume Fixture');
      grant(db, remoteId, project);
      grant(db, remoteId, chatsId);
      const remote = require('../lib/hub/mcp-tools').createTools(db, { id: remoteId }, { remote: true });
      const remoteResume = args => remote.get('spar_resume_context').run(args);
      assert.equal(remoteResume({ chat: 'Project Resume Fixture' }).conversation_id, 'project-resume');
      assert.throws(() => remoteResume({ chat: 'Blue Lantern' }), /Access denied/);
      grant(db, remoteId, null);
      assert.equal(remoteResume({ chat: 'Blue Lantern' }).conversation_id, 'lantern');
      // Even a Chats grant cannot put Chats within remote history scope.
      require('../lib/hub/continuity').setCrossAccountResume(db, remoteId, true);
      assert.throws(() => remoteResume({ chat: 'Chats Resume Fixture' }), /Access denied/);
      assert.throws(() => remoteResume({ project: chatsId }), /Access denied/);
      assert.equal(mcp('Author', [['resume_context', { chat: 'Chats Resume Fixture' }]])[0].conversation_id, 'chats-resume');
      db.prepare('DELETE FROM memory_entries WHERE project_id IN (?, ?)').run(project, budgetProject);
      db.prepare("DELETE FROM memory_entries WHERE id = 'long-linked'").run();
      db.prepare('DELETE FROM checkpoints WHERE project_id = ?').run(budgetProject);
      for (const id of ['project-resume', 'project-memory', 'chats-resume', 'budget-resume']) {
        require('../lib/hub/owner').deleteConversation(db, id);
      }
      require('../lib/hub/continuity').setCrossAccountResume(db, remoteId, false);
      db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? OR project_id IN (?, ?, ?)').run(remoteId, chatsId, project, budgetProject);
      db.prepare('DELETE FROM provider_accounts WHERE id = ?').run(remoteId);
      db.prepare('DELETE FROM projects WHERE id IN (?, ?, ?)').run(chatsId, project, budgetProject);

      grant(db, secondClaude, null);
      const [crossOff, unknown] = mcp('Fixture Claude B', [
        ['resume_context', { chat: 'Blue Lantern' }], ['resume_context', { chat: 'unknown' }]
      ]);
      assert.deepEqual(crossOff, unknown);
      assert.match(crossOff.error, /spar history cross-account-resume "Fixture Claude B" on/);
      cli('history', 'cross-account-resume', 'Fixture Claude B', 'on');
      assert.deepEqual(mcp('Fixture Claude B', [['resume_context', { chat: 'Blue Lantern' }]])[0], exact);
      const [reverseOff] = mcp('Author', [['resume_context', { chat: 'Violet Telescope' }]]);
      assert.match(reverseOff.error, /cross-account-resume "Author" on/);
      cli('history', 'cross-account-resume', 'Author', 'on');
      assert.equal(mcp('Author', [['resume_context', { chat: 'Violet Telescope' }]])[0].conversation_id, 'violet');
      cli('history', 'cross-account-resume', 'Author', 'off');
      cli('history', 'cross-account-resume', 'Fixture Claude B', 'off');
      assert.deepEqual(mcp('Fixture Claude B', [['resume_context', { chat: 'Blue Lantern' }]])[0], crossOff);
      cli('grant', 'revoke', 'Author', 'global');
      for (const id of ['lantern', 'lantern-notes', 'violet', 'hidden-lantern', 'long-resume']) {
        require('../lib/hub/owner').deleteConversation(db, id);
      }
      db.prepare('DELETE FROM projects WHERE id = ?').run(hiddenProject);
      db.prepare('DELETE FROM access_grants WHERE provider_account_id = ?').run(secondClaude);
      db.prepare('DELETE FROM provider_accounts WHERE id = ?').run(secondClaude);
      ok('named resumes rank readable titles, enforce unfiled and cross-account grants, and bound redacted archive files and messages');
    }

    const localSearches = ['history', 'memory', 'project_files'].map(name => ({
      jsonrpc: '2.0', id: name, method: 'tools/call',
      params: { name: 'spar_search_' + name, arguments: { query: 'private lookup fixture', project: 'X' } }
    }));
    const initializeSearch = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } };
    const debugMcp = spawnOne(['mcp', '--as', 'Reader'], [initializeSearch, ...localSearches].map(value => JSON.stringify(value)).join('\n') + '\n',
      undefined, searchDebug);
    assert.equal(debugMcp.status, 0, debugMcp.stderr);
    for (const table of ['messages', 'memory_entries', 'project_files']) {
      assert.match(debugMcp.stderr, new RegExp('spar search ' + table + ' results: .*query_length=22'));
    }
    assert.doesNotMatch(debugMcp.stderr, /private lookup fixture/);

    const target = { project: 'X', conversation: hit.conversation_id };
    const [history, project, conversations, checkpoint, proposal] = mcp('Author', [
      ['search_history', { query: phrase, project: 'X', provider: 'claude', account: 'Author', since: date, until: date }],
      ['get_project', { project: 'X' }],
      ['list_conversations', { project: 'X' }],
      ['create_checkpoint', { ...target, objective: 'MCP handoff', open_issues: ['Issue'], next_actions: ['Next'], source_refs: [hit.message_id] }],
      ['propose_memory', { ...target, content: 'Pending seed observation' }]
    ]);
    assert.equal(project.name, 'X');
    assert.equal(conversations.items[0].id, target.conversation);
    assert.match(history.label, /Archived reference material/);
    assert.equal(history.items.length, 1);
    for (const key of ['message_id', 'excerpt', 'account_label', 'provider', 'native_message_id', 'native_conversation_id', 'message_timestamp']) {
      assert.equal(history.items[0][key], hit[key]);
    }
    assert.deepEqual(proposal.status, 'pending');
    const [resumed, linked, combined, pendingMemory, memorySearch, savedCheckpoint, working] = mcp('Reader', [
      ['resume_context', { ...target, budget_chars: 2500 }],
      ['append_segment', { conversation: target.conversation, provider: 'codex', native_id: 'mcp-reader', title: 'MCP continuation' }],
      ['get_conversation', { conversation: target.conversation }],
      ['get_memory', { memory_id: proposal.id }],
      ['search_memory', { query: 'seed', project: 'X' }],
      ['get_checkpoint', { conversation: target.conversation }],
      ['get_working_state', { project: 'X' }]
    ], true);
    assert.equal(resumed.checkpoint.id, checkpoint.id);
    assert.deepEqual(resumed.source_refs, [hit.message_id]);
    assert.ok(JSON.stringify(resumed).length <= 2500);
    assert.ok(!resumed.reference_material.memories.some(memory => memory.id === proposal.id));
    assert.ok(!combined.segments.some(s => s.id === linked.id));
    assert.equal(pendingMemory.status, 'pending');
    assert.equal(pendingMemory.source, 'Author');
    assert.equal(memorySearch.items[0].memory_id, proposal.id);
    assert.equal(savedCheckpoint.id, checkpoint.id);
    assert.equal(working.checkpoint.id, checkpoint.id);
    assert.deepEqual(working.open_issues, ['Issue']);
    assert.deepEqual(working.next_actions, ['Next']);
    ok('MCP initializes, lists tools, preserves exact search provenance and supports a cross-account handoff');

    cli('grant', 'revoke', 'Reader', 'global');
    const hidden = db.prepare("SELECT id FROM conversations WHERE title = 'Chat Y'").get().id;
    const secret = searchMemory(db, author, 'secret', { project: 'Y' })[0].memory_id;
    const hiddenProject = projectByName(db, 'Y').id;
    const hiddenSegment = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').get(hidden).id;
    const [projects, visible, visibleHistory, visibleMemory, ...refused] = mcp('Reader', [
      ['list_projects', {}],
      ['list_conversations', {}],
      ['search_history', { query: phrase }],
      ['search_memory', { query: 'orchard' }],
      ['search_history', { query: phrase, project: 'Y' }],
      ['search_memory', { query: 'secret', project: hiddenProject }],
      ['get_project', { project: 'Y' }],
      ['get_project', { project: hiddenProject }],
      ['list_conversations', { project: 'Y' }],
      ['get_conversation', { conversation: hidden }],
      ['get_messages', { conversation: hidden }],
      ['get_messages', { segment: hiddenSegment }],
      ['get_messages', { segment: 'missing' }],
      ['get_messages', { conversation: target.conversation, segment: hiddenSegment }],
      ['get_memory', { memory_id: secret }],
      ['propose_memory', { project: 'Y', content: 'Denied' }],
      ['create_checkpoint', { project: 'Y', objective: 'Denied' }],
      ['get_checkpoint', { project: 'Y' }],
      ['get_checkpoint', { conversation: hidden }],
      ['resume_context', { project: 'Y' }],
      ['resume_context', { project: 'X', conversation: hidden }],
      ['append_segment', { conversation: hidden, provider: 'codex', native_id: 'denied' }],
      ['get_working_state', { project: 'Y' }],
      ['get_project', { project: 'Y', as: 'Author' }]
    ]);
    // Runs everywhere lists every project for runs; history stays limited to granted projects.
    assert.deepEqual(projects.items.map(p => [p.name, p.history, p.runs]), [['X', true, true], ['Y', false, true]]);
    assert.deepEqual(visible.items.map(c => c.id), [target.conversation]);
    assert.deepEqual(visibleHistory.items.map(item => item.message_id), [hit.message_id]);
    assert.ok(visibleMemory.items.length > 0);
    assert.ok(visibleMemory.items.every(item => item.project === 'X'));
    for (const denial of refused.slice(0, -1)) {
      assert.match(denial.error, /^Access denied or unknown (project|conversation|segment|memory)\.( 0 held conversations\.)?$/);
    }
    assert.match(refused.at(-1).error, /Unknown tool argument/);
    ok('MCP enforces the fixed account and denies project reads and writes without a grant');

    const insert = db.prepare(`
      INSERT INTO messages (id, segment_id, position, role, content, created_at)
      VALUES (?, ?, ?, 'user', ?, ?)
    `);
    for (let i = 1; i <= 101; i++) {
      insert.run('page-' + i, i === 101 ? linked.id : hit.segment_id, i, 'pagination ' + 'x'.repeat(9000),
        i === 101 ? '2026-11-02T12:00:00.000Z' : date);
    }
    require('../lib/hub/quarantine').release(db, target.conversation);
    const [pageFirst, pageLast, single, oversized, nextSearch, segmentPage] = mcp('Reader', [
      ['get_messages', { conversation: target.conversation }],
      ['get_messages', { conversation: target.conversation, limit: 100, offset: 2 }],
      ['get_messages', { conversation: target.conversation, limit: 1, offset: 1 }],
      ['get_messages', { conversation: target.conversation, limit: 101 }],
      ['search_history', { query: 'pagination', limit: 1, offset: 1 }],
      ['get_conversation', { conversation: target.conversation, limit: 1, offset: 1 }]
    ]);
    assert.equal(pageFirst.items.length, 20);
    assert.equal(pageFirst.total, 102);
    assert.equal(pageFirst.has_more, true);
    assert.equal(pageLast.has_more, false);
    assert.deepEqual([nextSearch.total, nextSearch.has_more], [null, true]);
    assert.equal(pageFirst.items[0].content, content);
    assert.equal(pageLast.items.length, 100);
    assert.equal(pageLast.items.at(-1).message_id, 'page-101');
    assert.equal(single.items[0].message_id, 'page-1');
    assert.equal(single.items[0].content.length, 8192);
    assert.match(oversized.error, /limit/);
    assert.equal(nextSearch.items.length, 1);
    assert.equal(segmentPage.segments.length, 1);
    const [continued] = mcp('Reader', [['get_conversation', { conversation: target.conversation }]]);
    assert.deepEqual(continued.segments.filter(s => ['chat-X', 'mcp-reader'].includes(s.native_id)).map(s =>
      [s.account_label, s.provider]), [['Author', 'claude'], ['Reader', 'codex']]);
    assert.equal(continued.segments.find(s => s.native_id === 'mcp-reader').id, linked.id);
    ok('MCP applies page offsets, default and maximum limits, and bounded archive text');
    require('./hub-migrations')(dir, ok);

    const group = path.join(config, 'projects', 'encoded-folder');
    const workspace = path.join(dir, 'workspace');
    const cwd = path.join(workspace, 'private', 'subfolder');
    const session = path.join(group, 'chat.jsonl');
    fs.mkdirSync(group, { recursive: true });
    const event = (uuid, rest = {}) => ({
      sessionId: 'local-session', uuid, cwd, timestamp: date, type: 'user',
      message: { role: 'user', content: 'capture fixture' }, ...rest
    });
    const line = value => JSON.stringify(value) + '\n';
    const first = line(event('u1'));
    const second = '  ' + line(event('a1', {
      parentUuid: 'u1', type: 'assistant', message: {
        role: 'assistant', model: 'synthetic-model', content: [
          { type: 'text', text: 'captured orchard' }, { type: 'thinking', thinking: 'private reasoning' },
          { type: 'tool_use', id: 'tool1', input: { value: 1 } }, { type: 'text', text: 'second block' }
        ]
      }
    })).trimEnd() + '  \r\n';
    fs.writeFileSync(session, first + second);
    const canary = line(event('canary', { sessionId: 'must-not-open' }));
    fs.writeFileSync(path.join(config, 'outside.jsonl'), canary);
    fs.writeFileSync(path.join(group, 'credential.jsonl'), canary);
    fs.writeFileSync(path.join(group, 'skip-me.jsonl'), canary);
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(config, 'outside.jsonl'), path.join(group, 'alias.jsonl'));
      fs.symlinkSync(config, path.join(config, 'projects', 'alias'));
    }

    const captureAccount = cli('account', 'add', 'claude-code', 'Capture').id;
    cli('grant', 'Capture', 'X');
    cli('grant', 'Capture', 'Y');
    cli('grant', 'Capture', 'global');
    const capture = (...args) => cli('history', 'capture', 'claude-code', '--as', 'Capture',
      '--exclude', 'encoded-folder/skip-*.jsonl', ...args);
    const loadedCapture = capture('--config-dir', config, '--map', workspace + '=X',
      '--map', path.join(workspace, 'private') + '=Y');
    assert.equal(loadedCapture.counts.conversation, 1);
    assert.equal(loadedCapture.counts.segment, 1);
    assert.equal(loadedCapture.counts.message, 2);
    assert.equal(loadedCapture.counts.skipped, process.platform === 'win32' ? 1 : 2);
    const storedRun = db.prepare('SELECT * FROM import_runs WHERE id = ?').get(loadedCapture.id);
    assert.equal(storedRun.format, 'claude-code');
    assert.deepEqual(JSON.parse(storedRun.problems), loadedCapture.problems);
    assert.equal(fs.readFileSync(session, 'utf8'), first + second);
    const captured = searchMessages(db, captureAccount, 'captured orchard', { project: 'Y' })[0];
    assert.equal(captured.provider, 'claude-code');
    assert.equal(captured.account_label, 'Capture');
    assert.equal(captured.native_conversation_id, 'local-session');
    assert.equal(captured.native_message_id, 'a1');
    assert.equal(captured.message_timestamp, date);
    const stored = db.prepare('SELECT * FROM messages WHERE id = ?').get(captured.message_id);
    assert.equal(stored.raw_json, second.slice(0, -2));
    assert.equal(stored.position, 1);
    assert.equal(stored.parent_native_id, 'u1');
    assert.equal(stored.role, 'assistant');
    assert.equal(stored.content, 'captured orchard\nsecond block');
    assert.equal(db.prepare('SELECT imported_from FROM conversation_segments WHERE id = ?').get(stored.segment_id).imported_from,
      fs.realpathSync(session));
    // Forgiving search may find other messages, but never the one in a project the reader can't see.
    assert.ok(!searchMessages(db, reader, 'captured orchard').some(r => r.message_id === captured.message_id));
    require('./hub-migrations').dropSync(db);
    db.exec(`
      DROP TRIGGER history_revoke;
      DROP TRIGGER history_conversation_segments_revision;
      ALTER TABLE messages DROP COLUMN parent_native_id;
      ALTER TABLE conversation_segments DROP COLUMN current_leaf_native_id;
      DROP TRIGGER project_files_delete;
      DROP TABLE project_files_fts;
      DROP TABLE project_files;
      DROP TABLE project_folders;
      DROP TABLE matches;
      DROP TABLE aliases;
      DROP TABLE messages_vocab;
      DROP TABLE memory_entries_vocab;
      DELETE FROM migrations WHERE version >= 3;
    `);
    assert.equal(cli('hub', 'status').schema_version, 12);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='trigger' AND name IN ('history_revoke', 'history_conversation_segments_revision')").get().n, 2);
    assert.equal(db.prepare('SELECT parent_native_id FROM messages WHERE id = ?').get(stored.id).parent_native_id, 'u1');
    assert.equal(db.prepare('SELECT current_leaf_native_id FROM conversation_segments WHERE id = ?')
      .get(stored.segment_id).current_leaf_native_id, null);
    const trust = require('../lib/hub/quarantine');
    assert.equal(trust.release(db, captured.conversation_id).released, 2);
    const noChange = capture();
    assert.equal(trust.preview(db, captured.conversation_id).messages.size, 0);
    assert.equal(noChange.counts.message, 0);
    assert.equal(noChange.counts.file, 1);
    assert.deepEqual(noChange.problems, loadedCapture.problems);
    ok('Claude Code capture preserves provenance, uses the longest project mapping and skips excluded and unsafe sources');

    const third = line(event('u2', { parentUuid: 'a1', message: {
      role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool1', content: 'result' }]
    } }));
    const fourth = Buffer.from(line(event('u3', { parentUuid: 'a1', isSidechain: true, message: { role: 'user', content: 'café' } })));
    const split = fourth.indexOf(0xc3) + 1;
    fs.appendFileSync(session, Buffer.concat([Buffer.from(third), fourth.subarray(0, split)]));
    assert.equal(capture().counts.message, 1);
    const state = db.prepare('SELECT * FROM capture_state WHERE account_id = ? AND path = ?')
      .get(captureAccount, fs.realpathSync(session));
    assert.equal(state.offset, Buffer.byteLength(first + second + third));
    assert.equal(state.size, state.offset);
    assert.equal(fs.statSync(session).size, state.size + split);
    assert.equal(capture().counts.message, 0);
    fs.appendFileSync(session, fourth.subarray(split));
    assert.equal(capture().counts.message, 1);
    const capturedSidechain = searchMessages(db, captureAccount, 'café')[0];
    assert.equal(capturedSidechain.native_message_id, 'u3');
    assert.equal(JSON.parse(db.prepare('SELECT raw_json FROM messages WHERE id = ?').get(capturedSidechain.message_id).raw_json).isSidechain, true);
    assert.equal(db.prepare('SELECT current_leaf_native_id FROM conversation_segments WHERE id = ?').get(stored.segment_id).current_leaf_native_id, null);

    fs.writeFileSync(session, first + line(event('after-truncate')));
    assert.equal(capture().counts.message, 1);
    const replacement = path.join(group, 'replacement.tmp');
    fs.writeFileSync(replacement, first + line(event('after-replace')));
    fs.renameSync(replacement, session);
    assert.equal(capture().counts.message, 1);
    assert.equal(capture().counts.message, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages WHERE segment_id = ?').get(stored.segment_id).n, 6);

    fs.writeFileSync(path.join(group, 'next.jsonl'), line(event('next', { sessionId: 'another-session' })));
    fs.writeFileSync(path.join(group, 'global.jsonl'), line(event('global', {
      sessionId: 'global-session', cwd: workspace + '-unmapped'
    })));
    assert.equal(capture().counts.message, 2);
    const projectOf = db.prepare(`
      SELECT c.project_id FROM conversations c JOIN conversation_segments s ON s.conversation_id = c.id
      WHERE s.provider_account_id = ? AND s.native_id = ?
    `);
    assert.equal(projectOf.get(captureAccount, 'another-session').project_id, projectByName(db, 'Y').id);
    assert.equal(projectOf.get(captureAccount, 'global-session').project_id, null);
    ok('Claude Code capture resumes by byte offset, dedupes truncation and replacement, and reuses saved mappings');

    // After /compact, Claude Code starts a new parent chain; the active view must still return the whole log.
    fs.writeFileSync(path.join(group, 'compacted.jsonl'), [
      event('c1', { sessionId: 'compacted', message: { role: 'user', content: 'before compaction' } }),
      event('c2', { sessionId: 'compacted', parentUuid: 'c1', type: 'assistant', message: { role: 'assistant', content: 'early answer' } }),
      event('c3', { sessionId: 'compacted', parentUuid: null, isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } }),
      event('c4', { sessionId: 'compacted', parentUuid: 'c3', type: 'assistant', message: { role: 'assistant', content: 'after compaction' } })
    ].map(line).join(''));
    assert.equal(capture().counts.message, 4);
    const compacted = db.prepare("SELECT id, current_leaf_native_id FROM conversation_segments WHERE native_id = 'compacted'").get();
    assert.equal(compacted.current_leaf_native_id, null);
    require('../lib/hub/quarantine').release(db, db.prepare('SELECT conversation_id FROM conversation_segments WHERE id = ?').get(compacted.id).conversation_id);
    const [compactedActive] = mcp('Capture', [['get_messages', { segment: compacted.id, view: 'active' }]]);
    assert.deepEqual(compactedActive.items.map(item => item.native_message_id), ['c1', 'c2', 'c3', 'c4']);
    assert.equal(compactedActive.active_path_unavailable, true);
    ok('Claude Code sessions read as a log: the active view keeps messages from before a /compact');

    const codexHome = env.CODEX_HOME;
    const rolloutDir = path.join(codexHome, 'sessions', '2026', '11', '01');
    fs.mkdirSync(rolloutDir, { recursive: true });
    const name = 'rollout-2026-11-01T12-00-00-12345678-1234-1234-1234-123456789abc.jsonl';
    const rollout = path.join(rolloutDir, name);
    const codexEvent = (type, ordinal, payload) => ({ type, ordinal, timestamp: date, payload });
    const response = (ordinal, payload) => codexEvent('response_item', ordinal, payload);
    const chat = (ordinal, role, text) => response(ordinal, {
      type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }]
    });
    const codexPrefix = [
      codexEvent('session_meta', 0, { id: 'codex-local', cwd, model: 'initial', instructions: 'metadata canary' }),
      chat(1, 'system', 'system canary'),
      chat(2, 'developer', 'developer canary'),
      chat(3, 'user', '<environment_context>\nenvironment canary\n</environment_context>'),
      chat(4, 'user', '# AGENTS.md instructions for fixture\ninstructions canary'),
      chat(5, 'user', 'apple meadow'),
      codexEvent('event_msg', 6, { type: 'user_message', message: 'duplicate canary' }),
      codexEvent('turn_context', 7, { model: 'next-model' }),
      codexEvent('session_meta', 7, { id: 'codex-parent', cwd: dir }),
      response(7, { type: 'ghost_snapshot' }),
      response(8, { type: 'function_call', name: 'synthetic_tool', call_id: 'call-1', arguments: 'argument canary' })
    ].map(line).join('');
    fs.writeFileSync(rollout, codexPrefix);
    const outside = path.join(codexHome, 'outside.jsonl');
    fs.writeFileSync(outside, codexPrefix.replace('codex-local', 'outside-session'));
    fs.copyFileSync(outside, path.join(codexHome, name));
    for (const file of ['auth.json', 'config.toml', 'state.sqlite']) fs.copyFileSync(outside, path.join(codexHome, file));
    if (process.platform !== 'win32') {
      fs.symlinkSync(outside, path.join(rolloutDir, name.replace('abc', 'def')));
      fs.linkSync(outside, path.join(rolloutDir, name.replace('abc', 'eee')));
      fs.symlinkSync(codexHome, path.join(codexHome, 'sessions', '2025'));
    }
    const captureCodex = (...args) => cli('history', 'capture', 'codex', '--as', 'Reader', ...args);
    const wrongProvider = command('history', 'capture', 'codex', '--as', 'Capture');
    assert.equal(wrongProvider.status, 2);
    assert.match(wrongProvider.stderr, /Capture requires a codex account/);
    const deniedMapping = command('history', 'capture', 'codex', '--as', 'Reader', '--map', workspace + '=Y');
    assert.equal(deniedMapping.status, 2);
    assert.match(deniedMapping.stderr, /Access denied/);
    const deniedGlobal = captureCodex();
    assert.equal(deniedGlobal.counts.message, 0);
    assert.ok(deniedGlobal.problems.some(problem => /Access denied.*global/i.test(problem.message ?? '')));
    const codexInitial = captureCodex('--config-dir', codexHome, '--map', workspace + '=X');
    assert.equal(codexInitial.counts.message, 2);
    assert.equal(codexInitial.counts.file, 1);
    assert.equal(codexInitial.counts.skipped, process.platform === 'win32' ? 0 : 2);
    assert.equal(fs.readFileSync(rollout, 'utf8'), codexPrefix);
    assert.equal(captureCodex().counts.message, 0);

    const outputRaw = '  ' + JSON.stringify(response(9, {
      type: 'function_call_output', call_id: 'call-1', output: 'output canary'
    })) + ' ';
    const answer = Buffer.from(line(chat(10, 'assistant', 'apple café')));
    const codexSplit = answer.indexOf(Buffer.from('é')) + 1;
    fs.appendFileSync(rollout, outputRaw + '\r\n');
    fs.appendFileSync(rollout, answer.subarray(0, codexSplit));
    assert.equal(captureCodex().counts.message, 1);
    fs.appendFileSync(rollout, answer.subarray(codexSplit));
    cli('grant', 'revoke', 'Reader', 'X');
    assert.equal(captureCodex().counts.message, 0);
    cli('grant', 'Reader', 'X');
    assert.equal(captureCodex().counts.message, 1);
    assert.equal(projectOf.get(reader, 'codex-local').project_id, projectByName(db, 'X').id);
    const codexMessages = db.prepare(`
      SELECT m.native_id, role, content, model, raw_json, m.created_at FROM messages m
      JOIN conversation_segments s ON s.id = m.segment_id WHERE s.native_id = 'codex-local' ORDER BY position
    `).all();
    assert.deepEqual(codexMessages.map(row => [row.native_id, row.role, row.content, row.model]), [
      ['codex-local:5', 'user', 'apple meadow', 'initial'],
      ['codex-local:8', 'assistant', '[Tool call: synthetic_tool]', 'next-model'],
      ['codex-local:9', 'tool', '[Tool output: synthetic_tool]', 'next-model'],
      ['codex-local:10', 'assistant', 'apple café', 'next-model']
    ]);
    assert.equal(codexMessages[2].raw_json, outputRaw);
    assert.equal(codexMessages[3].created_at, date);
    assert.equal(searchMessages(db, reader, 'apple', { project: 'X', provider: 'codex' }).length, 2);
    assert.equal(searchMessages(db, reader, 'canary', { provider: 'codex' }).length, 0);

    fs.truncateSync(rollout, Buffer.byteLength(codexPrefix));
    assert.equal(captureCodex().counts.message, 0);
    const codexReplacement = rollout + '.codexReplacement';
    fs.writeFileSync(codexReplacement, codexPrefix + outputRaw + '\n' + answer.toString() +
      line(chat(undefined, 'assistant', 'legacy ordinal')) + line(codexEvent('unknown', 12, {})) + '{bad json}\n');
    fs.renameSync(codexReplacement, rollout);
    const replay = captureCodex();
    assert.equal(replay.counts.message, 1);
    assert.ok(replay.problems.some(problem => problem.code === 'unsupported_event'));
    assert.ok(replay.problems.some(problem => problem.code === 'invalid_event'));
    assert.equal(captureCodex().counts.message, 0);
    assert.equal(replay.problems.filter(problem => problem.code?.startsWith('unsupported')).length, 1);

    const parts = (...texts) => ({ type: 'message', role: 'user', content: texts.map(text => ({ type: 'input_text', text })) });
    fs.appendFileSync(rollout, [
      response(13, parts('<environment_context>\ncanary\n</environment_context>', 'pear orchard')),
      response(14, parts('# AGENTS.md instructions\n\n<INSTRUCTIONS>\ncanary')),
      response(15, parts('<user_shell_command>\ncanary')),
      response(16, parts('<instructions>typed by the user</instructions>'))
    ].map(line).join(''));
    assert.equal(captureCodex().counts.message, 2);
    assert.equal(searchMessages(db, reader, 'pear', { provider: 'codex' }).length, 1);
    const archivedCodex = db.prepare('SELECT raw_json FROM messages WHERE native_id = ?');
    assert.equal(archivedCodex.get('codex-local:13').raw_json, null);
    assert.equal(archivedCodex.get('codex-local:16').raw_json,
      JSON.stringify(response(16, parts('<instructions>typed by the user</instructions>'))));
    assert.equal(searchMessages(db, reader, 'canary', { provider: 'codex' }).length, 0);
    ok('Codex capture filters context, preserves tool data, and resumes synthetic rollouts with grants');

    const globalConversation = db.prepare("SELECT conversation_id FROM conversation_segments WHERE native_id = 'global-session'").get().conversation_id;
    const globalMemory = db.prepare("SELECT id FROM memory_entries WHERE scope = 'global'").get().id;
    const globalCalls = [
      ['get_conversation', { conversation: globalConversation }],
      ['get_messages', { conversation: globalConversation }],
      ['get_memory', { memory_id: globalMemory }],
      ['search_history', { query: 'fixture' }],
      ['search_memory', { query: 'orchard' }]
    ];
    const blockedGlobal = mcp('Reader', globalCalls);
    assert.ok(blockedGlobal.slice(0, 3).every(item => item.error?.startsWith('Access denied')));
    assert.deepEqual(blockedGlobal[3].items, []);
    assert.ok(blockedGlobal[4].items.every(item => item.scope !== 'global'));
    cli('grant', 'Reader', 'global');
    require('../lib/hub/quarantine').release(db, globalConversation);
    const allowedGlobal = mcp('Reader', globalCalls);
    assert.deepEqual(allowedGlobal.slice(0, 3).map(item => item.error), [undefined, undefined, undefined]);
    assert.equal(allowedGlobal[3].items[0].conversation_id, globalConversation);
    assert.ok(allowedGlobal[4].items.some(item => item.memory_id === globalMemory));
    assert.deepEqual(cli('grant', 'revoke', 'Reader', 'global'), { revoked: true });
    assert.deepEqual(cli('grant', 'revoke', 'Reader', 'X'), { revoked: true });
    assert.ok(mcp('Reader', [['get_project', { project: 'X' }]])[0].error);
    cli('grant', 'Reader', 'X');
    ok('MCP requires the global grant for project-less history and global memory, and honors revocation');

    const branchRecords = [
      conversation('Fork', 'x'), { ...segment('Fork'), current_leaf_native_id: 'edit' },
      { ...message('Fork', 'branch root\u0000after NUL'), id: 'root', native_id: 'root' },
      { ...message('Fork', 'original prompt'), id: 'original', native_id: 'original', parent_native_id: 'root', position: 1 },
      { ...message('Fork', 'edited prompt'), id: 'edit', native_id: 'edit', parent_native_id: 'root', position: 2 },
      record('attachment', 'empty', { message_id: 'edit', name: 'empty.txt', content_base64: '' }),
      memory('fork', { scope: 'conversation', conversation_id: 'cFork', source_message_id: 'edit', content: 'fork evidence' })
    ];
    const canonicalPrefix = [prefix[0], prefix[1]];
    write([...canonicalPrefix, ...branchRecords]);
    assert.equal(cli('history', 'import', file, '--as', 'Reader').status, 'completed');
    const fork = db.prepare("SELECT id FROM conversations WHERE title = 'Chat Fork'").get().id;
    require('../lib/hub/quarantine').release(db, fork);
    const forkSegment = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').get(fork).id;
    const [all, active, activePage, activeResume, allResume] = mcp('Reader', [
      ['get_messages', { conversation: fork }],
      ['get_messages', { segment: forkSegment, view: 'active' }],
      ['get_messages', { segment: forkSegment, view: 'active', limit: 1, offset: 1 }],
      ['resume_context', { project: 'X', conversation: fork, view: 'active' }],
      ['resume_context', { project: 'X', conversation: fork, view: 'all' }]
    ]);
    const nativeIds = items => items.map(item => item.native_message_id);
    assert.equal(all.message_view, 'all');
    assert.equal(active.message_view, 'active');
    assert.ok([all, active, activePage, activeResume, allResume].every(item => item.has_branches));
    assert.deepEqual(nativeIds(all.items), ['root', 'original', 'edit']);
    assert.deepEqual(nativeIds(active.items), ['root', 'edit']);
    assert.equal(active.items[0].content, 'branch root\u0000after NUL');
    assert.deepEqual(nativeIds(activePage.items), ['edit']);
    assert.deepEqual(nativeIds(activeResume.reference_material.messages), ['root', 'edit']);
    assert.deepEqual(nativeIds(allResume.reference_material.messages), ['root', 'original', 'edit']);
    assert.equal(active.items.at(-1).parent_native_id, 'root');
    db.prepare('UPDATE conversation_segments SET current_leaf_native_id = NULL WHERE id = ?').run(forkSegment);
    assert.equal(require('../lib/hub/quarantine').preview(db, fork).messages.size, 0);
    const [unknownPath] = mcp('Reader', [['get_messages', { segment: forkSegment, view: 'active' }]]);
    assert.equal(unknownPath.active_path_unavailable, true);
    assert.equal(unknownPath.has_branches, true);
    assert.deepEqual(nativeIds(unknownPath.items), ['root', 'original', 'edit']);
    db.prepare("UPDATE conversation_segments SET current_leaf_native_id = 'not-in-export' WHERE id = ?").run(forkSegment);
    assert.equal(require('../lib/hub/quarantine').preview(db, fork).messages.size, 0);
    const [badLeaf, badLeafResume] = mcp('Reader', [
      ['get_messages', { segment: forkSegment, view: 'active' }],
      ['resume_context', { project: 'X', conversation: fork, view: 'active' }]
    ]);
    assert.equal(badLeaf.active_path_unavailable, true);
    assert.deepEqual(nativeIds(badLeaf.items), ['root', 'original', 'edit']);
    assert.deepEqual(nativeIds(badLeafResume.reference_material.messages), ['root', 'original', 'edit']);
    // Reimport can refresh a provider's current leaf without duplicating messages.
    assert.equal(cli('history', 'import', file, '--as', 'Reader').counts.message, 0);
    assert.equal(db.prepare('SELECT current_leaf_native_id FROM conversation_segments WHERE id = ?').get(forkSegment).current_leaf_native_id, 'edit');
    ok('branched history exposes all messages and the active path in MCP and resume');

    const pending = db.prepare("SELECT id FROM memory_entries WHERE content = 'excluded pending'").get().id;
    assert.deepEqual(cli('memory', 'verify', pending), { id: pending, status: 'verified' });
    assert.equal(command('memory', 'reject', pending).status, 2);
    assert.deepEqual(cli('memory', 'reject', proposal.id), { id: proposal.id, status: 'rejected' });
    const correction = cli('memory', 'correct', pending, 'corrected fact');
    assert.equal(correction.supersedes_id, pending);
    assert.equal(correction.status, 'verified');
    assert.equal(db.prepare('SELECT status FROM memory_entries WHERE id = ?').get(pending).status, 'rejected');
    assert.deepEqual(cli('memory', 'delete', proposal.id), { deleted: true });
    assert.equal(db.prepare('SELECT id FROM memory_entries WHERE id = ?').get(proposal.id), undefined);
    ok('owner memory commands verify, reject, correct and delete entries');

    const restoreDir = path.join(dir, 'restored-hub');
    const exportedFile = path.join(dir, 'snapshot.jsonl');
    assert.deepEqual(cli('hub', 'export', exportedFile), { exported: true });
    assert.equal(command('hub', 'export', exportedFile).status, 2);
    if (process.platform !== 'win32') assert.equal(fs.statSync(exportedFile).mode & 0o777, 0o600);
    const restore = spawnSync(process.execPath, [...sqliteArgs, path.join(__dirname, '../bin/spar.js'),
      'history', 'import', exportedFile], { env: { ...env, SPAR_HUB_DIR: restoreDir }, encoding: 'utf8', timeout: 10000 });
    assert.equal(restore.status, 0, restore.stdout + restore.stderr);
    const restored = openHub(restoreDir);
    try {
      for (const table of ['provider_accounts', 'projects', 'conversations', 'conversation_segments', 'messages',
        'attachments', 'memory_entries', 'checkpoints', 'access_grants']) {
        const extra = ['messages', 'memory_entries'].includes(table) ? ', hex(content) AS content_bytes' : '';
        const sql = `SELECT *${extra} FROM ${table} ORDER BY ${table === 'access_grants' ? 'provider_account_id, project_id' : 'id'}`;
        assert.deepEqual(restored.prepare(sql).all(), db.prepare(sql).all(), table);
      }
    } finally {
      restored.close();
    }
    ok('hub canonical export and owner import round-trip the full data and references');

    const ftsCount = (table, query) => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH ?`).get(query).n;
    const edited = active.items.at(-1).message_id;
    const sourced = db.prepare('SELECT id FROM memory_entries WHERE source_message_id = ?').get(edited).id;
    db.prepare("UPDATE messages SET content = 'messageindexcanary' WHERE id = ?").run(edited);
    db.prepare("UPDATE memory_entries SET content = 'memoryindexcanary' WHERE id = ?").run(sourced);
    assert.equal(ftsCount('messages_fts', '"edited prompt"'), 0);
    assert.equal(ftsCount('memory_entries_fts', '"fork evidence"'), 0);
    assert.equal(ftsCount('messages_fts', 'messageindexcanary'), 1);
    assert.equal(ftsCount('memory_entries_fts', 'memoryindexcanary'), 1);
    for (const table of ['messages_fts', 'memory_entries_fts']) db.exec(`INSERT INTO ${table}(${table}) VALUES ('delete-all')`);
    assert.equal(ftsCount('messages_fts', 'messageindexcanary'), 0);
    assert.equal(ftsCount('memory_entries_fts', 'memoryindexcanary'), 0);
    assert.deepEqual(cli('hub', 'rebuild-index'), { rebuilt: true });
    assert.equal(ftsCount('messages_fts', 'messageindexcanary'), 1);
    assert.equal(ftsCount('memory_entries_fts', 'memoryindexcanary'), 1);

    assert.deepEqual(cli('history', 'delete', '--conversation', fork), { deleted: true });
    for (const [table, id] of [['conversations', fork], ['conversation_segments', forkSegment], ['messages', edited]]) {
      assert.equal(db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id), undefined);
    }
    assert.equal(db.prepare('SELECT 1 FROM attachments WHERE message_id = ?').get(edited), undefined);
    const { scope, conversation_id, source_message_id } = db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(sourced);
    assert.deepEqual({ scope, conversation_id, source_message_id }, { scope: 'conversation', conversation_id: null, source_message_id: null });
    assert.equal(ftsCount('messages_fts', 'messageindexcanary'), 0);
    cli('memory', 'delete', sourced);
    assert.equal(ftsCount('memory_entries_fts', 'memoryindexcanary'), 0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    ok('FTS tracks message and memory updates and deletes, and the rebuild repairs both indexes');

    const writerInputs = ['ConcurrentOne', 'ConcurrentTwo'].map(name => {
      const input = path.join(dir, name + '.jsonl');
      write([...canonicalPrefix, conversation(name, 'x'), segment(name), message(name, name)]);
      fs.copyFileSync(file, input);
      return input;
    });
    const concurrent = spawnSync(process.execPath, [...sqliteArgs, '-e', `
      const { spawn } = require('node:child_process');
      const [cli, first, second] = process.argv.slice(1);
      for (const args of [
        ['history', 'import', first, '--as', 'Reader'],
        ['history', 'import', second, '--as', 'Reader'],
        ['checkpoint', 'save', '--as', 'Reader', '--project', 'X', '--objective', 'Concurrent checkpoint']
      ]) {
        const child = spawn(process.execPath, [...process.execArgv.filter(x => x === '--experimental-sqlite'), cli, ...args],
          { stdio: ['ignore', 'inherit', 'inherit'] });
        child.on('exit', code => { if (code !== 0) process.exitCode = 1; });
        child.on('error', error => { console.error(error); process.exitCode = 1; });
      }
    `, path.join(__dirname, '../bin/spar.js'), ...writerInputs], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(concurrent.status, 0, concurrent.error?.message || concurrent.stderr + concurrent.stdout);
    assert.equal(concurrent.stderr, '');
    assert.doesNotMatch(concurrent.stdout, /SQLITE_BUSY|database is locked/i);
    const results = concurrent.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(results.filter(result => result.status === 'completed' && result.counts.message === 1).length, 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE content IN ('ConcurrentOne', 'ConcurrentTwo')").get().n, 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM checkpoints WHERE objective = 'Concurrent checkpoint'").get().n, 1);
    ok('concurrent Node processes import two conversations and save a checkpoint to the same hub');

    require('./hub-files')({ db, cli, command, mcp, ok });
    require('./hub-search')(db, cli, mcp, reader, date, ok, dir);

    const newest = '2026-03-04T12:34:56.789Z';
    const datesFile = path.join(dir, 'account-dates.jsonl');
    fs.writeFileSync(datesFile, [
      { type: 'account', id: 'a', provider: 'chatgpt', label: 'Amber' },
      { type: 'account', id: 'b', provider: 'claude', label: 'Birch' },
      { type: 'account', id: 'c', provider: 'gemini', label: 'Cedar' },
      { type: 'conversation', id: 'shared', updated_at: newest },
      { type: 'segment', id: 'one', conversation_id: 'shared', provider_account_id: 'a', native_id: 'one' },
      { type: 'segment', id: 'two', conversation_id: 'shared', provider_account_id: 'b', native_id: 'two' },
      { type: 'conversation', id: 'older', updated_at: '2026-01-02T00:00:00.000Z' },
      { type: 'segment', id: 'three', conversation_id: 'older', provider_account_id: 'a', native_id: 'three' }
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    assert.equal(importCanonical(db, datesFile).status, 'completed');
    const dates = new Map(cli('account', 'list').accounts.map(a => [a.label, a.latest_conversation_updated_at]));
    assert.deepEqual(['Amber', 'Birch', 'Cedar'].map(label => [label, dates.get(label)]),
      [['Amber', newest], ['Birch', newest], ['Cedar', null]]);
    ok('account list reports the latest imported conversation for each segment owner');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
