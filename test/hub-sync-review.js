'use strict';

// Regression cases for the review of the non-blocking hub sync branch (items 1 to
// 10). Each case uses its own folder, and every case runs even if one fails.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { openHub, transaction, addAccount, addProject } = require('../lib/hub/store');
const sync = require('../lib/hub/sync');
const data = require('../lib/hub/sync-data');

// Run on its own (test/test.js starts it as a child process): prints one line per passing case.
if (require.main === module) {
  testSyncReview(line => console.log(line)).catch(error => {
    console.error(error.stack || error);
    process.exitCode = 1;
  });
}

async function testSyncReview(ok) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-sync-review-'));
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) };
  const tick = (db, options) => sync.syncIfEnabled(db, keystore, options);
  const date = '2026-12-05T00:00:00.000Z';
  const column = (db, sql) => db.prepare(sql).all().map(row => Object.values(row)[0]);
  let groups = 0;

  function group() {
    const dir = path.join(temp, `group-${++groups}`);
    const shared = path.join(dir, 'shared');
    fs.mkdirSync(shared, { recursive: true });
    const hubs = [];
    return {
      dir, shared,
      root: path.join(fs.realpathSync.native(shared), 'spar-sync', 'v2'),
      hub(name) { const db = openHub(path.join(dir, name)); hubs.push(db); return db; },
      init: db => sync.init(db, shared, { keystore }),
      join: (db, owner) => sync.configure(db, shared, { group: sync.config(owner).group_id,
        key: keys.get(sync.config(owner).device), keystore }),
      close: () => { for (const db of hubs) db.close(); }
    };
  }

  function history(db, { session = 'session-1', count = 1, content = index => `Hello ${index}` } = {}) {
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

  const busyWait = ms => { const end = Date.now() + ms; while (Date.now() < end) { /* block this thread */ } };
  const lease = db => JSON.parse(db.prepare("SELECT value FROM sync_settings WHERE key = 'worker'").get()?.value ?? 'null');

  const cases = [
    ['remote app labels survive repeat migration and sync without changing grants', () => {
      const g = group();
      const home = process.env.HOME;
      process.env.HOME = g.dir;
      try {
        const mac = g.hub('mac'), pc = g.hub('pc');
        g.init(mac);
        g.join(pc, mac);
        const { initialize, historyScope } = require('../lib/hub/runs');
        const { createMcpHandler } = require('../lib/remote/bridge');
        const { searchMessages } = require('../lib/hub/search');
        initialize(mac);
        const project = addProject(mac, 'Orchard');
        const config = { clients: [] };
        const events = [];
        const audit = ({ event }) => events.push(event);
        createMcpHandler({ activation: { mode: 'RUNS' }, db: mac,
          store: { audit, config() { throw new Error('fixture: registrations unreadable'); } } });
        assert.deepEqual(events, ['chat_relabel_failed']);
        const bridge = () => createMcpHandler({ activation: { mode: 'RUNS' }, db: mac,
          // Saving the app name fails here on purpose: a busy registrations file must not fail the connection.
          store: { config: () => config, audit, saveConfig() { throw new Error('fixture: registrations busy'); } } });
        const handler = bridge();
        for (const [name, app, init] of [['gEmInI', 'Gemini'], ['Google', 'Gemini'], ['gOoGlE', 'Gemini'], ['ChatGPT', 'ChatGPT'], ['Claude', 'Claude'],
          ['Gemini secret', 'Remote'], ['MCP client', 'Claude', 'Anthropic/ClaudeAI'], ['claude-code', 'Claude']]) {
          const id = 'spar_client_' + String(config.clients.length).repeat(48);
          const client = { id, name, approved: true, last_used: new Date().toISOString() };
          config.clients.push(client);
          addAccount(mac, 'remote', id, date, id);
          mac.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(id, project, historyScope);
          mac.prepare('INSERT INTO access_grants VALUES (?, ?, ?)').run(id, project, date);
          const request = (method, params) => handler.handle(client, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            config, (_, body) => assert.equal(JSON.parse(body).result.isError, undefined, body),
            (_, body) => assert.ok(body.result), undefined, undefined, undefined, () => ({}));
          request('tools/call', { name: 'spar_save_conversation', arguments: { project, chat_id: 'garden',
            messages: [{ id: 'one', role: 'user', content: 'marigolds' }] } });
          if (init) {
            const title = () => mac.prepare('SELECT native_title FROM conversation_segments WHERE provider_account_id = ?').get(id).native_title;
            assert.equal(title(), 'Remote');
            const identify = name => request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name } });
            identify(init);
            assert.equal(events.filter(event => event === 'chat_app_save_failed').length, 1);
            assert.equal(title(), 'Claude');
            identify('ChatGPT');
            assert.equal(title(), 'Claude');
          }
          const row = searchMessages(mac, id, 'marigolds').find(hit => hit.account_id === id);
          assert.equal(row.provider, app.toLowerCase());
          assert.equal(row.account_label, app + ' (remote …' + id.slice(-8) + ')');
        }
        const id = config.clients[0].id;
        mac.prepare('UPDATE conversation_segments SET native_title = NULL WHERE provider_account_id = ?').run(id);
        mac.prepare("UPDATE conversation_segments SET native_title = 'Remote' WHERE provider_account_id = ?").run(config.clients[1].id);
        tick(mac);
        tick(pc);
        bridge();
        const changes = () => mac.prepare('SELECT total_changes() AS n').get().n;
        const before = changes();
        bridge();
        assert.equal(changes(), before);
        tick(mac);
        tick(pc);
        const reader = addAccount(pc, 'local', 'Reader');
        pc.prepare("INSERT INTO access_grants SELECT ?, id, ? FROM projects WHERE name = 'Orchard'").run(reader, date);
        assert.equal(searchMessages(pc, reader, 'marigolds', { account: id }).length, 1);
        const hits = searchMessages(pc, reader, 'marigolds', { provider: 'gemini' });
        assert.deepEqual(hits.map(hit => hit.account_label).sort(),
          ['Gemini (remote …00000000)', 'Gemini (remote …11111111)', 'Gemini (remote …22222222)']);
        const all = searchMessages(pc, reader, 'marigolds');
        assert.equal(all.length, 8);
        assert.equal(all.find(hit => hit.account_label === 'Claude (remote …66666666)').provider, 'claude');
        assert.equal(all.find(hit => hit.account_label === 'Remote (remote …55555555)').provider, 'remote');
      } finally {
        if (home === undefined) delete process.env.HOME;
        else process.env.HOME = home;
        g.close();
      }
    }],
    ['finished runs travel in both directions and remote status and results respect history grants', async () => {
      const g = group();
      try {
        const mac = g.hub('mac');
        const pc = g.hub('pc');
        g.init(mac);
        g.join(pc, mac);
        const { startMatch, saveMatch, findMatch } = require('../lib/hub/matches');
        const { initialize } = require('../lib/hub/runs');
        initialize(mac);
        const account = addAccount(mac, 'remote', 'Fixture Phone', date);
        const local = addAccount(mac, 'claude-desktop', 'Fixture Desktop', date);
        const run = startMatch({ left: 'codex', files: [], models: {}, efforts: {}, turns: 1 }, 'PC fixture', false);
        saveMatch(pc, run);
        tick(pc);
        tick(mac);
        assert.equal(findMatch(mac, run.id), undefined);
        run.turns.push({ turn: 1, sequence: 1, side: 'left', attempts: [{
          prompt: 'Fixture prompt', reply: 'Fixture reply', started_at: date, ended_at: date
        }] });
        run.status = 'finished';
        run.ended_at = date;
        run.outcome = { ended_reason: 'limit', completed_turns: 1 };
        saveMatch(pc, run);
        tick(pc);
        tick(mac);

        const client = { id: account, approved: true, revoked: false, last_used: new Date().toISOString() };
        const config = { clients: [client] };
        const { createMcpHandler } = require('../lib/remote/bridge');
        const bridge = mode => {
          const activation = { mode, run: 'fixture', dir: g.dir, port: 12345, pid: process.pid };
          return createMcpHandler({ activation, db: mac, checkPrivate: () => {}, store: {
            lock: work => work(), state: () => activation, config: () => config, audit: () => {}, saveConfig: () => {}
          } }).handle;
        };
        const caller = handle => async (name, args) => {
          let response;
          const send = (_status, body) => { response = JSON.parse(body); };
          const pending = handle(client, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name, arguments: args } }), config, send, send, undefined, undefined, undefined, () => ({}));
          await pending?.afterLock?.();
          return response.result ?? { isError: true, content: [{ text: response.error.message }] };
        };
        // A broken registration file must not stop the connector from starting (chat-labels relabel is best effort).
        assert.doesNotThrow(() => createMcpHandler({ activation: { mode: 'PRIVATE', run: 'fixture', dir: g.dir, port: 12345, pid: process.pid },
          db: mac, checkPrivate: () => {}, store: {
            state: () => ({}), config: () => { throw new Error('fixture: unreadable registrations'); }, audit: () => {}, saveConfig: () => {}
          } }));
        const runsOnly = caller(bridge('RUNS'));
        const call = caller(bridge('PRIVATE'));
        const args = { run_id: run.id };
        const project = findMatch(mac, run.id).project_id;
        mac.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, 'continuity:run');
        mac.exec('CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (account_id TEXT NOT NULL, project_id TEXT NOT NULL)');
        assert.equal((await call('spar_get_run', args)).isError, true);
        assert.equal((await call('spar_get_run_result', args)).isError, true);
        for (const reader of [account, local]) {
          mac.prepare('INSERT INTO access_grants VALUES (?, ?, ?)').run(reader, project, date);
        }
        // A runs-only connection reads no history, so a grant does not open an imported run there.
        assert.equal((await runsOnly('spar_get_run', args)).isError, true);
        assert.equal((await runsOnly('spar_get_run_result', args)).isError, true);
        const listed = await runsOnly('spar_list_runs', {});
        assert.ok(listed.isError || JSON.parse(listed.content[0].text).items.length === 0);
        const desktop = require('../lib/hub/mcp-tools').createTools(mac, { id: local }, { local: true, connector: {} });
        await assert.rejects(desktop.get('spar_get_run').run(args), /held/);
        const value = async (name, args) => {
          const result = await call(name, args);
          assert.equal(result.isError, undefined, result.content[0].text);
          return JSON.parse(result.content[0].text);
        };
        const received = findMatch(mac, run.id).id;
        assert.equal(require('../lib/hub/quarantine').marker(pc, run.id).trust, 'released');
        assert.equal(require('../lib/hub/quarantine').marker(mac, received).trust, 'quarantined');
        for (const tool of ['spar_get_conversation', 'spar_resume_context']) {
          const hidden = await call(tool, { conversation: received });
          assert.equal(hidden.isError, true);
          assert.deepEqual(hidden, await call(tool, { conversation: 'absent' }));
        }
        assert.deepEqual((await value('spar_search_history', { query: 'Fixture reply' })).items, []);
        assert.equal((await call('spar_history_release', { conversation: received })).isError, true);
        assert.equal((await call('spar_get_run_result', args)).isError, true);
        require('../lib/hub/quarantine').release(mac, received);
        for (const tool of ['spar_get_conversation', 'spar_resume_context']) {
          assert.equal((await value(tool, { conversation: received })).trust, 'released');
        }
        assert.equal((await desktop.get('spar_get_run').run(args)).ran_on, 'other device');
        assert.equal((await value('spar_list_runs', {})).items[0].run_id, run.id);
        assert.equal((await value('spar_get_run', args)).ran_on, 'other device');
        const result = await value('spar_get_run_result', args);
        assert.equal(result.ran_on, 'other device');
        assert.equal(result.reply, 'Fixture reply');

        const storedTask = run.task;
        run.task = 'Revised PC fixture';
        run.revision++;
        pc.prepare('UPDATE matches SET raw_json = ? WHERE id = ?').run(JSON.stringify(run), run.id);
        tick(pc);
        const readDuringSync = [];
        await sync.workerTick(sync.dbFolder(mac), { keystore, onPause() {
          if (!readDuringSync.length) {
            readDuringSync.push(value('spar_get_run_result', args), desktop.get('spar_get_run').run(args));
          }
        } });
        assert.equal(readDuringSync.length, 2);
        for (const read of await Promise.all(readDuringSync)) assert.equal(read.ran_on, 'other device');
        assert.deepEqual(column(mac, "SELECT json_extract(raw_json, '$.task') FROM matches"), [storedTask]);
        assert.deepEqual(column(mac, "SELECT json_extract(raw_json, '$.revision') FROM matches"), [run.revision]);

        const reverse = startMatch({ code: true, files: [], models: {}, efforts: {} }, 'Mac fixture', false);
        reverse.status = 'cancelled';
        reverse.ended_at = date;
        saveMatch(mac, reverse);
        tick(mac);
        tick(pc);
        assert.equal(JSON.parse(findMatch(pc, reverse.id).raw_json).sync_origin, sync.config(mac).device);
      } finally { g.close(); }
    }],

    ['upgrading a paired hub queues historical finished runs for the existing journal', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        g.init(a);
        g.join(b, a);
        tick(a);
        tick(b);
        a.exec(`DROP TRIGGER sync_matches_INSERT;
          DROP TRIGGER sync_matches_UPDATE;
          DROP TRIGGER sync_matches_DELETE;
          DROP VIEW sync_identity_matches;
          DELETE FROM migrations WHERE version >= 11;`);
        const { conversation } = history(a);
        const run = { id: conversation, mode: 'chat', status: 'finished', task: 'Previous version',
          players: [], started_at: date, ended_at: date, revision: 1 };
        a.prepare('INSERT INTO matches VALUES (?, ?, ?)').run(conversation, run.mode, JSON.stringify(run));
        tick(a);
        tick(b);
        assert.deepEqual(column(b, 'SELECT id FROM matches'), []);
        openHub(sync.dbFolder(a)).close();
        tick(a);
        tick(b);
        assert.deepEqual(column(b, "SELECT json_extract(raw_json, '$.id') FROM matches"), [run.id]);
      } finally { g.close(); }
    }],
    ['item 1: only terminal commands call syncIfEnabled, and its blocking worker has a budget and a timeout', () => {
      const root = path.join(__dirname, '..');
      const callers = [];
      const scan = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) scan(file);
          else if (entry.name.endsWith('.js') && /\bsyncIfEnabled\s*\(/.test(fs.readFileSync(file, 'utf8'))) {
            callers.push(path.relative(root, file).split(path.sep).join('/'));
          }
        }
      };
      scan(path.join(root, 'lib'));
      scan(path.join(root, 'bin'));
      // sync.js defines it. cli.js runs it for spar hub sync now and compact, and
      // sync-pair.js for pairing, which requires a terminal. No tool or run path may.
      assert.deepEqual(callers.sort(), ['lib/hub/cli.js', 'lib/hub/sync-pair.js', 'lib/hub/sync.js']);
      const [args, options] = sync.nowWorker('/hub', 30000);
      assert.deepEqual(args.slice(-3), ['/hub', '--now', '30000']);
      assert.ok(Number.isFinite(options.timeout) && options.timeout > 30000, 'the wait for the worker is bounded');
      assert.equal(options.killSignal, 'SIGKILL');
      assert.ok(Number.isFinite(sync.nowWorker('/hub')[1].timeout), 'the default is bounded too');
    }],

    ['item 2: changes of two entities with the same identity keep separate apply plans', () => {
      const g = group();
      try {
        const db = g.hub('a');
        const doomed = history(db, { session: 'doomed-segment', count: 2 });
        const other = history(db, { session: 'other-conversation', count: 2 });
        const shared = 'e'.repeat(64);
        const device = 'd'.repeat(32);
        // The segment of one conversation and a different conversation share one identity hash.
        db.prepare('INSERT INTO sync_versions VALUES (?, ?, ?, 1, ?, 0, ?)').run('conversation_segments', shared, doomed.segment, device, device);
        db.prepare('INSERT INTO sync_versions VALUES (?, ?, ?, 1, ?, 0, ?)').run('conversations', shared, other.conversation, device, device);
        const live = [
          { entity: 'conversation_segments', identity: shared, clock: 2, device, origin: device, row: {} },
          { entity: 'conversations', identity: shared, clock: 2, device, origin: device, row: {} }
        ];
        const wire = data.prepareApply(db, live, new Map(), 200).wire;
        assert.equal(wire.size, 2, 'both wire rows are kept');
        assert.equal([...wire.values()].filter(row => Object.hasOwn(row, 'native_id')).length, 1);
        assert.equal([...wire.values()].filter(row => Object.hasOwn(row, 'title')).length, 1);
        // A segment tombstone must remove that segment only, not the other conversation.
        const tombstones = [
          { entity: 'conversation_segments', identity: shared, clock: 2, device, origin: device, row: null },
          { entity: 'conversations', identity: 'f'.repeat(64), clock: 2, device, origin: device, row: null }
        ];
        const prepared = data.prepareApply(db, tombstones.slice(0, 1), new Map(), 200);
        transaction(db, () => assert.equal(data.apply(db, 'c'.repeat(32), tombstones.slice(0, 1), new Map(), () => {}, prepared, 200), true));
        assert.equal(column(db, `SELECT count(*) FROM conversation_segments WHERE id = '${doomed.segment}'`)[0], 0);
        assert.equal(column(db, `SELECT count(*) FROM conversations WHERE id = '${other.conversation}'`)[0], 1, 'the other conversation stays');
        assert.equal(column(db, `SELECT count(*) FROM messages WHERE segment_id = '${other.segment}'`)[0], 2);
        // Both tombstones in one slice: each applies its own plan.
        const both = [
          { entity: 'conversation_segments', identity: shared, clock: 3, device, origin: device, row: null },
          { entity: 'conversations', identity: shared, clock: 3, device, origin: device, row: null }
        ];
        const keep = history(db, { session: 'kept-segment', count: 1 });
        db.prepare('UPDATE sync_versions SET id = ?, deleted = 0 WHERE entity = ? AND identity = ?').run(keep.segment, 'conversation_segments', shared);
        const plans = data.prepareApply(db, both, new Map(), 200).removals;
        assert.equal(plans.size, 2);
        assert.deepEqual([...plans.values()].map(plan => plan.rows.at(-1).table).sort(), ['conversation_segments', 'conversations']);
      } finally { g.close(); }
    }],

    ['item 3: over-budget chunks shrink to single rows, which commit and log an overrun', () => {
      const g = group();
      const saved = sync.timing.chunkMs;
      const consoleError = console.error;
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        history(a, { count: 3 });
        g.init(a);
        g.join(b, a);
        // Force the elapsed-time branch regardless of how long SQLite takes.
        sync.timing.chunkMs = 0;
        const warnings = [];
        let lastControl;
        let rollbacks = 0;
        let rowCommitted = false;
        let warnedRows = 0;
        for (const db of [a, b]) {
          const exec = db.exec;
          db.exec = function (sql) {
            const result = exec.call(this, sql);
            if (/^(BEGIN|COMMIT|ROLLBACK)\b/.test(sql)) lastControl = sql;
            if (sql === 'ROLLBACK') rollbacks++;
            return result;
          };
        }
        console.error = message => {
          assert.equal(lastControl, 'COMMIT', 'A rolled-back write reported an overrun');
          warnings.push(message);
          if (rowCommitted) warnedRows++;
          rowCommitted = false;
        };
        let published = 0;
        const countPublished = a.prepare("SELECT count(*) AS n FROM sync_versions WHERE entity = 'messages'");
        const sent = tick(a, { onTransaction() {
          const count = countPublished.get().n;
          assert.ok(count - published <= 1, 'An over-budget write committed multiple messages');
          rowCommitted = count > published;
          published = count;
        } });
        assert.equal(sent.waiting ?? null, null);
        assert.equal(data.queued(a), false, 'everything was published');
        assert.equal(published, 3);
        assert.ok(rollbacks > 0, 'The publisher rolled back over-budget chunks');
        assert.equal(warnedRows, 3, 'Each single-row publish overrun was logged');
        const publishRollbacks = rollbacks;
        let applied = 0;
        const countApplied = b.prepare('SELECT count(*) AS n FROM messages');
        tick(b, { onTransaction() {
          const count = countApplied.get().n;
          assert.ok(count - applied <= 1, 'An over-budget apply committed multiple messages');
          rowCommitted = count > applied;
          applied = count;
        } });
        assert.equal(applied, 3);
        assert.ok(rollbacks > publishRollbacks, 'The receiver rolled back over-budget chunks');
        assert.equal(warnedRows, 6, 'Each single-row apply overrun was logged');
        assert.ok(warnings.every(message => /one write took .*It could not be split further/.test(message)));
      } finally {
        console.error = consoleError;
        sync.timing.chunkMs = saved;
        g.close();
      }
    }],

    ['item 4: a failed configure leaves no group marker or key behind, and a retry works', () => {
      const g = group();
      try {
        const db = g.hub('a');
        const removed = [];
        const racing = {
          put(settings, key) {
            keys.set(settings.device, key);
            // Another process sets up sync while this one is between its file writes and its transaction.
            db.prepare(`INSERT INTO sync_config (singleton, enabled, device, folder, group_id)
              VALUES (1, 0, ?, ?, ?)`).run('9'.repeat(32), g.shared, '8'.repeat(32));
          },
          get: keystore.get,
          remove: settings => { removed.push(settings.device); keys.delete(settings.device); }
        };
        assert.throws(() => sync.init(db, g.shared, { keystore: racing }), /Sync identity changed/);
        assert.equal(fs.existsSync(path.join(g.root, 'group')), false, 'the group marker was removed');
        assert.equal(removed.length, 1, 'the unused key was removed');
        assert.equal(keys.has(removed[0]), false);
        db.exec('DELETE FROM sync_config');
        assert.equal(g.init(db).enabled, true, 'the retry succeeds');
        assert.ok(fs.existsSync(path.join(g.root, 'group')));
      } finally { g.close(); }
    }],

    ['item 7: frequent commits from another connection do not starve staging, and an edit made during a batch still reaches peers', () => {
      const g = group();
      const outgoing = data.outgoing;
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        history(a, { count: 120 });
        g.init(a);
        g.join(b, a);
        const writer = openHub(sync.dbFolder(a));
        try {
          writer.exec('CREATE TABLE review_scratch (n INTEGER)');
          let edited = false;
          let commits = 0;
          data.outgoing = (...args) => {
            // A busy writer commits between every read and write of a chunk.
            writer.prepare('INSERT INTO review_scratch VALUES (?)').run(++commits);
            if (!edited && args[1].entity === 'projects') {
              edited = true;
              writer.exec("UPDATE projects SET instructions = 'Edited during the first pass'");
            }
            return outgoing(...args);
          };
          const sent = tick(a, { deadline: Date.now() + 5000 });
          assert.equal(sent.waiting ?? null, null, 'staging finished instead of waiting on the writer');
          assert.ok(commits > 100 && edited);
        } finally {
          data.outgoing = outgoing;
          writer.close();
        }
        tick(a);
        assert.equal(data.queued(a), false);
        tick(b);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 120);
        assert.deepEqual(column(b, 'SELECT instructions FROM projects'), ['Edited during the first pass']);
      } finally {
        data.outgoing = outgoing;
        g.close();
      }
    }],

    ['B1: a queued row edited again between the staging read and its write is not lost', () => {
      const g = group();
      const outgoing = data.outgoing;
      const recordLocal = data.recordLocal;
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const { conversation } = history(a, { count: 2 });
        g.init(a);
        g.join(b, a);
        const writer = openHub(sync.dbFolder(a));
        const queuedClock = (entity, id) => a.prepare('SELECT clock FROM sync_outbox WHERE entity = ? AND id = ?').get(entity, id)?.clock;
        try {
          // Each pass: the rows are queued before the tick, and the second edit
          // lands after the batch was read and before it is written.
          const pass = label => {
            writer.exec(`UPDATE projects SET instructions = '${label} first'`);
            writer.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(`${label} first`, conversation);
            assert.ok(queuedClock('conversations', conversation), `${label}: the conversation is queued`);
            const seen = new Set();
            data.outgoing = (...args) => {
              const { entity } = args[1];
              if (!seen.has(entity) && ['projects', 'conversations'].includes(entity)) {
                seen.add(entity);
                if (entity === 'projects') writer.exec(`UPDATE projects SET instructions = '${label} second'`);
                else writer.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(`${label} second`, conversation);
              }
              return outgoing(...args);
            };
            // Inside the staging write, right after the published entries were removed.
            let atWrite;
            data.recordLocal = (...args) => {
              if (atWrite === undefined && seen.size === 2) atWrite = queuedClock('conversations', conversation) ?? null;
              return recordLocal(...args);
            };
            try { tick(a); } finally {
              data.outgoing = outgoing;
              data.recordLocal = recordLocal;
            }
            assert.equal(seen.size, 2, `${label}: both edits ran during staging`);
            assert.ok(atWrite, `${label}: the write kept the outbox entry of the second edit`);
            // The staged batch carried the first edit (its read snapshot). The
            // second must still be queued or already published, never dropped.
            tick(a);
            assert.equal(data.queued(a), false, `${label}: everything was published`);
            tick(b);
            assert.deepEqual(column(b, 'SELECT instructions FROM projects'), [`${label} second`], label);
            assert.deepEqual(column(b, 'SELECT title FROM conversations'), [`${label} second`], label);
          };
          pass('snapshot');
          pass('journal');
        } finally { writer.close(); }
      } finally {
        data.outgoing = outgoing;
        data.recordLocal = recordLocal;
        g.close();
      }
    }],

    ['N1: bulk identity scans agree with the identity views for imported, session-only and bare rows', () => {
      const g = group();
      try {
        const db = g.hub('a');
        const zed = addAccount(db, 'codex', 'Zed', date);
        const amy = addAccount(db, 'claude', 'Amy', date);
        const project = addProject(db, 'Orchard', 'Start', date);
        const segment = (conversation, account, native) => db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), conversation, account, native, null, null, date, null);
        const importKey = (type, source, local) => db.prepare('INSERT INTO import_keys VALUES (?, ?, ?)').run(type, source, local);
        const rows = { conversations: {}, memory_entries: {}, checkpoints: {} };
        for (const kind of ['imported', 'session', 'bare']) {
          const id = rows.conversations[kind] = randomUUID();
          db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, project, 'Session', date, date);
        }
        // The first import key by source id wins over a session.
        importKey('conversation', 'source-b', rows.conversations.imported);
        importKey('conversation', 'source-a', rows.conversations.imported);
        segment(rows.conversations.imported, zed, 'imported-session');
        // Sessions are ordered by provider, label, then native id (as text).
        segment(rows.conversations.session, zed, 'n2');
        segment(rows.conversations.session, zed, 'n10');
        segment(rows.conversations.session, amy, 'z-last');
        for (const kind of ['imported', 'bare']) {
          const memory = rows.memory_entries[kind] = randomUUID();
          db.prepare(`INSERT INTO memory_entries (id, scope, project_id, kind, status, content, created_at, updated_at)
            VALUES (?, 'project', ?, 'fact', 'verified', 'Fact', ?, ?)`).run(memory, project, date, date);
          const checkpoint = rows.checkpoints[kind] = randomUUID();
          db.prepare(`INSERT INTO checkpoints VALUES (?, NULL, ?, 'Ship', '[]', '[]', '[]', '[]', '[]', '[]', '[]', ?, ?)`)
            .run(checkpoint, project, zed, date);
        }
        importKey('memory', 'memory-b', rows.memory_entries.imported);
        importKey('memory', 'memory-a', rows.memory_entries.imported);
        importKey('checkpoint', 'checkpoint-b', rows.checkpoints.imported);
        importKey('checkpoint', 'checkpoint-a', rows.checkpoints.imported);
        const view = (table, id) => db.prepare(`SELECT identity FROM sync_identity_${table} WHERE id = ?`).get(id).identity;
        assert.deepEqual(JSON.parse(view('conversations', rows.conversations.imported)), ['conversation', 'source-a']);
        assert.deepEqual(JSON.parse(view('conversations', rows.conversations.session)), ['session', 'claude', 'Amy', 'z-last']);
        assert.deepEqual(JSON.parse(view('conversations', rows.conversations.bare)), ['id', rows.conversations.bare]);
        // The outgoing path (identity maps) and the incoming path (natural index) both scan in bulk.
        const bulk = data.outgoingIdentities(db, new Map());
        const natural = new Map();
        data.indexChanges(db, Object.keys(rows).map(entity => ({ entity, identity: 'f'.repeat(64), row: null })), natural);
        for (const [table, ids] of Object.entries(rows)) {
          for (const [kind, id] of Object.entries(ids)) {
            const expected = data.hash(view(table, id));
            assert.equal(bulk(table, id), expected, `${table} ${kind}: outgoing`);
            assert.equal(natural.get(table).get(expected), id, `${table} ${kind}: incoming`);
          }
        }
      } finally { g.close(); }
    }],

    ['N3: a key put() stored but could not finish is removed (Keychain verify, Windows ACL), and Keychain removal passes only the item selectors', () => {
      const childProcess = require('node:child_process');
      const players = require('../lib/players');
      const modulePath = require.resolve('../lib/hub/sync-keystore');
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      const spawnSync = childProcess.spawnSync;
      const acl = players.privateWindowsAcl;
      const systemRoot = process.env.SystemRoot;
      const local = fs.mkdtempSync(path.join(temp, 'keystore-'));
      const calls = [];
      let respond;
      // A fresh copy of the keystore module, bound to a fake spawnSync and the given platform.
      const keystoreFor = name => {
        delete require.cache[modulePath];
        childProcess.spawnSync = (file, args, options) => { calls.push({ file, args }); return respond(file, args, options); };
        Object.defineProperty(process, 'platform', { ...platform, value: name });
        try { return require(modulePath).keystore(local); }
        finally {
          Object.defineProperty(process, 'platform', platform);
          childProcess.spawnSync = spawnSync;
          delete require.cache[modulePath];
        }
      };
      const device = 'a'.repeat(32);
      const key = Buffer.alloc(32, 7);
      try {
        const mac = keystoreFor('darwin');
        let stored = 'b'.repeat(64);
        respond = (file, args) => ({ status: 0, stdout: args[0] === 'find-generic-password' ? stored : '' });
        assert.throws(() => mac.put({ device }, key), /Could not verify the Keychain sync key/);
        assert.deepEqual(calls.map(call => call.args[0]), ['-i', 'find-generic-password', 'delete-generic-password']);
        assert.equal(calls[2].file, '/usr/bin/security');
        assert.deepEqual(calls[2].args, ['delete-generic-password', '-s', 'spar-hub-sync-v1', '-a', device]);
        calls.length = 0;
        stored = key.toString('hex');
        mac.put({ device }, key);
        assert.deepEqual(calls.map(call => call.args[0]), ['-i', 'find-generic-password'], 'a verified key stays');

        process.env.SystemRoot = 'C:\\Windows';
        const windows = keystoreFor('win32');
        respond = () => ({ status: 0, stdout: 'encrypted-key' });
        players.privateWindowsAcl = () => { throw new Error('ACL refused'); };
        assert.throws(() => windows.put({ device }, key), /ACL refused/);
        assert.equal(fs.existsSync(path.join(local, `sync-${device}.dpapi`)), false, 'the key file was removed');
      } finally {
        Object.defineProperty(process, 'platform', platform);
        childProcess.spawnSync = spawnSync;
        players.privateWindowsAcl = acl;
        if (systemRoot === undefined) delete process.env.SystemRoot;
        else process.env.SystemRoot = systemRoot;
        delete require.cache[modulePath];
      }
    }],

    ['should-fix: identity maps are rebuilt when a conversation gains its first segment during a tick', () => {
      const g = group();
      const outgoing = data.outgoing;
      const saved = { ...sync.limits };
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const account = addAccount(a, 'codex', 'Owner', date);
        const project = addProject(a, 'Orchard', 'Start', date);
        // Published in this order, one row per batch.
        const early = '00000000' + randomUUID().slice(8);
        const late = 'ffffffff' + randomUUID().slice(8);
        for (const id of [early, late]) a.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, project, 'Session', date, date);
        g.init(a);
        g.join(b, a);
        sync.limits.changes = 1;
        const writer = openHub(sync.dbFolder(a));
        let added = false;
        try {
          data.outgoing = (...args) => {
            const result = outgoing(...args);
            // The identity maps were just built. Capture adds the first segment of the other conversation.
            if (!added && args[1].entity === 'conversations' && args[1].id === early) {
              added = true;
              writer.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                .run(randomUUID(), late, account, 'late-session', null, null, date, null);
            }
            return result;
          };
          tick(a);
        } finally {
          data.outgoing = outgoing;
          writer.close();
        }
        assert.ok(added);
        const identity = a.prepare('SELECT identity FROM sync_identity_conversations WHERE id = ?').get(late).identity;
        assert.deepEqual(JSON.parse(identity)[0], 'session');
        assert.equal(a.prepare("SELECT identity FROM sync_versions WHERE entity = 'conversations' AND id = ?").get(late).identity,
          data.hash(identity), 'published under its current identity');
        tick(b);
        assert.equal(column(b, 'SELECT count(*) FROM conversations')[0], 2);
        assert.deepEqual(column(b, 'SELECT native_id FROM conversation_segments'), ['late-session']);
      } finally {
        Object.assign(sync.limits, saved);
        data.outgoing = outgoing;
        g.close();
      }
    }],

    ['final 1: identity maps are rebuilt when an account label or a segment native_id is updated in place during a tick', () => {
      const outgoing = data.outgoing;
      const saved = { ...sync.limits };
      const pass = (label, edit) => {
        const g = group();
        try {
          const a = g.hub('a');
          const b = g.hub('b');
          const account = addAccount(a, 'codex', 'Owner', date);
          const project = addProject(a, 'Orchard', 'Start', date);
          // Published in this order, one row per batch.
          const early = '00000000' + randomUUID().slice(8);
          const late = 'ffffffff' + randomUUID().slice(8);
          for (const id of [early, late]) a.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, project, 'Session', date, date);
          const segment = randomUUID();
          a.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(segment, late, account, 'old-session', null, null, date, null);
          g.init(a);
          g.join(b, a);
          sync.limits.changes = 1;
          const writer = openHub(sync.dbFolder(a));
          let edited = false;
          try {
            data.outgoing = (...args) => {
              const result = outgoing(...args);
              // The identity maps were just built. Another connection updates a row in place.
              if (!edited && args[1].entity === 'conversations' && args[1].id === early) {
                edited = true;
                edit(writer, { account, segment });
              }
              return result;
            };
            tick(a);
          } finally {
            data.outgoing = outgoing;
            Object.assign(sync.limits, saved);
            writer.close();
          }
          assert.ok(edited, label);
          const identity = a.prepare('SELECT identity FROM sync_identity_conversations WHERE id = ?').get(late).identity;
          assert.equal(a.prepare("SELECT identity FROM sync_versions WHERE entity = 'conversations' AND id = ?").get(late).identity,
            data.hash(identity), `${label}: published under its current identity ${identity}`);
          tick(a);
          const peers = tick(b).peers;
          assert.equal(column(b, 'SELECT count(*) FROM conversations')[0], 2, label);
          assert.ok(peers.length && peers.every(row => row.failures === 0), label);
        } finally { g.close(); }
      };
      try {
        pass('account label', (writer, { account }) =>
          writer.prepare("UPDATE provider_accounts SET label = 'Renamed' WHERE id = ?").run(account));
        pass('segment native_id', (writer, { segment }) =>
          writer.prepare("UPDATE conversation_segments SET native_id = 'new-session' WHERE id = ?").run(segment));
      } finally {
        Object.assign(sync.limits, saved);
        data.outgoing = outgoing;
      }
    }],

    ['should-fix: a slice that stops inside a large tree delete resumes at the delete instead of re-running the slice', () => {
      const g = group();
      const apply = data.apply;
      const chunkMs = sync.timing.chunkMs;
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const source = history(a, { count: 450 });
        const identity = data.hash(a.prepare('SELECT identity FROM sync_identity_conversations WHERE id = ?')
          .get(source.conversation).identity);
        g.init(a);
        tick(a);
        g.join(b, a);
        tick(b);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 450);
        // One batch: 150 new accounts, then the tombstone of the 450-message conversation.
        const settings = sync.config(a);
        const device = settings.device;
        const changes = Array.from({ length: 150 }, (_, index) => {
          const row = { provider: 'codex', label: `Bulk ${index}`, created_at: date };
          return { entity: 'provider_accounts', identity: data.hash(JSON.stringify(['account', row.provider, row.label])),
            clock: 1, device, origin: device, row };
        });
        changes.push({ entity: 'conversations', identity, clock: 2, device, origin: device, row: null });
        const seq = settings.seq + 1;
        fs.writeFileSync(path.join(g.root, device, String(settings.epoch), seq + '.bin'),
          sync.seal(keys.get(device), settings, seq, changes));
        const slices = [];
        data.apply = (db, local, slice, ...rest) => {
          slices.push({ length: slice.length, tombstone: slice[0].row === null });
          return apply(db, local, slice, ...rest);
        };
        // Drive the split with the row budget. The separate overrun case forces the time budget.
        sync.timing.chunkMs = Infinity;
        tick(b);
        assert.equal(slices[0].length, 151);
        assert.ok(slices.length >= 3, 'the delete took several passes');
        assert.ok(slices.slice(1).every(slice => slice.length === 1 && slice.tombstone),
          `later passes start at the delete: ${JSON.stringify(slices)}`);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 0);
        assert.equal(column(b, "SELECT count(*) FROM provider_accounts WHERE label LIKE 'Bulk %'")[0], 150);
        const peer = sync.status(b).peers.find(row => row.device === device);
        assert.equal(peer.seq, seq);
        assert.equal(peer.failures, 0);
        assert.equal(b.prepare("SELECT 1 FROM sync_settings WHERE key = 'receive:' || ?").get(device), undefined, 'the cursor is gone');
      } finally {
        data.apply = apply;
        sync.timing.chunkMs = chunkMs;
        g.close();
      }
    }],

    ['should-fix: an in-process publish backs off between retries of a busy link', () => {
      const g = group();
      const link = fs.linkSync;
      try {
        const a = g.hub('a');
        history(a);
        g.init(a);
        const attempts = [];
        fs.linkSync = (...args) => {
          attempts.push(performance.now());
          if (attempts.length <= 2) throw Object.assign(new Error('Resource busy'), { code: 'EBUSY' });
          return link(...args);
        };
        try { tick(a); } finally { fs.linkSync = link; }
        assert.equal(attempts.length, 3);
        assert.ok(attempts[1] - attempts[0] >= 20, `first wait ${attempts[1] - attempts[0]} ms`);
        assert.ok(attempts[2] - attempts[1] >= 45, `second wait ${attempts[2] - attempts[1]} ms`);
        assert.equal(data.queued(a), false);
      } finally {
        fs.linkSync = link;
        g.close();
      }
    }],

    ['should-fix: a receive cursor left from a different file under the same sequence is cleared after one failure', () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        history(a, { count: 2 });
        g.init(a);
        tick(a);
        g.join(b, a);
        const device = sync.config(a).device;
        b.exec('CREATE TABLE IF NOT EXISTS sync_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        b.prepare('INSERT OR REPLACE INTO sync_settings VALUES (?, ?)').run('receive:' + device,
          JSON.stringify({ local: sync.config(b).device, epoch: 1, seq: 1, head: '0'.repeat(64), offset: 1 }));
        const failed = tick(b).peers.find(row => row.device === device);
        assert.equal(failed.failures, 1);
        assert.equal(failed.last_error.code, 'SPAR_SYNC_STALE_CURSOR');
        assert.match(failed.last_error.message, /^1\.bin:/);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 0, 'nothing applied from the mismatched cursor');
        assert.equal(b.prepare('SELECT 1 FROM sync_settings WHERE key = ?').get('receive:' + device), undefined);
        tick(b);
        const peer = sync.status(b).peers.find(row => row.device === device);
        assert.equal(peer.seq, 1);
        assert.equal(peer.last_error, null);
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 2);
      } finally { g.close(); }
    }],

    ['the CPU fix keeps redaction exact: a credential in the environment is redacted on the wire', () => {
      const g = group();
      const name = 'SPAR_REVIEW_FIXTURE_API_KEY';
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const secret = 'Zq8xLm2Pq9Rt5Vw3Kc7N';
        process.env[name] = secret;
        history(a, { count: 2, content: index => `Message ${index} uses ${secret} here` });
        g.init(a);
        tick(a);
        g.join(b, a);
        tick(b);
        const received = column(b, 'SELECT content FROM messages ORDER BY content');
        assert.equal(received.length, 2);
        for (const text of received) assert.ok(!text.includes(secret) && text.includes('[redacted]'), text);
        assert.ok(column(a, 'SELECT content FROM messages').every(text => text.includes(secret)), 'the local original stays');
      } finally {
        delete process.env[name];
        g.close();
      }
    }],

    ['item 8: a null, malformed or old-shape run slot does not stop the worker', () => {
      const g = group();
      try {
        const db = g.hub('a');
        db.exec('CREATE TABLE IF NOT EXISTS connector_run_slot (slot INTEGER PRIMARY KEY, id TEXT NOT NULL, writer TEXT NOT NULL)');
        for (const writer of ['null', 'not json', '{"pid":1}', '7']) {
          db.prepare('INSERT OR REPLACE INTO connector_run_slot VALUES (1, ?, ?)').run('run', writer);
          assert.equal(sync.runActive(db), false, writer);
        }
        const live = { status: 'running', writer: { pid: process.pid, boot: null },
          host: { hostname_hash: createHash('sha256').update(os.hostname()).digest('hex') } };
        db.prepare('INSERT OR REPLACE INTO connector_run_slot VALUES (1, ?, ?)').run('run', JSON.stringify(live));
        assert.equal(sync.runActive(db), true);
      } finally { g.close(); }
    }],

    ['item 9: hubs get the sync_versions_local index that the INDEXED BY queries need', () => {
      const g = group();
      try {
        const db = g.hub('a');
        assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'sync_versions_local'").get());
        db.prepare('SELECT identity FROM sync_versions INDEXED BY sync_versions_local WHERE entity = ? AND id = ?').all('messages', 'x');
      } finally { g.close(); }
    }],

    ['item 10: write transactions take the write lock at BEGIN (BEGIN IMMEDIATE)', () => {
      const g = group();
      try {
        const db = g.hub('a');
        const second = openHub(sync.dbFolder(db));
        try {
          second.exec('PRAGMA busy_timeout = 0');
          transaction(db, () => {
            // Nothing written yet: the lock comes from BEGIN itself.
            assert.throws(() => second.exec('BEGIN IMMEDIATE'), error => (error.errcode & 255) === 5);
          });
        } finally { second.close(); }
      } finally { g.close(); }
    }]
  ];

  // Worker cases run the real background driver in this process.
  const workerCases = [
    ['item 5: the worker checkpoints the WAL between chunks without waiting', async () => {
      const g = group();
      try {
        const a = g.hub('a');
        history(a, { count: 600 });
        g.init(a);
        const results = [];
        const state = await sync.workerTick(sync.dbFolder(a), { keystore, onCheckpoint: result => results.push(result) });
        assert.equal(state.waiting ?? null, null);
        assert.ok(results.length > 5, 'checkpointed between chunks');
        const last = results.at(-1);
        assert.equal(last.busy, 0);
        assert.equal(last.checkpointed, last.log, 'the whole WAL was copied back at the end');
      } finally { g.close(); }
    }],

    ['receive retries each changed chunk and yields after five consecutive re-prepares', () => {
      const g = group();
      const prepare = data.prepareApply;
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const { segment } = history(b, { session: 'local-session' });
        g.init(a);
        g.join(b, a);
        const writer = openHub(sync.dbFolder(b));
        try {
          history(a);
          tick(a);
          tick(b);
          for (let i = 0; i < 3; i++) {
            history(a, { session: 'later-' + i });
            tick(a);
          }
          const peer = state => state.peers.find(row => row.device === sync.config(a).device);
          const local = sync.config(b);
          const next = path.join(g.root, local.device, String(local.epoch), (local.seq + 1) + '.bin');
          const queued = () => column(b, 'SELECT count(*) FROM sync_outbox')[0];
          history(b, { session: 'queued-before-receive' });
          assert.ok(queued() > 0);
          assert.equal(fs.existsSync(next), false);
          const insert = writer.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
          let writes = 0;
          const interfere = () => {
            writes++;
            insert.run(randomUUID(), segment, 'local-' + writes, writes, 'user', 'Local reply', null, date, null, null);
          };
          data.prepareApply = (...args) => {
            const result = prepare(...args);
            interfere();
            return result;
          };
          const hot = tick(b);
          assert.equal(hot.waiting, 'local history changed');
          assert.equal(peer(hot).seq, 1);
          assert.equal(writes, 6);
          assert.equal(sync.config(b).seq, local.seq + 1, 'published despite receive contention');
          assert.ok(fs.existsSync(next), 'wrote the next local journal file');
          assert.equal(queued(), 0, 'drained the local outbox');

          const attempts = new Map();
          data.prepareApply = (...args) => {
            const result = prepare(...args);
            const identity = args[1].map(change => change.identity).join(',');
            attempts.set(identity, (attempts.get(identity) ?? 0) + 1);
            if (attempts.get(identity) === 1) interfere();
            return result;
          };
          const caughtUp = tick(b, { deadline: Date.now() + 5000 });
          assert.equal(peer(caughtUp).seq, sync.config(a).seq);
          assert.equal(caughtUp.waiting, undefined);
          assert.ok([...attempts.values()].filter(count => count >= 2).length >= 3);
        } finally { writer.close(); }
      } finally {
        data.prepareApply = prepare;
        g.close();
      }
    }],

    ['re-preparing sees a matching conversation committed by capture during the first prepare', () => {
      const g = group();
      const prepare = data.prepareApply;
      try {
        const source = g.hub('source');
        const receiver = g.hub('receiver');
        history(source, { count: 0 });
        g.init(source);
        tick(source);
        g.join(receiver, source);
        const writer = openHub(sync.dbFolder(receiver));
        try {
          let captured;
          data.prepareApply = (...args) => {
            const plan = prepare(...args);
            captured ??= history(writer, { count: 0 });
            return plan;
          };
          const state = tick(receiver);
          assert.equal(state.peers.find(peer => peer.device === sync.config(source).device)?.seq, 1);
          assert.deepEqual(column(receiver, 'SELECT id FROM conversations'), [captured.conversation]);
          assert.deepEqual(column(receiver, 'SELECT id FROM conversation_segments'), [captured.segment]);
        } finally { writer.close(); }
      } finally {
        data.prepareApply = prepare;
        g.close();
      }
    }],

    ['terminal now and detached autocapture receive despite a commit during each initial prepare', async () => {
      const g = group();
      try {
        const a = g.hub('a');
        const terminal = g.hub('terminal');
        const capture = g.hub('capture');
        g.init(a);
        for (let i = 0; i < 4; i++) {
          history(a, { session: 'capture-' + i });
          tick(a);
        }
        const source = sync.config(a);
        const empty = path.join(g.dir, 'empty-config');
        fs.mkdirSync(empty);
        const preload = path.join(__dirname, 'fakes', 'sync-interference.js');
        const bin = path.join(__dirname, '..', 'bin', 'spar.js');
        const launch = (db, ...args) => {
          const result = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), bin, ...args], {
            encoding: 'utf8', timeout: 20000, env: { ...process.env, SPAR_HUB_DIR: sync.dbFolder(db),
              HOME: g.dir, USERPROFILE: g.dir, PATH: empty,
              SPAR_FIXTURE_SYNC_KEY: keys.get(source.device).toString('hex'),
              NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"` }
          });
          assert.ifError(result.error);
          assert.equal(result.status, 0, result.stderr);
          return result.stdout;
        };
        for (const db of [terminal, capture]) {
          g.join(db, a);
          db.exec('CREATE TABLE fixture_capture (value INTEGER)');
        }
        const peer = state => state.peers.find(peer => peer.device === source.device);
        const terminalState = JSON.parse(launch(terminal, 'hub', 'sync', 'now'));
        assert.equal(peer(terminalState).seq, source.seq);
        assert.equal(terminalState.waiting, undefined);
        assert.ok(column(terminal, 'SELECT count(*) FROM fixture_capture')[0] >= 4);
        const captureTo = async seq => {
          launch(capture, 'history', 'autocapture', 'tick', '--hub-dir', sync.dbFolder(capture),
            '--claude-config', empty, '--codex-home', empty);
          for (let i = 0; i < 200; i++) {
            if (peer(sync.status(capture))?.seq === seq && !lease(capture)) break;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          assert.equal(peer(sync.status(capture))?.seq, seq);
          assert.equal(lease(capture), null);
        };
        await captureTo(source.seq);
        assert.ok(column(capture, 'SELECT count(*) FROM fixture_capture')[0] >= 4);

        history(a, { session: 'diagnostic' });
        tick(a);
        const seq = sync.config(a).seq;
        const file = path.join(g.root, source.device, String(source.epoch), seq + '.bin');
        const valid = fs.readFileSync(file);
        fs.writeFileSync(file, Buffer.concat([Buffer.from('fixture-private-journal-text\n'), Buffer.alloc(30)]));
        for (let i = 0; i < 3; i++) tick(terminal);
        const statusOutput = launch(terminal, 'hub', 'sync', 'status');
        assert.doesNotMatch(statusOutput, /fixture-private-journal-text/);
        const failed = peer(JSON.parse(statusOutput));
        assert.equal(failed.gap, seq);
        assert.equal(failed.failures, 3);
        assert.equal(failed.last_error.code, 'SPAR_SYNC_JSON');
        assert.equal(failed.last_error.message, seq + '.bin: Journal contains invalid JSON.');
        assert.ok(Number.isFinite(Date.parse(failed.last_error.at)));
        assert.ok(failed.hint.includes(failed.last_error.message));
        fs.writeFileSync(file, valid);
        tick(terminal);
        const recovered = peer(JSON.parse(launch(terminal, 'hub', 'sync', 'status')));
        assert.equal(recovered.last_error, null);
        assert.equal(recovered.hint, undefined);
        await captureTo(seq);
      } finally { g.close(); }
    }],

    ['sync heartbeat renews between chunks without invalidating a prepared receive chunk', async () => {
      const g = group();
      const prepare = data.prepareApply;
      const saved = { ...sync.timing };
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        history(a);
        g.init(a);
        tick(a);
        g.join(b, a);
        sync.timing.heartbeatMs = 40;
        // A slow write can reprepare the chunk for reasons unrelated to the heartbeat.
        sync.timing.chunkMs = Infinity;
        let preparations = 0;
        data.prepareApply = (...args) => {
          preparations++;
          const plan = prepare(...args);
          const before = lease(b).heartbeat;
          busyWait(175);
          assert.equal(lease(b).heartbeat, before, 'heartbeat must stay out of the receive validation window');
          return plan;
        };
        const state = await sync.workerTick(sync.dbFolder(b), {
          keystore: { get: () => {
            const initial = lease(b).heartbeat;
            const deadline = performance.now() + 5000;
            const wait = new Int32Array(new SharedArrayBuffer(4));
            while (lease(b).heartbeat <= initial && performance.now() < deadline) {
              Atomics.wait(wait, 0, 0, sync.timing.heartbeatMs);
            }
            assert.ok(lease(b).heartbeat > initial, 'the heartbeat ran before the receive window');
            return keys.get(sync.config(a).device);
          } }
        });
        assert.equal(state.peers.find(peer => peer.device === sync.config(a).device)?.seq, 1);
        assert.equal(state.waiting, undefined);
        assert.equal(preparations, 1);
      } finally {
        data.prepareApply = prepare;
        Object.assign(sync.timing, saved);
        g.close();
      }
    }],

    ['item 6: the lease heartbeat runs while the worker thread is blocked, and a lost lease stops the worker', async () => {
      const g = group();
      const saved = { ...sync.timing };
      try {
        const a = g.hub('a');
        history(a, { count: 5 });
        g.init(a);
        const key = keys.get(sync.config(a).device);
        sync.timing.heartbeatMs = 50;
        let before;
        let after;
        const blocked = { get: () => {
          before ??= lease(a).heartbeat;
          busyWait(600);
          after = lease(a).heartbeat;
          return key;
        } };
        const state = await sync.workerTick(sync.dbFolder(a), { keystore: blocked });
        assert.equal(state.waiting ?? null, null);
        assert.ok(after - before >= 300, `heartbeat moved ${after - before} ms while blocked`);
        assert.equal(lease(a), null, 'the lease was released');

        // Another worker takes the lease over while this one is blocked.
        history(a, { session: 'later', count: 5 });
        const taken = { get: () => {
          a.prepare("UPDATE sync_settings SET value = json_set(value, '$.token', 'taken') WHERE key = 'worker'").run();
          busyWait(300);
          return key;
        } };
        await assert.rejects(sync.workerTick(sync.dbFolder(a), { keystore: taken }), /Sync lease expired/);
        a.exec("DELETE FROM sync_settings WHERE key = 'worker'");

        // A live pid with a stale heartbeat is a hung worker: its lease can be taken.
        const hung = { token: 'hung', status: 'running', writer: { pid: process.pid, boot: null },
          host: { hostname_hash: createHash('sha256').update(os.hostname()).digest('hex') } };
        a.prepare("INSERT OR REPLACE INTO sync_settings VALUES ('worker', ?)").run(JSON.stringify({ ...hung, heartbeat: Date.now() }));
        assert.throws(() => tick(a), /Another sync is active/);
        a.prepare("INSERT OR REPLACE INTO sync_settings VALUES ('worker', ?)")
          .run(JSON.stringify({ ...hung, heartbeat: Date.now() - sync.timing.leaseMs - 1 }));
        assert.equal(tick(a).waiting ?? null, null);
        assert.equal(data.queued(a), false);
      } finally {
        Object.assign(sync.timing, saved);
        g.close();
      }
    }],

    ['only the process that gave up a lease takes it back, by its own token, and only once', async () => {
      const g = group();
      let child;
      try {
        const a = g.hub('a');
        history(a, { count: 1 });
        g.init(a);
        const folder = sync.dbFolder(a);
        const run = options => sync.workerTick(folder, { keystore, ...options });
        const active = /Another sync is active/;
        const put = value => a.prepare("INSERT OR REPLACE INTO sync_settings VALUES ('worker', ?)").run(JSON.stringify(value));
        // Another writer keeps the hub until the tick has ended, so its release cannot succeed.
        async function giveUp(sync, folder) {
          const { DatabaseSync } = require('node:sqlite');
          const other = new DatabaseSync(require('node:path').join(folder, 'spar.db'));
          await sync.workerTick(folder, { keystore: { get() {
            other.exec('BEGIN IMMEDIATE');
            throw new Error('stop');
          } } }).catch(error => { if (error.message !== 'stop') throw error; });
          other.exec('ROLLBACK');
          other.close();
        }
        await giveUp(sync, folder);
        const left = lease(a);
        assert.equal(left?.writer.pid, process.pid, 'the lease stayed behind');

        // A reused pid is not enough: this process never held that token.
        put({ ...left, token: 'not ours' });
        await assert.rejects(run(), active);
        put(left);
        // Two ticks at once: one takes the lease back, the other is refused.
        const both = await Promise.allSettled([run(), run()]);
        assert.deepEqual(both.map(result => result.status).sort(), ['fulfilled', 'rejected']);
        assert.match(both.find(result => result.status === 'rejected').reason.message, active);
        assert.equal(lease(a), null, 'the lease was released');
        assert.equal(data.queued(a), false);

        // Other processes see a leftover lease as held until its process is gone.
        child = require('node:child_process').spawn(process.execPath, [...process.execArgv, '-e', `
          (${giveUp})(require(${JSON.stringify(require.resolve('../lib/hub/sync'))}), ${JSON.stringify(folder)})
            .then(() => { console.log('left'); setInterval(() => {}, 1000); });
        `], { stdio: ['ignore', 'pipe', 'inherit'] });
        const [line] = await Promise.race([once(child.stdout, 'data'), once(child, 'close')]);
        assert.match(String(line), /left/);
        assert.equal(lease(a).writer.pid, child.pid);
        await assert.rejects(run(), active);
        child.kill('SIGKILL');
        await once(child, 'close');
        assert.equal(lease(a).writer.pid, child.pid, 'the crash left the lease in place');
        assert.equal((await run()).waiting ?? null, null);
        assert.equal(lease(a), null);
      } finally {
        child?.kill('SIGKILL');
        g.close();
      }
    }],

    ['N2: a receiver tick on the worker connection applies inserts, updates and a tree delete, with search kept in step', async () => {
      const g = group();
      try {
        const a = g.hub('a');
        const b = g.hub('b');
        const source = history(a, { count: 3, content: index => `Orchard note ${index}` });
        a.prepare(`INSERT INTO memory_entries (id, scope, project_id, kind, status, content, created_at, updated_at)
          VALUES (?, 'project', ?, 'fact', 'verified', 'Remember the orchard', ?, ?)`).run(randomUUID(), source.project, date, date);
        g.init(a);
        tick(a);
        g.join(b, a);
        const device = sync.config(a).device;
        const receive = async () => {
          const state = await sync.workerTick(sync.dbFolder(b), { keystore });
          assert.equal(state.waiting ?? null, null);
          const peer = state.peers.find(row => row.device === device);
          assert.equal(peer.failures, 0);
          assert.equal(peer.seq, sync.config(a).seq);
        };
        const matches = (table, word) => column(b, `SELECT count(*) FROM ${table}_fts WHERE ${table}_fts MATCH '${word}'`)[0];
        await receive();
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 3);
        assert.equal(matches('messages', 'orchard'), 3);
        assert.equal(matches('memory_entries', 'orchard'), 1);
        a.exec("UPDATE memory_entries SET content = 'Remember the apples'");
        require('../lib/hub/owner').deleteConversation(a, source.conversation);
        tick(a);
        await receive();
        assert.equal(column(b, 'SELECT count(*) FROM messages')[0], 0);
        assert.equal(column(b, 'SELECT count(*) FROM conversations')[0], 0);
        assert.equal(matches('messages', 'orchard'), 0);
        assert.deepEqual(column(b, 'SELECT content FROM memory_entries'), ['Remember the apples']);
        assert.equal(matches('memory_entries', 'apples'), 1);
        assert.equal(matches('memory_entries', 'orchard'), 0);
      } finally { g.close(); }
    }],

    ['should-fix: a busy write in the worker is retried on its own, without reading the key again', async () => {
      const g = group();
      const outgoing = data.outgoing;
      try {
        const a = g.hub('a');
        history(a, { count: 3 });
        g.init(a);
        const key = keys.get(sync.config(a).device);
        let reads = 0;
        const counting = { get: () => { reads++; return key; } };
        const blocker = openHub(sync.dbFolder(a));
        let open = false;
        let held = false;
        try {
          data.outgoing = (...args) => {
            // Another writer takes the write lock while the batch is read, for 150 ms.
            if (!held) {
              held = true;
              blocker.exec('BEGIN IMMEDIATE');
              open = true;
              setTimeout(() => { blocker.exec('COMMIT'); open = false; }, 150);
            }
            return outgoing(...args);
          };
          const start = Date.now();
          const state = await sync.workerTick(sync.dbFolder(a), { keystore: counting });
          assert.equal(state.waiting ?? null, null);
          assert.ok(Date.now() - start >= 150, 'the write waited for the lock');
          assert.equal(reads, 1, 'the key was read once');
          assert.equal(data.queued(a), false);
        } finally {
          data.outgoing = outgoing;
          if (open) blocker.exec('ROLLBACK');
          blocker.close();
        }
      } finally {
        data.outgoing = outgoing;
        g.close();
      }
    }],

    ['detached catch-up spans slices, stops at its cap, and resumes every batch once', async () => {
      const g = group();
      const originalNodeOptions = process.env.NODE_OPTIONS;
      const originalClock = process.env.SPAR_FIXTURE_CATCH_UP;
      const chunkMs = sync.timing.chunkMs;
      const slices = path.join(g.dir, 'slices');
      const gate = path.join(g.dir, 'hold');
      const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      function schedule(db, sliceMs = 10_000, count = 12) {
        const catchUpMs = count * sliceMs;
        fs.writeFileSync(slices, '');
        process.env.SPAR_FIXTURE_CATCH_UP = JSON.stringify({ slices, gate, catchUpMs });
        return new Promise((resolve, reject) => {
          const watchdog = setTimeout(() => reject(new Error('detached sync did not finish')), catchUpMs + 10_000);
          assert.equal(sync.scheduleSync(db, { detached: true, timeout: 2 * sliceMs, catchUpMs,
            onDone() { clearTimeout(watchdog); resolve(); },
            onError(error) { clearTimeout(watchdog); reject(error); }
          }), true);
        });
      }
      try {
        sync.timing.chunkMs = Infinity;
        const sender = g.hub('sender');
        const receiver = g.hub('receiver');
        sync.configure(sender, g.shared, { key: Buffer.alloc(32, 17), keystore });
        g.join(receiver, sender);
        for (let i = 0; i < 10; i++) {
          history(sender, { session: 'backlog-' + i });
          tick(sender);
        }
        assert.equal(sync.config(sender).seq, 10);
        receiver.exec(`CREATE TABLE applied_batches (seq INTEGER);
          CREATE TRIGGER audit_received AFTER INSERT ON sync_peers
          WHEN new.seq > 0 BEGIN INSERT INTO applied_batches VALUES (new.seq); END;`);
        const preload = path.join(__dirname, 'fakes', 'sync-catch-up.cjs');
        process.env.NODE_OPTIONS = `--require "${preload.replaceAll('\\', '/')}"`;
        fs.writeFileSync(gate, '');
        // Both real watchdogs must outlast two 30 s child calls while slice two waits.
        const capped = schedule(receiver, 45_000, 4);
        // Attach the rejection handler immediately while observing the running worker.
        capped.catch(() => {});
        while (fs.statSync(slices).size < 2) {
          await Promise.race([wait(10), capped.then(() => assert.fail('worker ended before its second slice'))]);
        }
        const active = lease(receiver);
        assert.ok(active);
        assert.equal(sync.scheduleSync(receiver, { detached: true }), false);
        const other = spawnSync(process.execPath, [...flags, '-e', `
          const db = require('./lib/hub/store').openHub(process.argv[1]);
          console.log(require('./lib/hub/sync').scheduleSync(db, { detached: true }));
          db.close();
        `, sync.dbFolder(receiver)], { encoding: 'utf8', timeout: 30_000 });
        assert.equal(other.status, 0, other.stderr);
        assert.equal(other.stdout.trim(), 'false', 'another capture process must skip an active lease');
        addProject(receiver, 'Local capture', '', date);
        const cli = spawnSync(process.execPath, [...flags, path.join(__dirname, '../bin/spar.js'),
          'hub', 'sync', 'status'], { encoding: 'utf8', timeout: 30_000,
          env: { ...process.env, SPAR_HUB_DIR: sync.dbFolder(receiver) } });
        assert.equal(cli.status, 0, cli.stderr);
        const peer = JSON.parse(cli.stdout).peers.find(peer => peer.device === sync.config(sender).device);
        assert.ok(peer, cli.stdout);
        assert.equal(peer.published_seq, 10);
        assert.ok(peer.seq < peer.published_seq);
        fs.unlinkSync(gate);
        await capped;
        const partial = sync.status(receiver).peers[0].seq;
        assert.equal(partial, 4);
        assert.equal(fs.statSync(slices).size, 4);
        assert.equal(lease(receiver), null);
        await schedule(receiver);
        assert.deepEqual(column(receiver, 'SELECT seq FROM applied_batches ORDER BY rowid'),
          Array.from({ length: 10 }, (_, i) => i + 1));
        assert.equal(lease(receiver), null);
        assert.equal(sync.status(receiver).peers[0].seq, 10);
        assert.equal(receiver.prepare("SELECT count(*) AS count FROM projects WHERE name = 'Local capture'").get().count, 1);
        await schedule(receiver);
        assert.equal(fs.statSync(slices).size, 1, 'caught-up work ends on the first slice');

        const fresh = g.hub('fresh');
        g.join(fresh, sender);
        await schedule(fresh);
        assert.equal(sync.status(fresh).peers.find(peer => peer.device === sync.config(sender).device)?.seq, 10);
      } finally {
        sync.timing.chunkMs = chunkMs;
        fs.rmSync(gate, { force: true });
        if (originalClock === undefined) delete process.env.SPAR_FIXTURE_CATCH_UP;
        else process.env.SPAR_FIXTURE_CATCH_UP = originalClock;
        if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = originalNodeOptions;
        g.close();
      }
    }],

    ['detached catch-up ends at a batch that cannot apply, without counting a failure per slice', async () => {
      const g = group();
      const originalNodeOptions = process.env.NODE_OPTIONS;
      try {
        const sender = g.hub('sender');
        const receiver = g.hub('receiver');
        sync.configure(sender, g.shared, { key: Buffer.alloc(32, 17), keystore });
        g.join(receiver, sender);
        for (let i = 0; i < 2; i++) {
          history(sender, { session: 'stuck-' + i });
          tick(sender);
        }
        const settings = sync.config(sender);
        fs.writeFileSync(path.join(g.root, settings.device, String(settings.epoch), '2.bin'), Buffer.alloc(64, 3));
        const preload = path.join(__dirname, 'fakes', 'sync-worker.cjs');
        process.env.NODE_OPTIONS = `--require "${preload.replaceAll('\\', '/')}"`;
        const started = performance.now();
        await new Promise((resolve, reject) => {
          const watchdog = setTimeout(() => reject(new Error('detached sync did not finish')), 10000);
          assert.equal(sync.scheduleSync(receiver, { detached: true, timeout: 2000, catchUpMs: 4000,
            onDone() { clearTimeout(watchdog); resolve(); },
            onError(error) { clearTimeout(watchdog); reject(error); }
          }), true);
        });
        const peer = sync.status(receiver).peers.find(row => row.device === settings.device);
        assert.equal(peer.seq, 1);
        assert.equal(peer.failures, 1, 'one tick counts one failure');
        assert.ok(performance.now() - started < 3000, 'a stuck peer does not hold the worker to its cap');
      } finally {
        if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = originalNodeOptions;
        g.close();
      }
    }],

    ['detached capture retries an online-only journal on its next tick', async () => {
      const g = group();
      const originalNodeOptions = process.env.NODE_OPTIONS;
      const oldPlaceholder = process.env.SPAR_FIXTURE_SYNC_PLACEHOLDER;
      try {
        const sender = g.hub('sender');
        const receiver = g.hub('receiver');
        sync.configure(sender, g.shared, { key: Buffer.alloc(32, 17), keystore });
        history(sender, { session: 'online-only' });
        tick(sender);
        g.join(receiver, sender);
        const settings = sync.config(sender);
        const preload = path.join(__dirname, 'fakes', 'sync-worker.cjs');
        process.env.NODE_OPTIONS = `--require "${preload.replaceAll('\\', '/')}"`;
        process.env.SPAR_FIXTURE_SYNC_PLACEHOLDER = path.join(g.root, settings.device, String(settings.epoch), '1.bin');
        const capture = () => new Promise((resolve, reject) => {
          const watchdog = setTimeout(() => reject(new Error('detached sync did not finish')), 10000);
          assert.equal(sync.scheduleSync(receiver, { detached: true, catchUpMs: 2000,
            onDone() { clearTimeout(watchdog); resolve(); },
            onError(error) { clearTimeout(watchdog); reject(error); }
          }), true);
        });
        await capture();
        const peer = () => sync.status(receiver).peers.find(row => row.device === settings.device);
        assert.equal(peer().waiting, 'journal downloading');
        assert.equal(peer().last_error.code, 'EDEADLK');
        assert.equal(peer().failures, 0);
        assert.equal(peer().seq, 0);
        delete process.env.SPAR_FIXTURE_SYNC_PLACEHOLDER;
        await capture();
        assert.equal(peer().seq, settings.seq);
        assert.equal(peer().waiting, null);
        assert.equal(peer().last_error, null);
      } finally {
        if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = originalNodeOptions;
        if (oldPlaceholder === undefined) delete process.env.SPAR_FIXTURE_SYNC_PLACEHOLDER;
        else process.env.SPAR_FIXTURE_SYNC_PLACEHOLDER = oldPlaceholder;
        g.close();
      }
    }],

    ['a detached watchdog stops blocked apply after the scheduling process exits', async () => {
      const g = group();
      let worker;
      const { writerAlive } = require('../lib/hub/matches');
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      try {
        const sender = g.hub('sender');
        const receiver = g.hub('receiver');
        sync.configure(sender, g.shared, { key: Buffer.alloc(32, 17), keystore });
        g.join(receiver, sender);
        history(sender);
        tick(sender);
        const preload = path.join(__dirname, 'fakes', 'sync-worker.cjs').replaceAll('\\', '/');
        const started = performance.now();
        const parent = spawnSync(process.execPath,
          [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '-e', `
            const db = require('./lib/hub/store').openHub(process.argv[1]);
            console.log(require('./lib/hub/sync').scheduleSync(db, { detached: true, catchUpMs: 1000 }));
            db.close();
          `, sync.dbFolder(receiver)], { encoding: 'utf8', timeout: 3000,
            env: { ...process.env, NODE_OPTIONS: `--require "${preload}"`, SPAR_FIXTURE_SYNC_STALL: '1' } });
        assert.equal(parent.status, 0, parent.stderr);
        assert.equal(parent.stdout.trim(), 'true');
        for (let i = 0; !worker && i < 100; i++) {
          worker = lease(receiver);
          if (!worker) await wait(10);
        }
        assert.ok(worker && writerAlive(worker), 'apply outlives its parent');
        while (writerAlive(worker) && performance.now() - started < 8500) await wait(50);
        assert.equal(writerAlive(worker), false, 'worker exits within the cap and shutdown margin');
        assert.equal(sync.status(receiver).peers.length, 0);
        assert.equal(tick(receiver).peers[0].seq, 1, 'the next worker reclaims the lease and applies the batch');
      } finally {
        if (worker && writerAlive(worker)) process.kill(worker.writer.pid, 'SIGKILL');
        g.close();
      }
    }],

    ['N4: an autocapture tick schedules sync for its hub, and that worker tick publishes', async () => {
      const g = group();
      const scheduleSync = sync.scheduleSync;
      try {
        const a = g.hub('a');
        history(a);
        g.init(a);
        const folder = sync.dbFolder(a);
        const scheduled = [];
        sync.scheduleSync = (db, options) => {
          scheduled.push({ folder: sync.dbFolder(db), options });
          return true;
        };
        let status;
        try { status = require('../lib/hub/autocapture').captureTick(() => 0, ['--hub-dir', folder]); }
        finally { sync.scheduleSync = scheduleSync; }
        assert.equal(status, 0);
        assert.deepEqual(scheduled.map(entry => fs.realpathSync(entry.folder)), [fs.realpathSync(folder)]);
        assert.equal(scheduled[0].options.detached, true);
        assert.equal(sync.config(a).seq, 0);
        await sync.workerTick(folder, { keystore });
        assert.ok(sync.config(a).seq >= 1, 'the scheduled tick published');
      } finally {
        sync.scheduleSync = scheduleSync;
        g.close();
      }
    }],

    ['N4: a spawned autocapture tick starts a detached worker that publishes after the tick exits (Linux key file)', async () => {
      if (process.platform !== 'linux' || /microsoft|wsl/i.test(os.release())) return 'skipped: needs the Linux key file keystore';
      const g = group();
      try {
        const a = g.hub('a');
        history(a);
        // The real keystore: on Linux, a private key file the background worker reads.
        sync.init(a, g.shared, { keyFile: path.join(g.dir, 'sync.key') });
        const folder = sync.dbFolder(a);
        const empty = path.join(g.dir, 'empty-config');
        fs.mkdirSync(empty);
        const tickProcess = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
          path.join(__dirname, '..', 'bin', 'spar.js'), 'history', 'autocapture', 'tick',
          '--hub-dir', folder, '--claude-config', empty, '--codex-home', empty],
        { encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: g.dir, PATH: path.dirname(process.execPath) } });
        assert.ifError(tickProcess.error);
        for (let i = 0; i < 300 && !(sync.config(a).seq >= 1); i++) await new Promise(resolve => setTimeout(resolve, 50));
        assert.ok(sync.config(a).seq >= 1, `the background worker published (tick stderr: ${tickProcess.stderr})`);
        for (let i = 0; i < 100 && lease(a); i++) await new Promise(resolve => setTimeout(resolve, 50));
      } finally { g.close(); }
    }]
  ];

  // A worker's tick on a hub that no one else has open, while another connection takes an exclusive lock just
  // as the worker makes its first read: what the last connection does while it closes.
  async function lockedOpening(release, deadline) {
    const g = group();
    const a = g.hub('a');
    history(a);
    g.init(a);
    const folder = sync.dbFolder(a);
    g.close();
    const prototype = require('../lib/hub/store').sqlite().prototype, exec = prototype.exec;
    let holder, lockedAt, timer, guard;
    prototype.exec = function (sql) {
      if (sql.startsWith('PRAGMA busy_timeout = 0; PRAGMA foreign_keys')) {
        prototype.exec = exec;
        holder = new (require('../lib/hub/store').sqlite())(path.join(folder, 'spar.db'));
        // Throws here unless the lock is really held, so the case cannot pass or fail for the wrong reason.
        holder.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT');
        lockedAt = Date.now();
        if (release) timer = setTimeout(() => { holder.close(); holder = null; }, release);
      }
      return exec.call(this, sql);
    };
    try {
      const hung = new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('the tick did not end')), 20000); });
      const result = await Promise.race([sync.workerTick(folder, { keystore, deadline }), hung])
        .then(state => ({ state }), error => ({ error }));
      assert.ok(lockedAt, 'the lock was taken');
      return { ...result, lockedAt, ended: Date.now() };
    } finally {
      prototype.exec = exec;
      clearTimeout(timer);
      clearTimeout(guard);
      holder?.close();
    }
  }

  // A hub that is set up and closed, and a way to hold it exclusively.
  function closedHub(setUp = true) {
    const g = group();
    const a = g.hub('a');
    if (setUp) { history(a); g.init(a); }
    const folder = sync.dbFolder(a);
    g.close();
    const DatabaseSync = require('../lib/hub/store').sqlite();
    const connect = sql => {
      const db = new DatabaseSync(path.join(folder, 'spar.db'));
      db.exec('PRAGMA busy_timeout = 0; ' + sql);
      return db;
    };
    return { folder, DatabaseSync, lock: () => connect('PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT'),
      writer: () => connect('BEGIN IMMEDIATE') };
  }

  // The hub is already locked when the tick starts, so the check that comes before the opening meets the lock.
  async function lockedAtStart(release, limit) {
    const hub = closedHub();
    let holder = hub.lock();
    const timer = release && setTimeout(() => { holder.close(); holder = null; }, release);
    const started = Date.now();
    try {
      const result = await sync.workerTick(hub.folder, { keystore, deadline: started + limit })
        .then(state => ({ state }), error => ({ error }));
      return { ...result, took: Date.now() - started };
    } finally {
      clearTimeout(timer);
      holder?.close();
    }
  }

  cases.push(
    ['a hub already locked for longer than five seconds is still waited for', async () => {
      const { state, error } = await lockedAtStart(5800, 60000);
      assert.ifError(error);
      assert.equal(state.enabled, true);
    }],
    ['a hub already locked past a short deadline ends the tick soon after that deadline', async () => {
      const { error, took } = await lockedAtStart(0, 1000);
      assert.equal(error?.errcode & 255, 5, String(error));
      assert.ok(took >= 1000 && took < 3000, `took ${took} ms`);
    }],
    ['with a cap, the opening, the settings read and the lease share one budget', async () => {
      const hub = closedHub();
      const prototype = hub.DatabaseSync.prototype, exec = prototype.exec;
      let holder, writer, timer;
      prototype.exec = function (sql) {
        if (sql.startsWith('PRAGMA busy_timeout = 0; PRAGMA foreign_keys')) {
          prototype.exec = exec;
          // The opening waits 3 of the 4 seconds. Then another writer keeps the lease out of reach.
          holder = hub.lock();
          timer = setTimeout(() => { holder.close(); holder = null; writer = hub.writer(); }, 3000);
        }
        return exec.call(this, sql);
      };
      try {
        const started = Date.now();
        const error = await sync.workerTick(hub.folder, { keystore, budget: 4000, cap: started + 30000 })
          .then(() => null, caught => caught);
        const took = Date.now() - started;
        assert.equal(error?.errcode & 255, 5, String(error));
        assert.ok(took >= 4000 && took < 6000, `took ${took} ms, and a second budget would end after 7000`);
      } finally {
        prototype.exec = exec;
        clearTimeout(timer);
        holder?.close();
        writer?.close();
      }
    }],
    ['a tick without options still works', async () => {
      const state = await sync.workerTick(closedHub(false).folder);
      assert.equal(state.enabled, false);
    }],
    ['a hub file that vanishes after a busy try is reported and not made again', async () => {
      const hub = closedHub();
      const file = path.join(hub.folder, 'spar.db');
      const prototype = hub.DatabaseSync.prototype, exec = prototype.exec;
      prototype.exec = function (sql) {
        if (sql.startsWith('PRAGMA busy_timeout = 0; PRAGMA foreign_keys')) {
          prototype.exec = exec;
          // Runs in the pause before the next try, once this try has closed its connection.
          setTimeout(() => fs.renameSync(file, file + '.moved'), 0);
          throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
        }
        return exec.call(this, sql);
      };
      try {
        await assert.rejects(sync.workerTick(hub.folder, { keystore, deadline: Date.now() + 10000 }), /No continuity hub here yet/);
        assert.ok(!fs.existsSync(file), 'no empty hub was made');
      } finally { prototype.exec = exec; }
    }],
    ['a worker waits for a hub that another program is just closing', async () => {
      const { state, error, lockedAt, ended } = await lockedOpening(300, Date.now() + 60000);
      assert.ifError(error);
      assert.equal(state.enabled, true);
      assert.ok(ended - lockedAt >= 250, 'the tick waited for the lock');
    }],
    ['a hub locked past the deadline ends the tick with the busy error, soon after the deadline', async () => {
      const deadline = Date.now() + 3000;
      const { error, lockedAt, ended } = await lockedOpening(0, deadline);
      assert.equal(error?.errcode & 255, 5, String(error));
      assert.match(error.message, /database is locked/);
      assert.ok(ended >= deadline, `ended ${deadline - ended} ms before the deadline`);
      // One retry step is at most 250 ms. The rest allows for a slow machine.
      assert.ok(ended - Math.max(deadline, lockedAt) < 1250, `ended ${ended - deadline} ms after the deadline`);
    }]
  );

  const failures = [];
  try {
    for (const [name, run] of [...cases, ...workerCases]) {
      try {
        const result = await run();
        ok(typeof result === 'string' ? `${name} (${result})` : name);
      } catch (error) {
        failures.push(`${name}\n${error.stack}`);
      }
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  if (failures.length) throw new Error(`${failures.length} sync review case(s) failed:\n\n${failures.join('\n\n')}`);
}
