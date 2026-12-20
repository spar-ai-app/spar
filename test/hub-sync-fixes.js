'use strict';

// Regression cases for the round-3 review of hub sync. Each case uses its own
// shared folder and hubs, and every case runs even if an earlier one fails.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID, hkdfSync, createCipheriv, createHash } = require('node:crypto');
const { openHub, transaction, addAccount, addProject } = require('../lib/hub/store');
const sync = require('../lib/hub/sync');
const data = require('../lib/hub/sync-data');

module.exports = function testSyncFixes(ok) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-sync-fixes-'));
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) };
  const tick = (db, options) => sync.syncIfEnabled(db, keystore, options);
  const date = '2026-12-05T00:00:00.000Z';
  const column = (db, sql) => db.prepare(sql).all().map(row => Object.values(row)[0]);
  const peerOf = (state, db) => state.peers.find(row => row.device === sync.config(db).device);
  let groups = 0;

  function group() {
    const dir = path.join(temp, `group-${++groups}`);
    const shared = path.join(dir, 'shared');
    fs.mkdirSync(shared, { recursive: true });
    const hubs = [];
    return {
      shared,
      root: path.join(fs.realpathSync.native(shared), 'spar-sync', 'v2'),
      hub(name) { const db = openHub(path.join(dir, name)); hubs.push(db); return db; },
      init: db => sync.init(db, shared, { keystore, recovery: true }),
      join: (db, owner) => sync.configure(db, shared, { group: sync.config(owner).group_id,
        key: keys.get(sync.config(owner).device), keystore }),
      close: () => { for (const db of hubs) db.close(); }
    };
  }

  function history(db, { session = 'session-1', count = 1, content = () => 'Hello' } = {}) {
    const account = db.prepare("SELECT id FROM provider_accounts WHERE label = 'Owner'").get()?.id ??
      addAccount(db, 'codex', 'Owner', date);
    const project = db.prepare("SELECT id FROM projects WHERE name = 'Orchard'").get()?.id ??
      addProject(db, 'Orchard', 'Start', date);
    const conversation = randomUUID();
    const segment = randomUUID();
    transaction(db, () => {
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(conversation, project, 'Session', date, date);
      db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(segment, conversation, account, session, null, null, date, null);
      const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (let index = 0; index < count; index++) {
        insert.run(randomUUID(), segment, `message-${index}`, index, 'user', content(index), null, date, null, null);
      }
    });
    return { account, project, conversation, segment };
  }

  function forge(key, header, changes) {
    const aad = Buffer.from(JSON.stringify(header));
    const nonce = randomBytes(12);
    const batchKey = hkdfSync('sha256', key, nonce, Buffer.concat([Buffer.from('spar-sync-v2'), aad]), 32);
    const cipher = createCipheriv('aes-256-gcm', batchKey, nonce);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(changes)), cipher.final()]);
    return Buffer.concat([aad, Buffer.from('\n'), nonce, cipher.getAuthTag(), encrypted]);
  }

  const cases = [
    ['wire copies never replace a machine\'s original text, prose keeps markup and paths, identity fields stay intact', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const c = g.hub('c');
        const credential = 'sk-abcdefghijklmnopqrstuvwxyz0123';
        const original = `Run /usr/bin/x, close </div>, call "/api/v1/users", type /help and use ${credential}`;
        for (const db of [a, b]) {
          history(db, { session: '/var/sessions/1', content: () => original });
          db.prepare('UPDATE projects SET instructions = ?').run(original);
        }
        g.init(a);
        g.join(b, a);
        for (const db of [a, b, a, b]) tick(db);
        for (const db of [a, b]) {
          assert.deepEqual(column(db, 'SELECT content FROM messages'), [original]);
          assert.deepEqual(column(db, 'SELECT instructions FROM projects'), [original]);
          assert.equal(column(db, 'SELECT count(*) FROM conversations')[0], 1);
        }
        g.join(c, a);
        tick(c);
        const wire = original.replace(credential, '[redacted]');
        assert.deepEqual(column(c, 'SELECT content FROM messages'), [wire]);
        assert.deepEqual(column(c, 'SELECT instructions FROM projects'), [wire]);
        assert.deepEqual(column(c, 'SELECT native_id FROM conversation_segments'), ['/var/sessions/1']);
        assert.deepEqual(column(c, 'SELECT native_id FROM messages'), ['message-0']);
      } finally { g.close(); }
    }],

    ['match artifacts created before sync stay on the source hub', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const { segment } = history(a);
        a.prepare("UPDATE conversation_segments SET imported_from = 'spar-match' WHERE id = ?").run(segment);
        a.prepare("UPDATE messages SET native_id = 'artifact:legacy', content = 'Private file copy' WHERE segment_id = ?").run(segment);
        g.init(a);
        tick(a);
        g.join(b, a);
        tick(b);
        assert.deepEqual(column(a, 'SELECT content FROM messages'), ['Private file copy']);
        assert.deepEqual(column(b, 'SELECT content FROM messages'), []);
      } finally { g.close(); }
    }],

    ['a hub larger than the file limit publishes its snapshot as several batches, and compact keeps publishing', () => {
      const g = group();
      try {
        sync.limits.file = 64 * 1024;
        sync.limits.bytes = 16 * 1024;
        const a = g.hub('a');
        const b = g.hub('b');
        history(a, { count: 300, content: index => `${index} ${randomBytes(600).toString('hex')}` });
        g.init(a);
        tick(a);
        const files = () => {
          const settings = sync.config(a);
          const folder = path.join(g.root, settings.device, String(settings.epoch));
          return fs.readdirSync(folder).filter(name => name.endsWith('.bin')).map(name => path.join(folder, name));
        };
        assert.ok(files().length > 1);
        for (const file of files()) assert.ok(fs.statSync(file).size <= sync.limits.file);
        g.join(b, a);
        tick(b);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 300);
        sync.compact(a);
        tick(a);
        assert.equal(sync.config(a).epoch, 2);
        assert.ok(files().length > 1);
        history(a, { session: 'session-2', content: () => 'After compaction' });
        tick(a);
        const state = peerOf(tick(b), a);
        assert.equal(state.epoch, 2);
        assert.equal(state.failures, 0);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 301);
      } finally { g.close(); }
    }],

    ['large snapshots apply in bounded transactions, an interrupted tick keeps its progress and a time budget stops early', () => {
      const g = group();
      const apply = data.apply;
      const chunkMs = sync.timing.chunkMs;
      try {
        // Keep the 50-row limit and the explicit tick deadline independent of disk speed.
        sync.timing.chunkMs = Infinity;
        sync.limits.changes = 50;
        const a = g.hub('a');
        const b = g.hub('b');
        const c = g.hub('c');
        history(a, { count: 400, content: index => `message ${index}` });
        g.init(a);
        tick(a);
        g.join(b, a);
        const sizes = [];
        const sender = sync.config(a).device;
        const progress = b.prepare('SELECT seq FROM sync_peers WHERE device = ?');
        let split = false;
        data.apply = (db, device, changes, maps, check, prepared, limit) => {
          if (split) throw new Error('simulated worker kill');
          sizes.push(changes.length);
          // Exhaust the row budget inside batch three, then interrupt its next transaction.
          const budget = progress.get(sender)?.seq === 2 ? 7 : limit;
          const complete = apply(db, device, changes, maps, check, prepared, budget);
          split = complete === false;
          return complete;
        };
        try { tick(b); } finally { data.apply = apply; }
        assert.equal(peerOf(sync.status(b), a)?.seq, 2, 'the interrupted tick kept its finished batches');
        assert.ok(column(b, 'SELECT count(*) FROM messages')[0] > 0);
        assert.ok(split, 'apply returned false before interruption');
        const cursor = b.prepare('SELECT value FROM sync_settings WHERE key = ?').get('receive:' + sender);
        assert.equal(JSON.parse(cursor?.value ?? 'null')?.offset, 7, 'saved seven changes inside batch three');
        assert.ok(Math.max(...sizes) <= 50);
        tick(b);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 400);
        assert.equal(peerOf(sync.status(b), a).failures, 0);
        // Only the sender under test should consume this tick's budget.
        fs.renameSync(path.join(g.root, sync.config(b).device), path.join(g.root, '.other-peer'));
        g.join(c, a);
        const early = tick(c, { deadline: 0 });
        assert.equal(peerOf(early, a).seq, 1);
        assert.match(early.waiting, /time budget/);
        tick(c);
        assert.equal(column(c, 'SELECT count(*) FROM messages')[0], 400);
      } finally {
        data.apply = apply;
        sync.timing.chunkMs = chunkMs;
        g.close();
      }
    }],

    ['legacy journal files and incoming tree deletes apply over multiple short transactions', () => {
      const g = group();
      const apply = data.apply;
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const source = history(a, { count: 450 });
        const identity = data.hash(a.prepare('SELECT identity FROM sync_identity_conversations WHERE id = ?')
          .get(source.conversation).identity);
        g.init(a);
        g.join(b, a);
        tick(a);
        const settings = sync.config(a);
        const key = keys.get(settings.device);
        const folder = path.join(g.root, settings.device, '1');
        const first = { ...settings, head: null };
        const combined = [];
        let head = null;
        for (let seq = 1; seq <= settings.seq; seq++) {
          const file = path.join(folder, seq + '.bin');
          const bytes = fs.readFileSync(file);
          combined.push(...sync.unseal(key, { ...settings, head }, seq, bytes).changes);
          head = createHash('sha256').update(bytes).digest('hex');
          fs.unlinkSync(file);
        }
        const bytes = sync.seal(key, first, 1, combined);
        fs.writeFileSync(path.join(folder, '1.bin'), bytes);
        const sizes = [];
        const partials = [];
        data.apply = (db, device, changes, ...rest) => {
          sizes.push(changes.length);
          const complete = apply(db, device, changes, ...rest);
          if (!complete) partials.push(column(db, 'SELECT count(*) FROM messages')[0]);
          return complete;
        };
        tick(b);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 450);
        assert.ok(sizes.length >= 3);
        assert.ok(Math.max(...sizes) <= 200);
        head = createHash('sha256').update(bytes).digest('hex');
        fs.writeFileSync(path.join(folder, '2.bin'), sync.seal(key, { ...settings, head }, 2,
          [{ entity: 'conversations', identity, clock: 2, device: settings.device, origin: settings.device, row: null }]));
        tick(b);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 0);
        // How many rows fit in one short transaction depends on the machine, so check the shape, not exact counts.
        assert.ok(partials.length >= 1, 'the tree delete took more than one transaction');
        assert.ok(partials.every(n => n >= 0 && n < 450), JSON.stringify(partials));
        assert.equal(peerOf(sync.status(b), a).seq, 2);
      } finally {
        data.apply = apply;
        g.close();
      }
    }],

    ['capture writes during the identity lookup for a large incoming snapshot', () => {
      const g = group();
      try {
        sync.limits.changes = 50;
        const a = g.hub('a');
        const b = g.hub('b');
        const writer = openHub(sync.dbFolder(b));
        try {
          const account = addAccount(writer, 'claude-code', 'Capture');
          require('../lib/hub/store').grant(writer, account, null);
          const source = path.join(temp, 'capture-source');
          const projects = path.join(source, 'projects', 'fixture');
          fs.mkdirSync(projects, { recursive: true });
          fs.writeFileSync(path.join(projects, 'chat.jsonl'), JSON.stringify({
            sessionId: 'local-session', uuid: 'local-message', message: { role: 'user', content: 'Captured locally' }
          }) + '\n');
          history(a, { count: 400 });
          g.init(a);
          tick(a);
          g.join(b, a);
          writer.exec('PRAGMA busy_timeout = 0');
          const prepare = b.prepare.bind(b);
          let capture;
          let captureError;
          b.prepare = sql => {
            if (!capture && !captureError && sql.includes('FROM sync_identity_messages')) {
              try {
                capture = require('../lib/hub/capture').captureClaudeCode(writer, { id: account, provider: 'claude-code' }, { 'config-dir': source });
              } catch (error) { captureError = error; }
            }
            return prepare(sql);
          };
          try { tick(b); } finally { b.prepare = prepare; }
          assert.ifError(captureError);
          assert.equal(capture?.counts.message, 1);
          tick(b);
          assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 401);
        } finally { writer.close(); }
      } finally { g.close(); }
    }],

    ['restore skips damaged device folders, explains a wrong code and refuses newer-schema snapshots clearly', () => {
      const g = group();
      try {
        const a = g.hub('a');
        history(a);
        const { recovery_code: code } = g.init(a);
        tick(a);
        const stray = path.join(g.root, '0'.repeat(32), '1');
        fs.mkdirSync(stray, { recursive: true });
        fs.writeFileSync(path.join(stray, '1.bin'), Buffer.concat([Buffer.from('{"schema":2}\n'), randomBytes(200)]));
        const restored = g.hub('restored');
        assert.ok(sync.restore(restored, g.shared, code, { keystore }).device_id);
        const wrong = `spar-recovery-v2.${sync.config(a).group_id}.${randomBytes(32).toString('base64url')}`;
        assert.throws(() => sync.restore(g.hub('wrong'), g.shared, wrong, { keystore }),
          /recovery code does not match this folder/);
      } finally { g.close(); }
      const later = group();
      try {
        const owner = later.hub('owner');
        const { recovery_code: code } = later.init(owner);
        const settings = sync.config(owner);
        const device = 'f'.repeat(32);
        const folder = path.join(later.root, device, '1');
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, '1.bin'), forge(keys.get(settings.device),
          { schema: 4, group: settings.group_id, epoch: 1, device, seq: 1, previous: null, snapshot: true }, []));
        assert.throws(() => sync.restore(later.hub('newer'), later.shared, code, { keystore }), /newer version of spar/);
      } finally { later.close(); }
    }],

    ['a match batch that references a conversation from a journal not yet downloaded waits without counting a failure', () => {
      const g = group();
      try {
        const x = g.hub('x');
        const y = g.hub('y');
        const z = g.hub('z');
        g.init(x);
        tick(x);
        g.join(y, x);
        g.join(z, x);
        history(z);
        tick(z);
        tick(x);
        const conversation = column(x, 'SELECT id FROM conversations')[0];
        const run = { id: conversation, mode: 'chat', task: 'Late conversation', players: [],
          status: 'failed', started_at: date, ended_at: date, revision: 1 };
        x.prepare('INSERT INTO matches VALUES (?, ?, ?)').run(conversation, run.mode, JSON.stringify(run));
        tick(x);
        x.prepare(`INSERT INTO memory_entries (id, scope, conversation_id, kind, status, content, created_at, updated_at)
          VALUES (?, 'conversation', ?, 'fact', 'pending', 'About that session', ?, ?)`).run(randomUUID(), conversation, date, date);
        tick(x);
        const zFolder = path.join(g.root, sync.config(z).device);
        fs.renameSync(zFolder, path.join(g.root, '.not-downloaded'));
        const waiting = peerOf(tick(y), x);
        assert.equal(waiting.waiting, 'missing reference');
        assert.equal(waiting.failures, 0);
        assert.equal(waiting.seq, 1);
        assert.deepEqual(column(y, 'SELECT id FROM matches'), []);
        fs.renameSync(path.join(g.root, '.not-downloaded'), zFolder);
        tick(y);
        const done = peerOf(tick(y), x);
        assert.equal(done.seq, 3);
        assert.equal(done.waiting, null);
        assert.deepEqual(column(y, "SELECT json_extract(raw_json, '$.id') FROM matches"), [run.id]);
        assert.deepEqual(column(y, 'SELECT content FROM memory_entries'), ['About that session']);
      } finally { g.close(); }
    }],

    ['projects and provider accounts never produce tombstones that would break a receiver', () => {
      const g = group();
      try {
        const x = g.hub('x');
        const y = g.hub('y');
        addProject(x, 'Doomed', 'Old', date);
        addAccount(x, 'codex', 'Gone', date);
        g.init(x);
        tick(x);
        g.join(y, x);
        tick(y);
        const account = column(y, "SELECT id FROM provider_accounts WHERE label = 'Gone'")[0];
        const project = column(y, "SELECT id FROM projects WHERE name = 'Doomed'")[0];
        y.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(randomUUID(), project, 'Kept', date, date);
        y.prepare('INSERT INTO access_grants VALUES (?, ?, ?)').run(account, project, date);
        x.exec("DELETE FROM projects WHERE name = 'Doomed'; DELETE FROM provider_accounts WHERE label = 'Gone'");
        tick(x);
        assert.equal(peerOf(tick(y), x).failures, 0);
        assert.deepEqual(column(y, "SELECT name FROM projects WHERE name = 'Doomed'"), ['Doomed']);
        sync.compact(x);
        tick(x);
        const state = peerOf(tick(y), x);
        assert.equal(state.epoch, 2);
        assert.equal(state.failures, 0);
      } finally { g.close(); }
    }],

    ['an unauthenticated epoch folder cannot pin a peer and block its real journal', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        history(a);
        g.init(a);
        tick(a);
        const stray = path.join(g.root, sync.config(a).device, '999999');
        fs.mkdirSync(stray);
        fs.writeFileSync(path.join(stray, '1.bin'), Buffer.concat([Buffer.from('{"schema":2}\n'), randomBytes(200)]));
        g.join(b, a);
        tick(b);
        tick(b);
        const rejected = peerOf(sync.status(b), a);
        assert.equal(rejected.epoch, 1);
        assert.equal(rejected.failures, 1);
        assert.equal(rejected.last_error.message, '1.bin: Journal filename and header differ.');
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 1);
        fs.rmSync(stray, { recursive: true });
        a.exec("UPDATE projects SET instructions = 'After the stray folder'");
        tick(a);
        const recovered = peerOf(tick(b), a);
        assert.equal(recovered.failures, 0);
        assert.equal(recovered.last_error, null);
        assert.deepEqual(column(b, 'SELECT instructions FROM projects'), ['After the stray folder']);
      } finally { g.close(); }
    }],

    ['checkpoint lists are redacted per element and stay valid JSON on the receiver', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const { account, project, conversation } = history(a);
        const token = 'Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCD';
        a.prepare(`INSERT INTO checkpoints VALUES (?, ?, ?, 'Ship', '[]', ?, ?, '[]', '[]', '[]', '[]', ?, ?)`)
          .run(randomUUID(), conversation, project, JSON.stringify([`Use ${token}`, 'Keep "quotes"']),
            JSON.stringify([`Header is ${token}`]), account, date);
        g.init(a);
        tick(a);
        g.join(b, a);
        assert.equal(peerOf(tick(b), a).failures, 0);
        const row = b.prepare('SELECT decisions, facts FROM checkpoints').get();
        assert.ok(row, 'the checkpoint arrived');
        const decisions = JSON.parse(row.decisions);
        const facts = JSON.parse(row.facts);
        assert.equal(decisions.length, 2);
        assert.equal(decisions[1], 'Keep "quotes"');
        for (const item of [...decisions, ...facts]) assert.ok(!item.includes('abcdefghijklmnopqrstuvwxyz0123456789ABCD'), item);
        assert.match(decisions[0], /redacted/);
        assert.match(facts[0], /redacted/);
      } finally { g.close(); }
    }],

    ['a regular file named like an epoch in a peer folder is ignored', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        history(a);
        g.init(a);
        tick(a);
        fs.writeFileSync(path.join(g.root, sync.config(a).device, '999999'), 'not a folder');
        g.join(b, a);
        const state = peerOf(tick(b), a);
        assert.equal(state.failures, 0);
        assert.equal(state.epoch, 1);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 1);
      } finally { g.close(); }
    }],

    ['a malformed or non-array checkpoint list does not wedge publishing or leak unredacted', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const { account, project, conversation } = history(a);
        const secret = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD';
        a.prepare(`INSERT INTO checkpoints VALUES (?, ?, ?, 'Ship', ?, ?, ?, ?, '[]', '[]', '[]', ?, ?)`)
          .run(randomUUID(), conversation, project, `not json Bearer ${secret}`, JSON.stringify({ token: `Bearer ${secret}` }),
            JSON.stringify([`Bearer ${secret}`, 7, { token: `Bearer ${secret}` }]), 'null', account, date);
        g.init(a);
        tick(a);
        assert.ok(data.queued(a) === false, 'the checkpoint was published');
        g.join(b, a);
        assert.equal(peerOf(tick(b), a).failures, 0);
        const row = b.prepare('SELECT completed, decisions, facts, open_issues FROM checkpoints').get();
        assert.ok(row, 'the checkpoint arrived');
        assert.deepEqual(JSON.parse(row.completed), []);
        assert.deepEqual(JSON.parse(row.decisions), []);
        assert.deepEqual(JSON.parse(row.open_issues), []);
        const facts = JSON.parse(row.facts);
        assert.equal(facts.length, 1);
        assert.match(facts[0], /redacted/);
        assert.ok(!JSON.stringify(row).includes(secret));
      } finally { g.close(); }
    }],

    ['a regular file named like an epoch in a device\'s own folder does not look like a clone', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        history(a);
        g.init(a);
        tick(a);
        fs.writeFileSync(path.join(g.root, sync.config(a).device, '999999'), 'not a folder');
        a.exec("UPDATE projects SET instructions = 'After the stray file'");
        const state = tick(a);
        assert.equal(state.waiting ?? null, null);
        assert.equal(data.queued(a), false);
        g.join(b, a);
        tick(b);
        assert.deepEqual(column(b, 'SELECT instructions FROM projects'), ['After the stray file']);
      } finally { g.close(); }
    }],

    ['unsynced conversations and messages can be deleted while sync is enabled', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        g.init(a);
        tick(a);
        const first = history(a, { session: 'unsynced-1', count: 2 });
        const second = history(a, { session: 'unsynced-2', count: 2 });
        a.prepare('DELETE FROM messages WHERE segment_id = ? AND native_id = ?').run(first.segment, 'message-0');
        require('../lib/hub/owner').deleteConversation(a, second.conversation);
        // A message with no native id is identified by its position.
        a.prepare('INSERT INTO messages VALUES (?, ?, NULL, 9, ?, ?, NULL, ?, NULL, NULL)')
          .run(randomUUID(), first.segment, 'user', 'No id', date);
        a.prepare('DELETE FROM messages WHERE segment_id = ? AND native_id IS NULL').run(first.segment);
        // An orphaned message (its segment already gone) has no natural identity.
        const third = history(a, { session: 'orphaned', count: 1 });
        a.exec('PRAGMA foreign_keys = OFF');
        try {
          a.prepare('DELETE FROM conversation_segments WHERE id = ?').run(third.segment);
          a.prepare('DELETE FROM messages WHERE segment_id = ?').run(third.segment);
          a.prepare('DELETE FROM conversations WHERE id = ?').run(third.conversation);
        } finally { a.exec('PRAGMA foreign_keys = ON'); }
        assert.equal(tick(a).waiting ?? null, null);
        g.join(b, a);
        assert.equal(peerOf(tick(b), a).failures, 0);
        assert.deepEqual(column(b, 'SELECT native_id FROM messages'), ['message-1']);
        assert.deepEqual(column(b, 'SELECT native_id FROM conversation_segments'), ['unsynced-1']);
      } finally { g.close(); }
    }],

    ['capture skips sessions and messages deleted from synced history', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const store = require('../lib/hub/store');
        const id = addAccount(a, 'claude-code', 'Capture', date);
        store.grant(a, id, null);
        const account = a.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(id);
        const source = path.join(temp, 'capture-deleted');
        const projects = path.join(source, 'projects', 'fixture');
        fs.mkdirSync(projects, { recursive: true });
        const line = (sessionId, uuid) => JSON.stringify({ sessionId, uuid, message: { role: 'user', content: uuid } });
        fs.writeFileSync(path.join(projects, 'chat.jsonl'),
          [line('kept', 'keep-1'), line('kept', 'gone-1'), line('dropped', 'drop-1')].join('\n') + '\n');
        const capture = () => require('../lib/hub/capture').captureClaudeCode(a, account, { 'config-dir': source });
        g.init(a);
        capture();
        tick(a);
        a.prepare("DELETE FROM messages WHERE native_id = 'gone-1'").run();
        require('../lib/hub/owner').deleteConversation(a,
          column(a, "SELECT conversation_id FROM conversation_segments WHERE native_id = 'dropped'")[0]);
        for (const pass of ['queued', 'published']) {
          a.exec('DELETE FROM capture_state');
          capture();
          assert.deepEqual(column(a, 'SELECT native_id FROM messages ORDER BY native_id'), ['keep-1'], pass);
          assert.deepEqual(column(a, 'SELECT native_id FROM conversation_segments'), ['kept'], pass);
          tick(a);
        }
        // Capture's identity for a message without a native id matches the synced one.
        const { segment } = history(a, { session: 'no-native-id', count: 0 });
        a.prepare('INSERT INTO messages VALUES (?, ?, NULL, 4, ?, ?, NULL, ?, NULL, NULL)')
          .run(randomUUID(), segment, 'user', 'No id', date);
        tick(a);
        a.prepare('DELETE FROM messages WHERE segment_id = ?').run(segment);
        const owner = a.prepare("SELECT provider, label FROM provider_accounts WHERE label = 'Owner'").get();
        const identity = ['message', owner.provider, owner.label, 'no-native-id', null, 4];
        assert.ok(data.deletedAtSource(a, 'messages', identity), 'queued tombstone');
        tick(a);
        assert.ok(data.deletedAtSource(a, 'messages', identity), 'published tombstone');
      } finally { g.close(); }
    }]
  ];

  const failures = [];
  try {
    for (const [name, run] of cases) {
      const saved = { ...sync.limits };
      try {
        run();
        ok(name);
      } catch (error) {
        failures.push(`${name}\n${error.stack}`);
      } finally { Object.assign(sync.limits, saved); }
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  if (failures.length) throw new Error(`${failures.length} sync regression case(s) failed:\n\n${failures.join('\n\n')}`);
  const result = require('node:child_process').spawnSync(process.execPath,
    [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), path.join(__dirname, 'hub-sync-concurrent.js')],
    // The 50,000-row snapshot can hit the 50 ms transaction budget sooner on slow disks,
    // adding batches, paced yields and fsyncs on local PCs as well as CI.
    { encoding: 'utf8', timeout: 180_000, killSignal: 'SIGKILL' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  ok(result.stdout.trim());
};
