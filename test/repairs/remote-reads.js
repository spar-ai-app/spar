'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

if (!require('node:worker_threads').isMainThread) {
  // The child watchdog inherits preloads.
} else if (require.main !== module && process.env.SPAR_REMOTE_WORKER === '1') {
  require('../../lib/hub/search-process').settings.execArgv = ['--require', __filename];
} else if (require.main !== module && fs.existsSync(path.join(os.homedir(), 'trace'))) {
  fs.appendFileSync(path.join(os.homedir(), 'trace'), 'x');
} else if (require.main !== module) {
  // Hold a complete answer in the child, before the parent can see it.
  const send = process.send;
  process.send = function (...args) {
    const gate = path.join(os.homedir(), String(process.pid));
    // Windows soon gives a new process the number of an old one, whose gate would still be open.
    fs.rmSync(gate, { force: true });
    fs.writeFileSync(gate + '.ready', '');
    while (!fs.existsSync(gate)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    return send.apply(this, args);
  };
} else if (!require('../../lib/hub/store').sqlite()) {
  console.log('SKIP remote reads require node:sqlite');
} else {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-reads-')));
  process.env.HOME = process.env.USERPROFILE = root;
  delete process.env.SPAR_REMOTE_SYNTHETIC_DIR;
  process.env.SPAR_HUB_DIR = path.join(root, 'hub');
  main(root).finally(() => fs.rmSync(root, { recursive: true, force: true }));
}

async function main(root) {
  const { addAccount, grant } = require('../../lib/hub/store');
  const { createMcpHandler } = require('../../lib/remote/bridge');
  const { settings, busy } = require('../../lib/hub/search-process');
  const storage = require('../../lib/remote/state').storage();
  storage.init();
  const dir = storage.syntheticLocation();
  const { db, identity } = storage.openSynthetic(dir, true);
  require('../../lib/hub/runs').initialize(db);
  const project = 'fake-orchard';
  const conversation = project + '-chat';
  const quarantine = require('../../lib/hub/quarantine');
  quarantine.release(db, conversation);
  const clients = ['Lake', 'Hill', 'Bay'].map((label, index) => {
    const id = addAccount(db, 'remote', label, undefined, 'spar_client_' + String(index).repeat(48));
    grant(db, id, project);
    return { id, approved: true, last_used: new Date().toISOString() };
  });
  const activation = { mode: 'SYNTHETIC' };
  let held = false;
  const store = {
    state: () => activation, config: () => ({ clients }), checkSynthetic() {}, saveConfig() {},
    lock(work) {
      assert.ok(!held);
      held = true;
      try { return work(); } finally { held = false; }
    },
    audit() { assert.ok(held); }
  };
  const handler = createMcpHandler({ db, activation, store, checkPrivate() {} });
  async function call(name, args = {}, index = 0, signal) {
    const method = name === 'ping' ? name : 'tools/call';
    const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name: 'spar_' + name, arguments: args } });
    const pending = store.lock(() => handler.handle(clients[index], raw, store.config(),
      (status, body) => JSON.parse(body).result, (status, body) => body.result, signal, performance.now(), undefined, () => ({})));
    return pending.afterLock ? pending.afterLock() : pending;
  }
  const gated = () => { settings.execArgv = ['--require', __filename]; };
  const ready = async () => {
    for (let i = 0; i < 300; i++) {
      const file = fs.readdirSync(root).find(name => name.endsWith('.ready'));
      if (file) {
        fs.unlinkSync(path.join(root, file));
        return parseInt(file, 10);
      }
      await delay(10);
    }
    assert.fail('No read child reached the gate');
  };
  const release = pid => fs.writeFileSync(path.join(root, String(pid)), '');
  const text = result => result.content[0].text;
  const success = result => { assert.ok(!result.isError, text(result)); return JSON.parse(text(result)); };
  try {
    gated();
    const failures = [];
    const race = async (name, args, change) => {
      gated();
      const answer = call(name, args);
      const pid = await ready();
      change();
      settings.execArgv = [];
      release(pid);
      return answer;
    };
    const newest = '2099-01-01T00:00:00Z';
    db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
      VALUES ('lake-new', ?, 99999, 'user', 'Reed', ?)`).run(project + '-segment', newest);
    for (const name of ['health', 'enterprise_context', 'list_conversations', 'get_conversation']) {
      db.exec("DELETE FROM local_only_messages WHERE message_id = 'lake-new'");
      quarantine.release(db, conversation);
      const answer = success(await race(name, name === 'get_conversation' ? { conversation } : {}, () => {
        if (name === 'get_conversation' || name === 'health') db.exec("INSERT INTO local_only_messages VALUES ('lake-new')");
        else db.exec("DELETE FROM history_trust WHERE message_id = 'lake-new'");
      }));
      const row = answer.items?.[0] ?? answer.rows?.[0] ?? answer.recent?.[0] ?? answer;
      assert.ok(row.updated_at || row.last_message_at || row.date);
      assert.doesNotMatch(JSON.stringify(answer), /2099-01-01/, name);
      if (name === 'enterprise_context') assert.equal(answer.projects[0].last_activity, row.date);
    }
    db.exec("DELETE FROM local_only_messages WHERE message_id = 'lake-new'; DELETE FROM history_trust WHERE message_id = 'lake-new'");
    assert.equal(success(await call('health')).rows[0].held_back, true);
    const released = success(await race('health', {}, () => db.exec("INSERT INTO local_only_messages VALUES ('lake-new')")));
    assert.equal(released.rows[0].held_back, false);
    db.exec("DELETE FROM messages WHERE id = 'lake-new'");
    grant(db, clients[0].id, 'fake-harbor');
    db.exec(`CREATE TEMP TABLE remote_selection (project TEXT, checkpoint_write INTEGER, all_projects INTEGER);
      INSERT INTO remote_selection VALUES ('fake-orchard', 0, 1);
      CREATE TEMP VIEW access_grants AS SELECT g.* FROM main.access_grants g
        JOIN remote_selection s ON s.all_projects = 1 OR s.project = g.project_id`);
    activation.mode = 'PRIVATE';
    const narrowed = await race('list_projects', {}, () => db.exec('UPDATE remote_selection SET all_projects = 0'));
    activation.mode = 'SYNTHETIC';
    if (!narrowed.isError || !/denied/i.test(text(narrowed))) failures.push('selection');
    db.exec('DROP VIEW temp.access_grants; DROP TABLE temp.remote_selection');
    db.prepare("DELETE FROM access_grants WHERE project_id = 'fake-harbor' AND provider_account_id = ?").run(clients[0].id);
    const checks = require('../../lib/remote/read-check');
    const match = { id: conversation, match: {} };
    const note = db.prepare('SELECT content FROM memory_entries WHERE id = ?').get(project + '-memory');
    db.exec(`BEGIN;
      INSERT INTO matches VALUES ('fake-orchard-chat', 'chat', '{"id":"fake-orchard-chat","players":[]}');
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 5500)
      INSERT INTO messages (id, segment_id, position, role, content, created_at)
        SELECT 'reed-' || i, 'fake-orchard-segment', i, 'user', 'Reed', '2025-01-01' FROM n;
      INSERT INTO history_trust SELECT id, 'synthetic', 'released' FROM messages WHERE id LIKE 'reed-%';
      UPDATE memory_entries SET content = 'Orchard' || printf('%8000000s', '') WHERE id = 'fake-orchard-memory';
      COMMIT`);
    let deliveries = 0;
    const originalDigest = checks.digest;
    checks.digest = (...args) => {
      assert.ok(held);
      deliveries++;
      return originalDigest(...args);
    };
    try {
      const page = success(await call('list_conversations', { limit: 1 }));
      assert.equal(page.items[0].match.id, conversation);
      const notes = success(await call('search_memory', { query: 'orchard', limit: 1 }));
      assert.ok(notes.items[0].excerpt.length < 40000);
      assert.equal(deliveries, 2);
      checks.digest = (...args) => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 260);
        return originalDigest(...args);
      };
      assert.equal(text(await call('list_projects')), require('../../lib/hub/search-process').changed);
    } finally { checks.digest = originalDigest; }
    const evidence = checks.capture(db, clients[0].id, 'list_conversations', { items: [match] },
      { memories: [project + '-memory'] });
    if (evidence.ids.messages.length > 5000 || Buffer.byteLength(JSON.stringify(evidence)) > 256 * 1024) failures.push('size');
    const overflow = checks.capture(db, clients[0].id, 'get_messages', { items: [] },
      { messages: Array.from({ length: 5500 }, (_, i) => 'reed-' + (i + 1)) });
    assert.deepEqual(overflow.ids.scopes, [conversation]);
    assert.equal(overflow.ids.messages.length, 0);
    const largeUse = checks.capture(db, clients[0].id, 'get_messages', { items: [] },
      { witnesses: [['reed-1', 'x'.repeat(256 * 1024)]] });
    assert.deepEqual(largeUse.ids.scopes, [conversation]);
    assert.ok(Buffer.byteLength(JSON.stringify(largeUse)) <= 256 * 1024);

    const digest = store.lock(() => checks.digest(db, clients[0].id, 'list_conversations', evidence.ids));
    assert.equal(digest, evidence.digest);
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(5501) UNION ALL SELECT i+1 FROM n WHERE i < 20000)
      INSERT INTO messages (id, segment_id, position, role, content, created_at)
        SELECT 'reed-' || i, 'fake-orchard-segment', i, 'user', 'Reed', '2025-01-01' FROM n`);
    assert.match(text(await call('list_conversations', { limit: 1 })), /smaller page/);
    db.exec("DELETE FROM messages WHERE id LIKE 'reed-%' AND position > 5500");
    db.exec('DROP INDEX history_activity');
    assert.equal(success(await call('list_conversations', { limit: 1 })).items[0].match.id, conversation);
    quarantine.installIndex(db);
    const prepare = db.prepare.bind(db);
    const limits = [];
    db.prepare = sql => {
      const stmt = prepare(sql);
      stmt.iterate = undefined;
      if (sql.includes('ORDER BY s.id LIMIT') || sql.includes('ORDER BY m.created_at, m.id LIMIT')) {
        const all = stmt.all.bind(stmt);
        stmt.all = (...args) => { limits.push(args.at(-1)); return all(...args); };
      }
      return stmt;
    };
    try {
      assert.equal(checks.digest(db, clients[0].id, 'list_conversations', evidence.ids), digest);
      assert.deepEqual(limits, [20001, 20000]);
    } finally { db.prepare = prepare; }
    try {
      checks.digest = () => { throw Object.assign(new Error('locked'), { code: 'ERR_SQLITE_ERROR', errcode: 517 }); };
      assert.match(text(await call('list_projects')), /busy/i);
    } finally { checks.digest = originalDigest; }
    db.exec("DELETE FROM history_trust WHERE message_id = 'reed-3000'");
    assert.notEqual(checks.digest(db, clients[0].id, 'list_conversations', evidence.ids), digest);
    assert.notEqual(checks.digest(db, clients[0].id, 'get_messages', overflow.ids), overflow.digest);
    db.exec(`BEGIN;
      DELETE FROM messages WHERE id LIKE 'reed-%';
      DELETE FROM matches WHERE id = 'fake-orchard-chat';
      COMMIT`);
    db.prepare('UPDATE memory_entries SET content = ? WHERE id = ?').run(note.content, project + '-memory');
    assert.deepEqual(failures, []);
    gated();
    const first = call('list_projects');
    const one = await ready();
    const second = call('list_projects', {}, 1);
    const two = await ready();
    const start = performance.now();
    assert.deepEqual(await call('ping'), {});
    assert.ok(performance.now() - start < 1000);
    settings.execArgv = [];
    const searchStart = performance.now();
    success(await call('search_history', { query: 'orchard' }));
    assert.ok(performance.now() - searchStart < 1000);
    const order = [];
    const third = call('list_projects').then(result => { success(result); order.push(0); });
    const fourth = call('list_projects', {}, 2).then(result => { success(result); order.push(2); });
    settings.ms = settings.readMs = 250;
    assert.equal(text(await call('list_projects')), busy);
    settings.ms = settings.readMs = 10000;
    release(two);
    await Promise.race([third, fourth]);
    assert.deepEqual(order, [2]);
    release(one);
    await Promise.all([first, second, third, fourth]);
    gated();
    const search = call('search_history', { query: 'orchard' });
    const pid = await ready();
    settings.execArgv = [];
    const before = performance.now();
    success(await call('list_projects'));
    assert.ok(performance.now() - before < 1000);
    release(pid);
    success(await search);

    gated();
    settings.ms = settings.readMs = 1200;
    const slow = call('get_messages', { conversation });
    const killed = await ready();
    assert.equal(text(await slow), 'The read timed out.');
    assert.throws(() => process.kill(killed, 0), { code: 'ESRCH' });
    settings.ms = settings.readMs = 10000;
    settings.execArgv = [];
    assert.match(text(await call('get_messages', { conversation })), /Moon Orchard/);
    const folder = path.join(root, 'notes');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'lake.txt'), 'Orchard notes');
    const files = require('../../lib/hub/files');
    files.addFolder(db, project, folder);
    files.scanFiles(db, project);
    const account = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(clients[0].id);
    const tools = require('../../lib/hub/mcp-tools').createTools(db, account, { remote: true, allowGlobalHistory: false });
    const cases = {
      health: {}, enterprise_context: {}, list_conversations: {}, get_conversation: { conversation }, get_messages: { conversation },
      resume_context: { project, budget_chars: 12000 }, list_projects: {}, get_project: { project },
      get_memory: { memory_id: project + '-memory' }, search_memory: { query: 'orchard' },
      get_working_state: { project }, get_checkpoint: { project }, list_project_files: { project },
      search_project_files: { query: 'orchard' }, read_project_file: { project, relative_path: 'lake.txt' }
    };
    const file = db.prepare('PRAGMA database_list').get().file;
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const original = fs.readFileSync(file);
    const version = () => db.prepare('SELECT total_changes(), data_version FROM pragma_data_version').get();
    const initial = version();
    const trace = path.join(root, 'trace');
    gated();
    for (const [name, args] of Object.entries(cases)) {
      fs.writeFileSync(trace, '');
      const expected = require('../../lib/hub/mcp').callTool(tools, { name: 'spar_' + name, arguments: args });
      const actual = success(await call(name, args));
      const direct = success(expected);
      if (direct.as_of) {
        assert.ok(Number.isFinite(Date.parse(actual.as_of)));
        direct.as_of = actual.as_of;
      }
      assert.deepEqual(actual, direct, name);
      assert.equal(fs.readFileSync(trace, 'utf8'), 'x', name);
    }
    fs.unlinkSync(trace);
    assert.deepEqual(version(), initial);
    assert.ok(original.equals(fs.readFileSync(file)));
    const other = new (require('node:sqlite').DatabaseSync)(file);
    let position = 0;
    try {
      const append = other.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
        VALUES (?, ?, ?, 'user', 'Lake', datetime('now'))`);
      const publish = other.prepare("INSERT INTO history_trust VALUES (?, 'synthetic', 'released')");
      const update = other.prepare("UPDATE provider_accounts SET label = ? WHERE id = ?");
      async function during(name, change, retry = false) {
        gated();
        const args = name === 'search_history' ? { query: 'orchard' } : cases[name];
        const answer = call(name, args);
        const child = await ready();
        const timer = setInterval(() => {
          position++;
          for (const key of ['orchard', 'harbor']) {
            append.run(key + position, 'fake-' + key + '-segment', position);
            if (!change) publish.run(key + position);
          }
          update.run('Hill ' + position, clients[1].id);
        }, 50);
        try {
          await delay(300);
          change?.();
          await delay(300);
          if (retry) settings.execArgv = [];
          release(child);
          return await answer;
        } finally { clearInterval(timer); }
      }
      for (const name of [...Object.keys(cases), 'search_history']) success(await during(name));
      const message = project + '-message';
      const edit = other.prepare('UPDATE messages SET content = ? WHERE id = ?');
      const fresh = await during('get_messages', () => {
        edit.run('Removed', message);
        quarantine.release(other, conversation);
      }, true);
      assert.equal(success(fresh).items[0].content, 'Removed');
      assert.doesNotMatch(text(fresh), /Moon Orchard/);
      const heldPage = await during('get_messages', () => {
        other.prepare('DELETE FROM history_trust WHERE message_id = ?').run(message);
      }, true);
      assert.ok(success(heldPage).items.every(row => row.message_id !== message));
      const titles = await during('list_conversations', () => quarantine.hold(other, conversation), true);
      assert.deepEqual(success(titles).items, []);
      quarantine.release(other, conversation);
      async function changed(name, change) {
        gated();
        const answer = call(name, cases[name]);
        const child = await ready();
        change();
        settings.execArgv = [];
        release(child);
        return success(await answer);
      }
      const overview = await changed('enterprise_context', () => {
        other.prepare("UPDATE memory_entries SET content = 'Birch' WHERE id = ?").run(project + '-memory');
      });
      assert.equal(overview.memory[0].content, 'Birch');
      const renamed = await changed('enterprise_context', () =>
        other.prepare("UPDATE projects SET name = 'Birch' WHERE id = ?").run(project));
      assert.equal(renamed.projects[0].name, 'Birch');
      const checkpoint = await changed('enterprise_context', () =>
        other.prepare("UPDATE checkpoints SET objective = 'Lake' WHERE project_id = ?").run(project));
      assert.equal(checkpoint.projects[0].checkpoint.objective, 'Lake');
      const hidden = await changed('enterprise_context', () => quarantine.hold(other, conversation));
      assert.deepEqual(hidden.recent, []);
      quarantine.release(other, conversation);
      const health = await changed('health', () => quarantine.hold(other, conversation));
      assert.deepEqual(health.rows, []);
      quarantine.release(other, conversation);
      const page = await changed('get_messages', () => other.prepare('INSERT INTO local_only_messages VALUES (?)').run(message));
      assert.ok(page.items.every(row => row.message_id !== message));
      const memory = await changed('resume_context', () => {
        other.prepare("UPDATE memory_entries SET content = 'Lake Orchard' WHERE id = ?").run(project + '-memory');
      });
      assert.equal(memory.reference_material.memories[0].content, 'Lake Orchard');
      const state = await changed('get_working_state', () => {
        other.prepare("UPDATE checkpoints SET objective = 'Plan the lake' WHERE project_id = ?").run(project);
      });
      assert.equal(state.checkpoint.objective, 'Plan the lake');
      const list = await changed('list_project_files', () => other.exec('UPDATE project_files SET missing = 1'));
      assert.deepEqual(list.items, []);
      // A second edit during the retry must stop the reply.
      gated();
      const twice = call('get_memory', cases.get_memory);
      for (const value of ['Blue Orchard', 'Red Orchard']) {
        const child = await ready();
        // The first edit is the same length. Notes have no revision, so advance their update time.
        other.prepare('UPDATE memory_entries SET content = ?, updated_at = ? WHERE id = ?')
          .run(value, new Date().toISOString(), project + '-memory');
        release(child);
      }
      assert.equal(text(await twice), require('../../lib/hub/search-process').changed);
      const memories = await during('search_memory', () => {
        other.prepare("UPDATE memory_entries SET status = 'rejected' WHERE id = ?").run(project + '-memory');
      }, true);
      assert.deepEqual(success(memories).items, []);
      for (const change of [
        () => other.prepare('DELETE FROM access_grants WHERE provider_account_id = ?').run(account.id),
        () => { clients[0].revoked = true; }
      ]) {
        const result = await during('get_project', change);
        assert.equal(result.isError, true);
        assert.doesNotMatch(text(result), /orchard|timed out/i);
        grant(db, account.id, project);
      }
      clients[0].revoked = false;
    } finally { other.close(); }
    gated();
    const crashed = call('get_project', { project });
    process.kill(await ready(), 'SIGKILL');
    const failure = await crashed;
    assert.equal(failure.isError, true);
    assert.match(text(failure), /read stopped/);
    const stop = new AbortController();
    const cancelled = call('get_project', { project }, 0, stop.signal);
    const stopped = await ready();
    stop.abort();
    assert.equal(text(await cancelled), 'The read timed out.');
    assert.throws(() => process.kill(stopped, 0), { code: 'ESRCH' });
    settings.execArgv = [];
    success(await call('list_projects'));
    // Stop the actual worker with both slots occupied and a third request waiting.
    const active = { ...activation, run: 'lake', dir, pid: process.pid, port: 8787 };
    storage.saveState(active);
    storage.saveConfig({ ...storage.config(), clients: clients.map(client => ({
      ...client, name: 'Lake', created: client.last_used, revoked: false, redirects: ['https://example.invalid/callback']
    })) });
    const worker = require('node:child_process').fork(require.resolve('../../lib/remote/worker'), [], {
      env: { ...process.env, SPAR_REMOTE_WORKER: '1', SPAR_TEST_DISABLE_AUTO_PROBE: '1' },
      execArgv: [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '--require', __filename]
    });
    const closed = require('node:events').once(worker, 'close');
    const timer = setTimeout(() => worker.kill('SIGKILL'), 5000);
    try {
      worker.send({ type: 'init', activation: active, identity });
      const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spar_list_projects' } });
      const checkBusy = async (reqId, elapsedMs) => {
        const response = new Promise(resolve => worker.on('message', message => {
          if (message.type === 'response' && message.reqId === reqId) resolve(message);
        }));
        const request = () => worker.send({ type: 'request', raw, reqId, clientId: clients[0].id, elapsedMs });
        if (reqId === 'delivery') request();
        const child = reqId === 'delivery' && await ready();
        const wait = async () => {
          if (child) release(child);
          else request();
          return Promise.race([response, delay(1200).then(() => null)]);
        };
        const reply = reqId === 'queue' ? await wait() : await storage.lockAsync(wait, 'operation');
        assert.equal(reply?.status, 503);
        assert.equal(reply.headers['Retry-After'], '5');
        assert.equal(JSON.parse(reply.body).error.code, -32001);
      };
      await checkBusy('admission', 24800);
      await checkBusy('delivery', 24300);
      for (const client of clients) worker.send({ type: 'request', raw, reqId: client.id, clientId: client.id });
      const running = [await ready(), await ready()];
      await checkBusy('queue', 24800);
      assert.equal(storage.lock(() => true), true);
      worker.send({ type: 'stop' });
      assert.equal((await closed)[0], 0);
      for (const child of running) assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
    } finally {
      clearTimeout(timer);
      if (worker.exitCode === null) worker.kill('SIGKILL');
      await closed;
    }
    console.log('Remote reads stay responsive, bounded, current and read-only. All 15 replies match.');
  } finally { db.close(); }
}
