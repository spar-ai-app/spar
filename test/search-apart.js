'use strict';

// History and memory searches run in a child process: nothing else waits for them, they stop at the
// limit, and they see exactly what their server sees. Runs in its own process. All data is made up.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-search-apart-')));
process.env.HOME = process.env.USERPROFILE = root;
let remoteClient;
require('../lib/remote/oauth').createOAuth = () => ({ authenticate: () => remoteClient, challenge: 'Bearer', handle: (...args) => args[6](200, { signedIn: true }), sync: () => {} });
const { attachBridge } = require('../lib/remote/bridge');
const { storage } = require('../lib/remote/state');
const { openHub, addAccount, addProject, grant } = require('../lib/hub/store');
const { createTools } = require('../lib/hub/mcp-tools');
const { searchMessages } = require('../lib/hub/search');
const searchProcess = require('../lib/hub/search-process');
const { initialize, runScope, setRunsEverywhere } = require('../lib/hub/runs');
const recall = require('../lib/hub/recall');

const BIN = path.join(__dirname, '..', 'bin', 'spar.js');
const HOOK = require.resolve('./fakes/slow-search');
const gate = path.join(root, 'gate');
const hub = path.join(root, '.spar', 'hub');
const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
const date = '2026-12-01T10:00:00.000Z';
const ok = line => console.log(line);
const failures = [];
const point = async (name, check) => {
  try { await check(); ok(name); }
  catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}: ${String(error.message).split('\n').slice(0, 4).join(' ')}`);
  }
  finally { open(); await idle(); }
};
// Waits until no search holds or waits for the slot.
async function idle() {
  searchProcess.settings.execPath = process.execPath;
  searchProcess.settings.ms = 10_000;
  for (;;) {
    // The slot is freed just after the answer, so give that one more turn.
    try {
      await searchProcess.apart(idle.db, idle.job);
      return new Promise(setImmediate);
    }
    catch (error) { if (error.message !== searchProcess.busy) throw error; await delay(20); }
  }
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const closed = () => { fs.rmSync(gate, { force: true }); fs.rmSync(gate + '.pid', { force: true }); };
const open = () => fs.writeFileSync(gate, '');
// The process ID of a search child that is now inside its blocked statement.
async function blocked() {
  for (let i = 0; i < 1000; i++) {
    const pid = Number(fs.existsSync(gate + '.pid') && fs.readFileSync(gate + '.pid', 'utf8'));
    if (pid) return pid;
    await delay(10);
  }
  assert.fail('The search did not reach its statement.');
}
const soon = async (promise, what) => {
  const started = Date.now();
  let timer;
  const value = await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' waited')), 5000); })])
    .finally(() => clearTimeout(timer));
  assert.ok(Date.now() - started < 1000, `${what} took ${Date.now() - started} ms`);
  return value;
};
const body = result => result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);

function seed() {
  const db = openHub(hub);
  const reader = addAccount(db, 'local', 'Reader');
  const phone = addAccount(db, 'remote', 'Phone');
  const other = addAccount(db, 'claude-code', 'Coder');
  const garden = addProject(db, 'Garden');
  const shed = addProject(db, 'Shed');
  const attic = addProject(db, 'Attic');
  for (const project of [garden, shed]) for (const account of [reader, phone]) grant(db, account, project);
  grant(db, other, attic);
  const add = (id, project, { released = true, localOnly = false, account = reader, content } = {}) => {
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, project, 'Title ' + id, date, date);
    db.prepare(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, imported_from, created_at)
      VALUES (?, ?, ?, ?, 'app-export.json', ?)`).run(id, id, account, id, date);
    db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at) VALUES (?, ?, 0, 'user', ?, ?)`)
      .run(id, id, content ?? `marigold notes ${id} ` + 'marigold '.repeat(id.length % 4), date);
    db.prepare('INSERT OR REPLACE INTO history_trust VALUES (?, ?, ?)').run(id, 'synthetic', released ? 'released' : 'quarantined');
    if (localOnly) db.prepare('INSERT INTO local_only_messages VALUES (?)').run(id);
    db.prepare(`INSERT INTO memory_entries (id, project_id, scope, kind, status, content, source_message_id, created_at, updated_at)
      VALUES (?, ?, 'project', 'fact', ?, ?, ?, ?, ?)`).run('m-' + id, project, released ? 'verified' : 'pending', `marigold fact ${id}`, id, date, date);
  };
  for (let i = 0; i < 6; i++) add('garden-' + i, garden);
  add('shed-released', shed, { account: other });
  add('shed-held', shed, { released: false });
  add('garden-local', garden, { localOnly: true });
  add('attic-hidden', attic, { account: other });
  add('one-tulip', garden, { content: 'a single tulip note' });
  return { db, reader, phone, garden, shed };
}

// The remote server of a private bridge, in this process, with the owner's selection when given.
function phoneServer(db, phone) {
  const activation = { mode: 'PRIVATE', run: 'test-run', pid: process.pid, dir: hub, port: 1 };
  remoteClient = { id: phone, approved: true, revoked: false, images: false, last_used: new Date().toISOString() };
  let held = false;
  const lock = work => {
    if (held) throw Object.assign(new Error('Another remote operation is in progress.'), { code: 'REMOTE_BUSY' });
    held = true;
    try { return work(); } finally { held = false; }
  };
  const store = { state: () => ({ ...activation }), lock, config: () => ({ clients: [remoteClient] }),
    saveConfig() {}, audit() {} };
  const server = new EventEmitter();
  attachBridge(server, { activation, db, identity: null, store, issuer: 'https://bridge.test', local: 'http://127.0.0.1:1',
    print() {}, checkPrivate() {}, stops: new Set() });
  let next = 0;
  const post = (url, type, text) => new Promise(resolve => {
    const req = Readable.from([Buffer.from(text)]);
    Object.assign(req, { url, method: 'POST', complete: true,
      headers: { host: 'bridge.test', 'content-type': type, authorization: 'Bearer test' } });
    const res = new EventEmitter();
    res.writeHead = () => {};
    res.end = text => { res.writableEnded = true; resolve(JSON.parse(text)); res.emit('finish'); };
    res.destroy = () => resolve({});
    server.emit('request', req, res);
  });
  const send = (method, params) => post('/mcp', 'application/json', JSON.stringify({ jsonrpc: '2.0', id: ++next, method, params }));
  const tool = async (name, args) => body((await send('tools/call', { name: 'spar_' + name, arguments: args })).result);
  return { send, tool, post, lock };
}

// A spar mcp server over stdio, as a desktop app or a recall player runs it.
function desktop(args, env) {
  const child = spawn(process.execPath, [...flags, '--require', HOOK, BIN, 'mcp', ...args],
    { env: { ...process.env, SPAR_HUB_DIR: hub, SPAR_TEST_GATE: gate, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  const order = [];
  createInterface({ input: child.stdout }).on('line', line => {
    const reply = JSON.parse(line);
    order.push(reply.id);
    waiting.get(reply.id)?.(reply);
  });
  let next = 0;
  const send = (method, params) => new Promise(resolve => {
    waiting.set(++next, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n');
  });
  const tool = async (name, args) => body((await send('tools/call', { name: 'spar_' + name, arguments: args })).result);
  const end = () => new Promise(resolve => { child.once('close', resolve); child.stdin.end(); });
  const kill = () => new Promise(resolve => { child.once('close', resolve); child.kill('SIGTERM'); });
  return { send, tool, end, kill, ready: () => send('initialize', { protocolVersion: '2025-06-18' }) };
}

(async () => {
  const { db, reader, phone, garden, shed } = seed();
  idle.db = db;
  idle.job = { kind: 'hits', name: 'searchMessages', accountId: reader, query: 'marigold', options: {} };
  try {
    const query = { query: 'marigold' };
    const inline = (account, options) => {
      const tools = createTools(db, db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(account), options);
      return (name, args) => tools.get('spar_' + name).run(args);
    };
    const local = inline(reader, {});
    const apart = inline(reader, { apart: {} });

    // Totals: exact when every hit fits, null with has_more when not. Nothing is counted.
    const all = local('search_history', { ...query, limit: 100 });
    assert.deepEqual([all.total, all.has_more], [all.items.length, false]);
    const first = local('search_history', { ...query, limit: 3 });
    assert.deepEqual([first.items.length, first.total, first.has_more], [3, null, true]);
    const last = local('search_history', { ...query, limit: 3, offset: all.total - 2 });
    assert.deepEqual([last.items.length, last.total, last.has_more], [2, all.total, false]);
    const exactly = local('search_history', { ...query, limit: all.total });
    assert.deepEqual([exactly.total, exactly.has_more], [all.total, false]);
    const past = local('search_history', { ...query, offset: 500 });
    assert.deepEqual([past.items.length, past.total, past.has_more], [0, null, false]);
    assert.equal(local('search_history', { query: 'nothingatall' }).total, 0);
    ok('search totals are exact when every hit fits and null when more follow');

    // Same hits and order apart as in the server's own connection, on every view of the hub.
    for (const name of ['search_history', 'search_memory']) {
      for (const args of [query, { ...query, project: 'Shed' }, { ...query, limit: 3, offset: 2 }]) {
        assert.deepEqual(await apart(name, args), local(name, args), name);
      }
    }
    assert.ok(all.items.some(item => item.message_id === 'garden-local'));
    assert.ok(!all.items.some(item => item.message_id === 'shed-held'), 'a held chat is in no tool search, the owner\'s included');
    assert.ok(!all.items.some(item => item.message_id === 'attic-hidden'));
    ok('searches run apart give the same hits in the same order');

    // A private bridge narrowed to one project: the child is narrowed the same way.
    const store = storage();
    const { db: selected } = store.openPrivate(hub, garden, false, true, false);
    const phoneTools = createTools(selected, selected.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(phone), { remote: true });
    const server = phoneServer(selected, phone);
    const onPhone = await server.tool('search_history', { ...query, limit: 100 });
    assert.deepEqual(onPhone, JSON.parse(JSON.stringify(phoneTools.get('spar_search_history').run({ ...query, limit: 100 }))));
    assert.deepEqual(onPhone.items.map(item => item.message_id).sort(), Array.from({ length: 6 }, (_, i) => 'garden-' + i));
    const memory = await server.tool('search_memory', query);
    assert.ok(memory.items.length && memory.items.every(item => item.project === 'Garden' && item.status === 'verified'));
    selected.close();
    ok('the remote server keeps the owner selection, local-only and held rules apart');

    // A connection that may read no project gets the reason with its empty list, through the bridge and the child.
    const stranger = addAccount(db, 'remote', 'New phone');
    const bare = await phoneServer(db, stranger).tool('search_history', query);
    assert.deepEqual([bare.items, bare.hint], [[], require('../lib/hub/search').noProjectHint], JSON.stringify(bare));
    const reading = await phoneServer(db, phone).tool('search_history', { query: 'nothingatall' });
    assert.deepEqual([reading.items, reading.hint], [[], undefined], JSON.stringify(reading));
    ok('a remote search of a connection that may read no project says so');

    // The remote server answers everything else while a search is stuck in one SQLite statement.
    const phoneView = phoneServer(db, phone);
    process.env.SPAR_TEST_GATE = gate;
    searchProcess.settings.execArgv = ['--require', HOOK];
    searchProcess.settings.ms = 2500;
    closed();
    const started = Date.now();
    const slow = phoneView.tool('search_history', query);
    const pid = await blocked();
    await soon(phoneView.send('ping', {}), 'ping');
    assert.ok((await soon(phoneView.tool('list_projects', {}), 'list_projects')).items.length);
    // Cancel, sign-in and approval: none waits for the search, and the lock an approval takes is free.
    await soon(phoneView.tool('cancel_run', { run_id: '00000000-0000-0000-0000-000000000000' }), 'cancel');
    assert.deepEqual(await soon(phoneView.post('/token', 'application/x-www-form-urlencoded', 'a=b'), 'sign-in'), { signedIn: true });
    assert.equal(phoneView.lock(() => 'approved'), 'approved');
    assert.equal((await slow).error, searchProcess.timedOut);
    const took = Date.now() - started;
    assert.ok(took >= 2400 && took < 5000, `the limit took ${took} ms`);
    assert.equal(alive(pid), false);
    ok('a stuck remote search blocks nothing, also not cancel, sign-in or approval, and the limit ends its process');
    open();
    assert.ok((await phoneView.tool('search_history', query)).items.length);
    ok('the next search works');

    searchProcess.settings.ms = 10_000;
    closed();
    const revoked = phoneView.tool('search_history', query);
    await blocked();
    db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id = ?').run(phone, shed);
    open();
    const late = await revoked;
    assert.ok(late.error && !JSON.stringify(late).includes('marigold'), JSON.stringify(late));
    grant(db, phone, shed);
    closed();
    const gone = phoneView.tool('search_history', query);
    await blocked();
    remoteClient.revoked = true;
    open();
    assert.ok(!JSON.stringify(await gone).includes('marigold'));
    remoteClient.revoked = false;
    ok('a grant or connection taken away while a search runs gives no text');

    // The desktop connector.
    closed();
    const app = desktop(['--as', 'Reader'], { SPAR_TEST_SEARCH_MS: '2500' });
    await app.ready();
    const stuck = app.tool('search_history', query);
    const appPid = await blocked();
    await soon(app.send('ping', {}), 'desktop ping');
    assert.ok((await soon(app.tool('list_projects', {}), 'desktop list_projects')).items.length);
    const waiters = Array.from({ length: 7 }, (_, i) => app.tool(i % 2 === 0 ? 'search_memory' : 'search_history', query));
    assert.equal((await soon(app.tool('search_memory', query), 'desktop ninth search')).error, searchProcess.busy);
    await soon(app.tool('cancel_run', { run_id: '00000000-0000-0000-0000-000000000000' }), 'desktop cancel');
    assert.equal((await stuck).error, searchProcess.timedOut);
    assert.equal(alive(appPid), false);
    // A waiting one that never ran inside its own limit is told that the server was busy.
    for (const waiter of waiters) assert.ok([searchProcess.busy, searchProcess.timedOut].includes((await waiter).error));
    open();
    assert.ok((await app.tool('search_memory', query)).items.length);
    // Input that ends while a search runs still gets its answer.
    closed();
    const lastSearch = app.tool('search_history', query);
    await blocked();
    const ended = app.end();
    open();
    assert.ok((await lastSearch).items.length);
    await ended;
    ok('the desktop connector answers others, stops at the limit and serves the next search');

    // The recall server a player uses during a match: one project, apart.
    closed();
    open();
    const player = desktop([`--recall=${garden}`, '--as=Reader'], {});
    await player.ready();
    const found = (await player.tool('search_history', query)).result;
    assert.ok(found.items.length && found.items.every(item => item.project === 'Garden' && item.excerpt.includes('marigold')));
    assert.ok((await player.tool('search_memory', query)).result.items.length);
    const key = 'sk-ant-api03-' + 'q'.repeat(80);
    const hit = (await player.tool('search_history', query)).result.items[0].conversation_id;
    // A new title takes the chat's release away, so release it again.
    const retitle = title => {
      db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(title, hit);
      db.prepare('INSERT OR REPLACE INTO history_trust VALUES (?, ?, ?)').run(hit, 'synthetic', 'released');
    };
    retitle('Key ' + key);
    const titled = (await player.tool('search_history', query)).result;
    assert.ok(!JSON.stringify(titled).includes(key));
    assert.equal(titled.items.find(item => item.conversation_id === hit)?.conversation, 'Key [redacted]');
    retitle('Title ' + hit);
    await player.end();
    ok('a recall server searches apart and stays on its one project');

    // The join with password masking: a search excerpt that SQLite cuts inside a credential of the
    // match, which only the match's fingerprints know, is masked in the child too.
    await point('an excerpt from a recall server search hides a credential the window cuts', async () => {
      const secret = Array.from({ length: 40 }, (_, i) => 'quartz' + i).join(' ');
      process.env.SPAR_TEST_SECRET_TOKEN = secret;
      let file;
      try {
        file = recall.prepareRecall({ selector: 'Garden', folder: root, players: [{ id: 'Reader', provider: 'local' }], task: 'x' })
          .server('Reader', 'k').args.find(arg => arg.startsWith('--redact-file='));
      } finally { delete process.env.SPAR_TEST_SECRET_TOKEN; }
      assert.ok(file);
      db.prepare("INSERT INTO messages (id, segment_id, position, role, content, created_at) VALUES ('cut', 'garden-0', 1, 'user', ?, ?)")
        .run('zebrafinch ' + secret, date);
      db.prepare("INSERT OR REPLACE INTO history_trust VALUES ('cut', 'synthetic', 'released')").run();
      const server = desktop([`--recall=${garden}`, '--as=Reader', file], {});
      try {
        await server.ready();
        const { items } = (await server.tool('search_history', { query: 'zebrafinch' })).result;
        assert.equal(items.length, 1);
        assert.ok(!/quartz\d/.test(items[0].excerpt), items[0].excerpt);
      } finally {
        await server.end();
        db.prepare("DELETE FROM messages WHERE id = 'cut'").run();
      }
    });

    await point('a held chat is in no search through a recall server or a remote child', async () => {
      const add = db.prepare("INSERT INTO messages (id, segment_id, position, role, content, created_at) VALUES (?, 'garden-0', ?, 'user', ?, ?)");
      add.run('quokka-held', 2, 'quokka held', date);
      add.run('quokka-released', 3, 'quokka released', date);
      db.prepare("INSERT OR REPLACE INTO history_trust VALUES ('quokka-released', 'synthetic', 'released')").run();
      const server = desktop([`--recall=${garden}`, '--as=Reader'], {});
      try {
        await server.ready();
        const ids = found => found.items.map(item => item.message_id);
        assert.deepEqual(ids((await server.tool('search_history', { query: 'quokka' })).result), ['quokka-released']);
        const account = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(reader);
        const tools = createTools(db, account, { remote: true, apart: {} });
        assert.deepEqual(ids(await tools.get('spar_search_history').run({ query: 'quokka' })), ['quokka-released']);
      } finally {
        await server.end();
        db.prepare("DELETE FROM messages WHERE id IN ('quokka-held', 'quokka-released')").run();
      }
    });

    // Terminal search.
    const cli = (args, env = {}) => spawnSync(process.execPath, [...flags, '--require', HOOK, BIN, ...args],
      { encoding: 'utf8', env: { ...process.env, SPAR_HUB_DIR: hub, SPAR_TEST_GATE: gate, ...env } });
    const printed = cli(['history', 'search', 'marigold', '--as', 'Reader', '--limit', '4']);
    assert.equal(printed.status, 0, printed.stderr);
    assert.deepEqual(JSON.parse(printed.stdout).map(row => row.message_id),
      searchMessages(db, reader, 'marigold', { limit: 4 }).map(row => row.message_id));
    assert.match(printed.stderr, /More results match/);
    assert.doesNotMatch(cli(['memory', 'search', 'marigold', '--as', 'Reader', '--limit', '100']).stderr, /More results/);
    closed();
    const hung = cli(['history', 'search', 'marigold', '--as', 'Reader'], { SPAR_TEST_SEARCH_MS: '1000' });
    assert.notEqual(hung.status, 0);
    assert.ok(hung.stderr.includes(searchProcess.timedOut) || hung.stdout.includes(searchProcess.timedOut), hung.stderr);
    assert.equal(alive(Number(fs.readFileSync(gate + '.pid', 'utf8'))), false);
    ok('terminal search has the same hits, limit and message');

    // Recall before a terminal match.
    const options = { selector: 'Garden', folder: root, players: [{ id: 'Reader', provider: 'local' }], task: 'marigold garden notes' };
    process.env.SPAR_HUB_DIR = hub;
    open();
    const direct = recall.prepareRecall(options);
    const limited = await recall.prepareRecallLimited(options);
    assert.ok(limited.body.includes('marigold') && !limited.timedOut);
    assert.equal(limited.body, direct.body);
    assert.deepEqual(limited.items, direct.items);
    closed();
    searchProcess.settings.ms = 1000;
    const without = await recall.prepareRecallLimited(options);
    assert.deepEqual([without.body, without.timedOut, without.project.name], ['', true, 'Garden']);
    assert.match(recall.timedOutNotice(), /took longer than 1 seconds, so this starts without it/);
    assert.equal(alive(Number(fs.readFileSync(gate + '.pid', 'utf8'))), false);
    ok('a match waits no longer than the limit for recall and says it starts without it');

    // Recall before a connector run: built apart, so the server answers meanwhile.
    if (process.platform !== 'win32') {
      initialize(db);
      setRunsEverywhere(db, reader, false);
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(reader, garden, runScope);
      fs.mkdirSync(path.join(root, '.spar', 'profiles', 'claude-second'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(root, '.spar', 'lockdown-probes.json'), JSON.stringify([{ provider: 'claude', platform: process.platform,
        recipe: require('../lib/connector-recipes').recipes.claude.id, version: 'fake-claude 1.0', passed: true }]), { mode: 0o600 });
      const runs = desktop(['--as', 'Reader'], { SPAR_TEST_SEARCH_MS: '3000', SPAR_TEST_DISABLE_API_KEYCHAIN: '1', SPAR_TEST_DISABLE_AUTO_PROBE: '1',
        ...require('./player-env').fixture, FAKE_STATE: root, FAKE_CLAUDE_AUTH_METHOD: 'claude.ai',
        CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
        PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH });
      await runs.ready();
      const plan = () => runs.tool('plan_run', { project: 'Garden', task: 'marigold garden notes', players: ['claude', 'claude@second'], turns: 2, recall: true });
      // This test starts the same task more often than the loop guard allows.
      require('../lib/hub/run-guards').configure(db, ['loop', '50']);
      const ended = async id => {
        for (let i = 0; i < 20; i++) {
          if ((await runs.tool('get_run', { run_id: id, wait_seconds: 50, progress: false })).status !== 'running') return;
        }
        assert.fail('the run did not end');
      };
      const planned = await plan();
      assert.ok(planned.plan_id, JSON.stringify(planned));
      await point('a connector run drops a brief whose text was kept local or whose grant went while it was built', async () => {
        for (const change of [
          () => db.exec('INSERT INTO local_only_messages SELECT id FROM messages WHERE id NOT IN (SELECT message_id FROM local_only_messages)'),
          () => db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id = ?').run(reader, garden)
        ]) {
          const mine = await plan();
          closed();
          const starting = runs.tool('start_run', { plan_id: mine.plan_id, progress: false });
          await blocked();
          await soon(runs.send('ping', {}), 'ping during recall');
          change();
          open();
          const started = await starting;
          db.exec("DELETE FROM local_only_messages WHERE message_id <> 'garden-local'");
          grant(db, reader, garden);
          assert.ok(started.run_id, JSON.stringify(started));
          await ended(started.run_id);
          assert.ok(started.notices.includes(recall.droppedNotice), JSON.stringify(started.notices));
          const sent = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(started.run_id).raw_json;
          assert.ok(!sent.includes('marigold notes garden-') && !sent.includes('marigold fact'), 'old recalled text reached a player');
        }
      });
      const prompts = () => fs.readdirSync(root).filter(name => /^prompt-\d+\.md$/.test(name));
      const sentSince = before => prompts().filter(name => !before.includes(name)).map(name => fs.readFileSync(path.join(root, name), 'utf8')).join('\n');
      const quoted = /marigold (notes garden-|fact)/;
      await point('a good brief is kept and reaches the player', async () => {
        const mine = await plan();
        const before = prompts();
        open();
        const started = await runs.tool('start_run', { plan_id: mine.plan_id, progress: false });
        assert.ok(started.run_id, JSON.stringify(started));
        await ended(started.run_id);
        assert.ok(started.notices.some(notice => notice.startsWith('Used ')), JSON.stringify(started.notices));
        assert.match(sentSince(before), quoted);
      });
      const unfiled = () => db.prepare('INSERT INTO access_grants VALUES (?, NULL, ?)').run(reader, date);
      const filed = () => db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id IS NULL').run(reader);
      for (const [name, prepare, change] of [['widened', filed, unfiled], ['narrowed', unfiled, filed]]) {
        await point(`a scope that ${name} while the brief was built drops it and the run still starts`, async () => {
          prepare();
          const mine = await plan();
          const before = prompts();
          closed();
          const starting = runs.tool('start_run', { plan_id: mine.plan_id, progress: false });
          await blocked();
          change();
          open();
          const started = await starting;
          assert.ok(started.run_id, JSON.stringify(started));
          await ended(started.run_id);
          assert.ok(started.notices.includes(recall.droppedNotice), JSON.stringify(started.notices));
          assert.doesNotMatch(sentSince(before), quoted);
        });
        filed();
      }
      // The join of this search with held history: the same rules in the child and in the last check.
      const excerpt = /marigold notes garden-/;
      const chats = db.prepare("SELECT id FROM conversations WHERE project_id = ? AND id LIKE 'garden-%'").all(garden).map(row => row.id);
      const holdAll = () => { for (const id of chats) require('../lib/hub/quarantine').hold(db, id); };
      const releaseAll = () => { for (const id of chats) db.prepare('INSERT OR REPLACE INTO history_trust VALUES (?, ?, ?)').run(id, 'synthetic', 'released'); };
      const runWith = async change => {
        const mine = await plan();
        const before = prompts();
        if (change) closed(); else open();
        const starting = runs.tool('start_run', { plan_id: mine.plan_id, progress: false });
        if (change) { await blocked(); change(); open(); }
        const started = await starting;
        assert.ok(started.run_id, JSON.stringify(started));
        await ended(started.run_id);
        return { notices: started.notices, sent: sentSince(before) };
      };
      await point('a held chat is in no search through the child and in no brief', async () => {
        open();
        const hits = async () => (await runs.tool('search_history', { query: 'marigold', limit: 100 })).items.map(item => item.message_id);
        assert.ok((await hits()).includes('garden-2'));
        assert.match((await runWith()).sent, excerpt);
        holdAll();
        try {
          assert.deepEqual((await hits()).filter(id => id.startsWith('garden-')), []);
          const { sent } = await runWith();
          assert.ok(sent.length);
          assert.doesNotMatch(sent, excerpt);
        } finally { releaseAll(); }
      });
      await point('a chat held again between build and start drops the brief', async () => {
        try {
          const { notices, sent } = await runWith(holdAll);
          assert.ok(notices.includes(recall.droppedNotice), JSON.stringify(notices));
          assert.doesNotMatch(sent, excerpt);
        } finally { releaseAll(); }
      });
      await point('a checkpoint that is held between build and start drops the brief', async () => {
        db.prepare("INSERT INTO checkpoints VALUES ('saved', NULL, ?, 'tulip checkpoint objective', '[]', '[]', '[]', '[]', '[]', '[]', '[]', ?, ?)")
          .run(garden, reader, date);
        try {
          assert.match((await runWith()).sent, /tulip checkpoint objective/);
          // Marked as come from an import: held until the owner approves it.
          const { notices, sent } = await runWith(() => db.exec("INSERT INTO import_keys VALUES ('checkpoint', 'elsewhere', 'saved')"));
          assert.ok(notices.includes(recall.droppedNotice), JSON.stringify(notices));
          assert.doesNotMatch(sent, /tulip checkpoint objective/);
        } finally {
          db.exec("DELETE FROM import_keys WHERE local_id = 'saved'; DELETE FROM checkpoints WHERE id = 'saved'");
        }
      });
      closed();
      const begun = await runs.tool('start_run', { plan_id: planned.plan_id, progress: false });
      assert.ok(begun.run_id, JSON.stringify(begun));
      assert.ok(begun.notices.some(notice => /Recall took longer than 3 seconds, so this starts without it/.test(notice)), JSON.stringify(begun));
      assert.equal(alive(Number(fs.readFileSync(gate + '.pid', 'utf8'))), false);
      open();
      await ended(begun.run_id);
      await point('a phone connector run builds recall apart and drops a brief that lost its source', async () => {
        const fixture = { ...require('./player-env').fixture, FAKE_STATE: root, FAKE_CLAUDE_AUTH_METHOD: 'claude.ai',
          CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'), SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
          SPAR_TEST_DISABLE_AUTO_PROBE: '1', PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH };
        const before = Object.fromEntries(Object.keys(fixture).map(key => [key, process.env[key]]));
        Object.assign(process.env, fixture);
        try {
          db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(phone, garden, runScope);
          const view = phoneServer(db, phone);
          const mine = await view.tool('plan_run', { project: 'Garden', task: 'marigold garden notes', players: ['claude', 'claude@second'], turns: 2, recall: true });
          assert.ok(mine.plan_id, JSON.stringify(mine));
          process.env.SPAR_TEST_GATE = gate;
          searchProcess.settings.execArgv = ['--require', HOOK];
          closed();
          const starting = view.tool('start_run', { plan_id: mine.plan_id, progress: false });
          await blocked();
          await soon(view.send('ping', {}), 'phone ping during recall');
          db.exec('INSERT INTO local_only_messages SELECT id FROM messages WHERE id NOT IN (SELECT message_id FROM local_only_messages)');
          open();
          const started = await starting;
          db.exec("DELETE FROM local_only_messages WHERE message_id <> 'garden-local'");
          assert.ok(started.run_id, JSON.stringify(started));
          for (let i = 0; (await view.tool('get_run', { run_id: started.run_id, wait_seconds: 50, progress: false })).status === 'running'; i++) {
            assert.ok(i < 20, 'the run did not end');
          }
          assert.ok(started.notices.includes(recall.droppedNotice), JSON.stringify(started.notices));
        } finally {
          for (const [key, value] of Object.entries(before)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
          }
        }
      });
      if (process.platform !== 'win32') await point('stopping a server ends a recall that is being built', async () => {
        const mine = await plan();
        closed();
        void runs.tool('start_run', { plan_id: mine.plan_id, progress: false });
        const pid = await blocked();
        const stopped = Date.now();
        await runs.kill();
        for (let i = 0; alive(pid) && i < 200; i++) await delay(20);
        assert.ok(!alive(pid) && Date.now() - stopped < 1500, `stopping took ${Date.now() - stopped} ms`);
      });
      ok('a connector run builds recall apart, refuses a narrowed grant and starts without a recall that is too slow');
    }

    // Terminal recall: every player's rights and every quoted row are asked again.
    process.env.SPAR_HUB_DIR = hub;
    const secondPlayer = addAccount(db, 'local', 'Second');
    grant(db, secondPlayer, garden);
    const two = { ...options, players: [...options.players, { id: 'Second', provider: 'local' }] };
    await point('terminal recall drops a brief a second player may no longer read, or whose text was held', async () => {
      for (const [change, undo] of [
        [() => db.prepare('DELETE FROM access_grants WHERE provider_account_id = ?').run(secondPlayer), () => grant(db, secondPlayer, garden)],
        [() => db.exec("UPDATE history_trust SET trust = 'quarantined' WHERE message_id LIKE 'garden-%'"),
          () => db.exec("UPDATE history_trust SET trust = 'released' WHERE message_id LIKE 'garden-%'")]
      ]) {
        closed();
        const building = recall.prepareRecallLimited(two);
        await blocked();
        change();
        open();
        const dropped = await building;
        undo();
        assert.deepEqual([dropped.body, dropped.dropped, dropped.items.message_ids], ['', true, []]);
        // Asked again where the match starts.
        const kept = await recall.prepareRecallLimited(two);
        assert.ok(kept.body.includes('marigold'));
        change();
        assert.equal(kept.recheck(), true);
        undo();
        assert.equal(kept.body, '');
      }
    });

    // One limit from arrival, admission first, one owner per slot.
    searchProcess.settings.execArgv = ['--require', HOOK];
    const { job } = idle;
    const run = () => searchProcess.apart(db, job);
    const ends = promise => promise.then(() => 'answered', error => error.message);
    const busyFor = ms => { const end = Date.now() + ms; while (Date.now() < end); };
    await point('seven searches wait, a ninth is busy at once without reading anything', async () => {
      closed();
      const first = run();
      await blocked();
      const waiting = Array.from({ length: 7 }, () => ends(run()));
      let read = 0;
      const spy = { prepare: sql => { read++; return db.prepare(sql); } };
      assert.equal(await soon(ends(searchProcess.apart(spy, job)), 'the ninth search'), searchProcess.busy);
      assert.equal(read, 0, 'a refused search read the connection');
      open();
      assert.equal((await first).rows.length > 0, true);
      assert.deepEqual(await Promise.all(waiting), Array(7).fill('answered'));
    });
    await point('preparation counts into the limit and a late answer is refused', async () => {
      searchProcess.settings.ms = 400;
      const slowRead = { prepare: sql => { busyFor(500); return db.prepare(sql); } };
      assert.equal(await ends(searchProcess.apart(slowRead, job)), searchProcess.timedOut);
      searchProcess.settings.ms = 1500;
      const late = ends(run());
      await delay(20);
      busyFor(2500);
      assert.equal(await late, searchProcess.timedOut);
    });
    await point('a slow next search does not time out the finished one', async () => {
      searchProcess.settings.ms = 2000;
      closed();
      const first = ends(run());
      await blocked();
      const second = ends(searchProcess.apart({ prepare: sql => { busyFor(1500); return db.prepare(sql); } }, job));
      open();
      assert.equal(await first, 'answered');
      await second;
    });
    await point('a search whose preparation used up the limit starts no process', async () => {
      const { ChildProcess } = require('node:child_process');
      const spawn = ChildProcess.prototype.spawn;
      let started = 0;
      ChildProcess.prototype.spawn = function (...args) { started++; return spawn.apply(this, args); };
      try {
        searchProcess.settings.ms = 400;
        assert.equal(await ends(searchProcess.apart({ prepare: sql => { busyFor(500); return db.prepare(sql); } }, job)), searchProcess.timedOut);
        assert.equal(started, 0);
      } finally { ChildProcess.prototype.spawn = spawn; }
    });
    const { DatabaseSync } = require('node:sqlite');
    const prepare = DatabaseSync.prototype.prepare;
    const patched = async (patch, work) => {
      DatabaseSync.prototype.prepare = function (sql) { patch(sql); return prepare.call(this, sql); };
      try { return await work(); } finally { DatabaseSync.prototype.prepare = prepare; }
    };
    await point('the terminal limit counts from the start, before the hub is first opened', async () => {
      searchProcess.settings.ms = 3000;
      open();
      let slowed = false;
      const late = await patched(() => { if (!slowed) busyFor(3200); slowed = true; }, () => recall.prepareRecallLimited(two));
      assert.deepEqual([late.body, late.timedOut], ['', true]);
    });
    await point('a last check that ends past the limit gives no brief and the match goes on', async () => {
      searchProcess.settings.ms = 4000;
      open();
      let slowed = false;
      const late = await patched(sql => {
        if (!slowed && sql.includes('FROM memory_entries e WHERE e.id = ?')) { slowed = true; busyFor(4200); }
      }, () => recall.prepareRecallLimited(two));
      assert.equal(slowed, true);
      assert.deepEqual([late.body, late.timedOut, late.skipped, late.project.name], ['', true, recall.timedOutNotice(), 'Garden']);
      assert.equal(late.recheck(), false);
    });
    await point('a brief that was left out is not checked again', async () => {
      searchProcess.settings.ms = 1000;
      closed();
      const skipped = await recall.prepareRecallLimited(two);
      assert.equal(skipped.timedOut, true);
      let reads = 0;
      await patched(() => { reads++; throw new Error('unreadable'); }, () => assert.equal(skipped.recheck(), false));
      assert.equal(reads, 0);
    });
    await point('a hub that cannot be read at the last check drops the brief and lets the match go on', async () => {
      searchProcess.settings.ms = 10_000;
      open();
      const kept = await recall.prepareRecallLimited(two);
      assert.ok(kept.body.includes('marigold'));
      await patched(() => { throw new Error('unreadable'); }, () => assert.equal(kept.recheck(), true));
      assert.deepEqual([kept.body, kept.dropped], ['', true]);
    });
    await point('a child that cannot start frees only its own slot', async () => {
      searchProcess.settings.execPath = path.join(root, 'no-node-here');
      const failing = ends(run());
      searchProcess.settings.execPath = process.execPath;
      closed();
      const next = ends(run());
      assert.notEqual(await failing, 'answered');
      await blocked();
      await delay(100);
      const others = Array.from({ length: 7 }, () => run()).map(ends);
      assert.equal(await soon(ends(run()), 'a ninth search'), searchProcess.busy);
      open();
      await next;
      await Promise.all(others);
    });
    await point('an empty file name is refused', async () => {
      const memory = new DatabaseSync(':memory:');
      assert.match(await ends(searchProcess.apart(memory, job)), /needs a hub file/);
      memory.close();
    });
    await point('stopping a server ends a running and a waiting recall or search', async () => {
      if (process.platform === 'win32') return;
      const server = desktop(['--as', 'Reader'], { SPAR_TEST_SEARCH_MS: '8000' });
      await server.ready();
      closed();
      void server.tool('search_history', query);
      const running = await blocked();
      void server.tool('search_memory', query);
      await soon(server.send('ping', {}), 'ping');
      const stopped = Date.now();
      await server.kill();
      for (let i = 0; alive(running) && i < 100; i++) await delay(20);
      assert.ok(!alive(running) && Date.now() - stopped < 3000, `stopping took ${Date.now() - stopped} ms`);
    });

    // No history: nothing is started.
    closed();
    process.env.SPAR_HUB_DIR = path.join(root, 'absent');
    await assert.rejects(recall.prepareRecallLimited(options), /Recall has nothing to read/);
    assert.equal(cli(['history', 'search', 'marigold', '--as', 'Reader'], { SPAR_HUB_DIR: path.join(root, 'none') }).status === 0, false);
    assert.equal(fs.existsSync(gate + '.pid'), false);
    ok('with no history no search process is started');

    // Readable rows are worked out once per search: the same answers, far fewer rule checks.
    await point('a search that starts from the readable rows answers as asking every match did', async () => {
      const made = path.join(root, 'made-up');
      const readable = require('./search-readable');
      const accounts = readable.build(made, 3000);
      readable.compare(made, accounts);
      readable.covered(made, accounts);
      readable.unindexed(made, accounts);
      readable.full(made);
      readable.scoped(made, accounts);
      await readable.masked(made, accounts);
    });
    assert.deepEqual(failures, []);
  } finally {
    open();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
}).then(() => { done = true; });
let done = false;
process.on('exit', code => { if (!code && !done) { console.error('the test stopped before its end'); process.exitCode = 1; } });
