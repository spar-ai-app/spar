'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
try { require('node:sqlite'); } catch { console.log('skipped: no node:sqlite'); process.exit(0); }
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-overview-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.SPAR_HUB_DIR = path.join(home, '.spar', 'hub');
delete process.env.SPAR_PLAYER;
if (process.platform === 'win32') require('../../lib/players').privateWindowsStorage(path.join(home, '.spar'));
const { openHub, addAccount, now } = require('../../lib/hub/store');
const { createTools, listLimits } = require('../../lib/hub/mcp-tools');
const { createCheckpoint } = require('../../lib/hub/continuity');
const { visibleRemoteTools, createMcpHandler } = require('../../lib/remote/bridge');
const db = openHub();
async function main() {
  const client = { id: addAccount(db, 'remote', 'Reader'), provider: 'remote' };
  const tools = createTools(db, client, { remote: true });
  for (const name of ['spar_health', 'spar_enterprise_context']) {
    assert.ok(tools.has(name), name);
    assert.ok(createTools(db, client, { local: true }).has(name));
    for (const mode of ['PRIVATE', 'RUNS']) {
      assert.equal(visibleRemoteTools({ db, mode, client }).some(t => t.name === name), mode === 'PRIVATE');
    }
  }
  const health = (cursor = 0) => tools.get('spar_health').run({ cursor });
  const context = (budget_tokens, project) => tools.get('spar_enterprise_context').run({ budget_tokens, project });
  const date = now();
  const run = (sql, ...params) => db.prepare(sql).run(...params);
  for (const p of ['Maple', 'Hidden']) {
    run("INSERT INTO projects VALUES (?, ?, '', ?, ?)", p, p, date, date);
    for (const status of ['verified', 'pending', 'rejected']) {
      run("INSERT INTO memory_entries(id,scope,project_id,kind,status,content,created_at,updated_at) VALUES (?, 'project', ?, 'fact', ?, ?, ?, ?)",
        p + status, p, status, p + status + ' text', date, date);
    }
    run("INSERT INTO access_grants VALUES (?, ?, ?)", client.id, p, date);
    createCheckpoint(db, client.id, { project: p, objective: p + ' objective' }, undefined);
  }
  run('DELETE FROM access_grants WHERE provider_account_id=? AND project_id=?', client.id, 'Hidden');
  const web = [];
  function source(i, extra = {}) {
    const label = 'Source' + i + '@example.org';
    web.push({ provider: 'chatgpt', label, enabled: true, ...extra });
    return addAccount(db, 'chatgpt', label, date, 'source' + i);
  }
  function chat(id, account, project = 'Maple', trust = 'released', at = '2099-01-01', file = '/private/websync.jsonl') {
    run('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)', id, project, id, date, date);
    run('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)', id, id, account, id, file, date);
    run("INSERT INTO messages VALUES (?, ?, ?, 0, 'user', 'Hi', NULL, ?, NULL, NULL)", id, id, id, at);
    run("INSERT INTO history_trust(message_id,source,trust) VALUES (?, 'spar-app', ?)", id, trust);
    run("INSERT INTO attachments VALUES (?, ?, 'file', 'text', 'missing', NULL, NULL)", id, id);
  }
  const first = source(0, { last_run_at: date });
  chat('public', first);
  chat('Hidden1', first, 'Hidden', 'released', '2102-01-01');
  chat('Hidden2', source(1), 'Hidden');
  chat('Held', first, 'Maple', 'quarantined', '2099-01-01T01:00:00.001Z');
  run("UPDATE messages SET content='secret message' WHERE id='Held'");
  chat('Local', first, 'Maple', 'released', '2101-01-01');
  run("INSERT INTO local_only_messages(message_id) VALUES ('Local')");
  chat('late', source(2, { last_run_at: Date.now() - 86400000 }));
  chat('pause', source(3, { paused: true, paused_code: 401, paused_reason: '/private/error' }));
  for (let i = 4; i < 28; i++) chat('chat' + i, source(i));
  fs.writeFileSync(path.join(home, '.spar/websync-state.json'), JSON.stringify({ accounts: web }), { mode: 0o600 });
  db.exec('CREATE TABLE remote_checkpoint_grants(account_id TEXT, project_id TEXT)');
  const activation = { mode: 'PRIVATE' };
  const store = { audit() {}, state: () => activation, lock: work => work(),
    config: () => ({ clients: [{ ...client, approved: true }] }) };
  const { handle } = createMcpHandler({ db, activation, store, checkPrivate() {} });
  const wire = name => handle(client, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } }),
    {}, (status, body) => {
      assert.equal(status, 200);
      const { result } = JSON.parse(body);
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }, undefined, undefined, undefined, undefined, () => ({})).afterLock();
  assert.equal((await wire('spar_health')).gaps, 27);
  assert.equal((await wire('spar_enterprise_context')).projects[0].chats, 27);
  const proof = require('../../lib/remote/read-check').evidence(db, client.id);
  const checked = createTools(db, client, { remote: true, readCheck: {
    ...proof, dates() { throw new Error('Activity unavailable'); }, capture() { assert.fail('Unverified reply'); }
  } });
  assert.throws(() => checked.get('spar_enterprise_context').run({}), /Activity unavailable/);
  const rows = [];
  let cursor = 0;
  do {
    const page = health(cursor);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 8192 && page.rows.length <= 20);
    assert.doesNotMatch(JSON.stringify(page), /@|private|Hidden/);
    rows.push(...page.rows);
    cursor = page.next_cursor;
    assert.ok(rows.length <= 27);
  } while (cursor !== null);
  assert.equal(new Set(rows.map(r => r.id)).size, 27);
  assert.deepEqual(rows.map(r => r.state).sort(), ['late', 'ok', 'paused', ...Array(24).fill('unknown')]);
  assert.ok(rows.every(r => r.gaps === 1));
  assert.equal(listLimits.healthMs, 15000);
  listLimits.healthMs = 0;
  const timed = health();
  listLimits.healthMs = 15000;
  assert.deepEqual(timed.rows, []);
  for (const key of ['sources', 'issues', 'gaps']) assert.equal(timed[key], null);
  assert.deepEqual(timed.partial.sort(), ['gaps', 'held_back', 'issues', 'last_message_at', 'last_successful_check', 'sources']);
  const held = rows.find(row => row.id === first);
  assert.ok(rows.every(row => !('held' in row) && !('held_since' in row)));
  assert.doesNotMatch(JSON.stringify(rows), /newest_saved_at|2099-01-01T01:00/);
  assert.equal(held.last_message_at, '2099-01-01T00:00:00.000Z');
  assert.equal(held.held_back, true);
  assert.equal(held.state, 'ok');
  assert.equal(held.next_action, 'The owner can release this history in a terminal: spar history release, spar history standing on.');
  assert.doesNotMatch(JSON.stringify(rows), /"Held"|secret message/);
  assert.match(context().coverage, /Some newer messages of chatgpt are not released to this app\./);
  for (const budget of [500, 4000, 8000]) {
    const result = context(budget);
    const json = JSON.stringify(result);
    assert.ok(Buffer.byteLength(json) <= budget * 4);
    assert.match(json, /Mapleverified"/);
    assert.doesNotMatch(json, /Hidden|Held|Local|Maplepending|Maplerejected/);
    assert.match(json, /newer activity is not in this checkpoint/);
    assert.equal(result.projects[0].chats, 27);
  }
  run("UPDATE memory_entries SET content=? WHERE id='Mapleverified'", 'blue '.repeat(10000));
  const notePrepare = db.prepare.bind(db);
  let fetched;
  db.prepare = sql => {
    const stmt = notePrepare(sql);
    if (!sql.includes('FROM memory_entries e')) return stmt;
    const iterate = (stmt.iterate ?? stmt.all).bind(stmt);
    stmt.iterate = function* (...args) {
      for (const row of iterate(...args)) {
        fetched = row.content.length;
        yield row;
      }
    };
    return stmt;
  };
  const big = context(500);
  db.prepare = notePrepare;
  assert.ok(fetched > 0 && fetched <= 500, fetched);
  assert.ok(big.memory[0]?.memory_id === 'Mapleverified' && big.partial.includes('memory'));
  assert.ok(Buffer.byteLength(JSON.stringify(big)) <= 2000);
  assert.equal(big.omitted.notes, 0);
  assert.equal(big.omitted.chats, 27 - big.recent.length);
  const tiny = context(100);
  assert.ok(Buffer.byteLength(JSON.stringify(tiny)) <= 400);
  assert.deepEqual(tiny.omitted, { notes: 1, projects: 1, chats: 27 - tiny.recent.length });
  const longer = (await wire('spar_enterprise_context'));
  assert.ok(longer.partial.includes('memory'));
  for (let i = 0; i < 12; i++) {
    run("INSERT INTO memory_entries(id,scope,project_id,kind,status,content,created_at,updated_at) VALUES (?, 'project', 'Maple', 'fact', 'verified', ?, ?, ?)",
      'Birch' + i, '🌲'.repeat(2000), date, date);
  }
  const packed = context(4000);
  assert.ok(packed.memory.length >= 10, packed.memory.length);
  assert.ok(packed.memory.every(note => note.truncated && Buffer.byteLength(JSON.stringify(note)) <= 1400));
  assert.equal(packed.omitted.notes, 13 - packed.memory.length);
  run("DELETE FROM memory_entries WHERE id LIKE 'Birch%'");
  const id = createCheckpoint(db, client.id, { project: 'Maple', objective: 'Updated' });
  assert.equal(context(4000, 'Maple').projects[0].checkpoint.checkpoint_id, id);
  run('INSERT INTO access_grants VALUES (?, ?, ?)', client.id, 'Hidden', date);
  assert.match(JSON.stringify(context()), /Hidden objective/);
  run("DELETE FROM access_grants WHERE project_id='Hidden'");
  assert.doesNotMatch(JSON.stringify(context()), /Hidden/);
  const captured = addAccount(db, 'codex', 'Daily', date, 'daily');
  const folder = path.join(home, 'sessions');
  chat('capture', captured, 'Maple', 'released', '2099-01-01', path.join(folder, 'chat'));
  run("INSERT INTO capture_state VALUES (?, ?, 1, 'old', '', 1, zeroblob(0), 1)", captured, path.join(folder, 'chat'));
  const imported = addAccount(db, 'local', 'Archive', date, 'archive');
  chat('archive', imported, 'Maple', 'released', date, 'example.json');
  const record = (id, format, file, at, status) => run("INSERT INTO import_runs VALUES (?, ?, ?, '', ?, ?, ?, '{}', '[]')",
    id, format, file, at, at, status);
  const old = new Date(Date.now() - 3600000).toISOString();
  record('capture', 'codex', folder, old, 'completed');
  record('old', 'canonical', 'example.json', old, 'completed');
  const find = id => health().rows.find(r => r.id === id);
  assert.equal(find('daily').state, 'late');
  assert.equal(find('archive').state, 'ok');
  record('failed', 'canonical', 'example.json', date, 'failed');
  assert.equal(find('archive').state, 'failed');
  assert.equal(find('archive').last_successful_check, old);
  assert.equal(find('source0').last_message_at, '2099-01-01T00:00:00.000Z');
  assert.equal(find('source0').last_successful_check, date);
  run("INSERT INTO projects VALUES ('small', 'Small', '', ?, ?)", date, date);
  chat('single', first, 'small');
  const small = addAccount(db, 'remote', 'Small reader');
  run("INSERT INTO access_grants VALUES (?, 'small', ?)", small, date);
  const limited = createTools(db, { id: small }, { remote: true });
  const one = limited.get('spar_health').run({});
  assert.deepEqual(one.rows.map(r => [r.id, r.gaps]), [['source0', 1]]);
  assert.equal(one.rows[0].held_back, false);
  assert.equal(one.issues, 0);
  const smallHealth = () => limited.get('spar_health').run({});
  const smallContext = () => limited.get('spar_enterprise_context').run({});
  function removeChat(pattern) {
    for (const table of ['attachments', 'messages', 'conversation_segments', 'conversations']) {
      run('DELETE FROM ' + table + ' WHERE id GLOB ?', pattern);
    }
  }
  const other = addAccount(db, 'archive', 'Elm', date, 'elm');
  chat('visible', other, 'small', 'released', date, 'example.json');
  const visible = smallHealth().rows.find(r => r.id === other);
  assert.equal(visible.state, 'failed');
  chat('unseen', other, 'Hidden');
  record('hidden-run', 'canonical', 'hidden.json', '2103-01-01', 'completed');
  run("INSERT INTO capture_state VALUES (?, ?, 1, 'old', '', 1, zeroblob(0), 1)", other, path.join(folder, 'secret'));
  record('secret', 'archive', folder, '2104-01-01', 'completed');
  for (const file of ['hidden.json', 'spar-match', path.join(folder, 'secret')]) {
    run("UPDATE conversation_segments SET imported_from=? WHERE id='unseen'", file);
    assert.deepEqual(smallHealth().rows.find(r => r.id === other), visible);
  }
  removeChat('visible');
  removeChat('unseen');
  for (let i = 0; i < 41; i++) {
    chat('privateSave' + i, first, 'small', 'quarantined', '2105-01-01', 'spar-app');
    run('INSERT INTO saved_by VALUES (?, ?)', 'privateSave' + i, first);
  }
  assert.deepEqual(smallHealth().rows, one.rows);
  removeChat('privateSave*');
  for (let i = 0; i < 41; i++) chat('restricted' + i, first, 'small', 'quarantined', '2105-01-01');
  const unknown = smallHealth();
  assert.equal(unknown.rows[0].state, 'unknown');
  assert.equal(unknown.rows[0].held_back, null);
  assert.equal(unknown.issues, 1);
  assert.equal(unknown.overall, 'attention');
  assert.equal(smallContext().coverage, '0 sources ok, 1 source unknown, newest check ' + date +
    ', oldest check ' + date + '. Other sources may exist that this app may not see.');
  removeChat('restricted*');
  const group = addAccount(db, 'remote', 'spar_client_tree');
  chat('groupVisible', group, 'small');
  for (let i = 0; i < 41; i++) chat('groupHeld' + i, group, 'small', 'quarantined', '2105-01-01');
  assert.equal(smallHealth().rows.find(r => r.type === 'saved').state, 'unknown');
  const groupedAccount = addAccount(db, 'remote', 'spar_client_leaf');
  chat('groupSecond', groupedAccount, 'small');
  assert.equal(smallHealth().rows.find(r => r.type === 'saved').state, 'unknown');
  chat('groupDelay', groupedAccount, 'small', 'quarantined', '2105-01-01');
  const groupedIssue = smallHealth().rows.find(r => r.type === 'saved');
  assert.equal(groupedIssue.state, 'attention');
  assert.equal(groupedIssue.held_back, true);
  removeChat('group*');
  chat('delayed', first, 'small', 'quarantined', '2105-01-01');
  const stateFile = path.join(home, '.spar/websync-state.json');
  for (const [state, changes, action] of [['failed', { last_error: 'error' }, 'Retry'], ['off', { enabled: false }, 'Turn'], ['paused', { paused: true }, 'Resume']]) {
    fs.writeFileSync(stateFile, JSON.stringify({ accounts: [{ ...web[0], last_success_at: old, ...changes }] }));
    const issue = smallHealth();
    assert.equal(issue.issues, 1);
    assert.equal(issue.rows[0].last_successful_check, old);
    assert.equal(issue.rows[0].state, state);
    assert.equal(issue.rows[0].held_back, true);
    assert.ok(issue.rows[0].next_action.startsWith(action) && issue.rows[0].next_action.endsWith(held.next_action));
    if (state === 'off') assert.match(smallContext().coverage, /1 source off/);
  }
  fs.writeFileSync(stateFile, JSON.stringify({ accounts: web }));
  removeChat('delayed');
  const originalPrepare = db.prepare.bind(db);
  const clock = performance.now.bind(performance);
  let elapsed = 0, layerTime = 0, probeTime = 0;
  const order = [];
  performance.now = () => elapsed;
  db.prepare = sql => {
    if (sql.includes('FROM memory_entries e')) order.push('memory');
    if (sql.includes('AS total, p.id')) { order.push('projects'); elapsed += layerTime; }
    if (sql.includes('AS title FROM conversations c WHERE c.id = ?')) { order.push('recent'); elapsed += layerTime; }
    if (sql.includes('FROM provider_accounts a')) { order.push('coverage'); elapsed += 3900; }
    if (sql.includes('AS readableId')) {
      const stmt = originalPrepare(sql);
      const get = stmt.get.bind(stmt);
      stmt.get = (...args) => {
        const row = get(...args);
        order.push('dates');
        elapsed += probeTime;
        return row;
      };
      return stmt;
    }
    if (sql.includes('FROM attachments f')) { order.push('gaps'); elapsed += 16000; }
    if (sql.includes('min(m.created_at) AS first')) order.push('held count');
    return originalPrepare(sql);
  };
  try {
    probeTime = 16000;
    const expired = smallHealth();
    assert.deepEqual(order, ['coverage', 'dates']);
    assert.equal(expired.rows[0].state, 'unknown');
    assert.equal(expired.rows[0].held_back, null);
    assert.equal(expired.issues, null);
    assert.equal(expired.overall, 'unknown');
    assert.equal(smallContext().coverage, 'Coverage incomplete; freshness unknown. Other sources may exist that this app may not see.');
    probeTime = 0;
    order.length = 0;
    const slow = limited.get('spar_health').run({});
    assert.deepEqual(order.splice(0), ['coverage', 'dates', 'gaps']);
    assert.deepEqual(slow.partial, ['gaps']);
    assert.equal(slow.gaps, null);
    assert.equal(slow.rows[0].gaps, null);
    assert.equal(slow.issues, 0);
    assert.equal(slow.rows[0].last_message_at, one.rows[0].last_message_at);
    assert.equal(slow.rows[0].held_back, false);
    const summary = limited.get('spar_enterprise_context').run({});
    assert.deepEqual(order, ['memory', 'projects', 'recent', 'coverage', 'dates']);
    assert.ok(!summary.partial.includes('coverage'));
    layerTime = 2500;
    listLimits.coverageMs = 3800;
    const capped = limited.get('spar_enterprise_context').run({});
    delete listLimits.coverageMs;
    assert.match(capped.coverage, /^Coverage incomplete; freshness unknown/);
    assert.deepEqual(capped.partial, ['coverage']);
    assert.deepEqual(capped.recent, summary.recent);
    assert.deepEqual(capped.projects, summary.projects);
    assert.deepEqual(capped.memory, summary.memory);
  } finally {
    performance.now = clock;
    db.prepare = originalPrepare;
  }
  assert.doesNotMatch(limited.get('spar_enterprise_context').run({}).coverage, /1 issues|1 sources|1 file gaps/);
  assert.equal(limited.get('spar_enterprise_context').run({}).projects[0].conversation_id, 'single');
  const only = addAccount(db, 'remote', 'One');
  run("INSERT INTO access_grants VALUES (?, 'Hidden', ?)", only, date);
  const scoped = createTools(db, { id: only }, { remote: true });
  assert.equal(scoped.get('spar_health').run({}).gaps, 2);
  assert.throws(() => scoped.get('spar_enterprise_context').run({ project: 'Maple' }), /Access denied/);
  run("INSERT INTO memory_entries(id,scope,kind,status,content,created_at,updated_at) VALUES ('global', 'global','fact','verified','First',?,?)", old, old);
  const localReader = addAccount(db, 'local', 'Cedar');
  run("INSERT INTO access_grants VALUES (?, 'Maple', ?)", localReader, date);
  const localContext = createTools(db, { id: localReader }, { local: true }).get('spar_enterprise_context');
  for (const reply of [await wire('spar_enterprise_context'), localContext.run({})]) {
    assert.ok(reply.memory.some(note => note.project_id === 'Maple'));
    assert.ok(reply.memory.every(note => note.memory_id !== 'global'));
  }
  run("INSERT INTO access_grants VALUES (?, NULL, ?)", client.id, date);
  assert.equal(context().memory[0].memory_id, 'global');
  run("DELETE FROM access_grants WHERE project_id='Maple'");
  assert.equal(health().rows.length, 0);
  assert.doesNotMatch(JSON.stringify(context()), /Maple|Updated/);
  run("INSERT INTO access_grants VALUES (?, 'Maple', ?)", client.id, date);
  db.exec('ALTER TABLE memory_entries RENAME TO unavailable');
  const partial = context();
  assert.ok(partial.partial.includes('memory') && partial.recent.length && partial.projects.length);
  run("INSERT INTO sync_peers(device, seq, epoch) VALUES ('peer-one', 0, 1)");
  assert.doesNotMatch(JSON.stringify(health()), /peer-one/);
  const local = createTools(db, client, { local: true }).get('spar_health');
  assert.doesNotMatch(JSON.stringify(local.run({})), /peer-one/);
  assert.doesNotMatch(JSON.stringify(createTools(db, { id: small }, { local: true }).get('spar_health').run({})), /peer-one/);
  const cli = path.resolve(__dirname, '../../bin/spar.js');
  const denied = require('node:child_process').spawnSync(process.execPath, [cli, 'doctor', '--brief'],
    { encoding: 'utf8', env: { ...process.env, SPAR_PLAYER: '1' } });
  assert.doesNotMatch(denied.stdout, /Source1@/);
  assert.equal(denied.status, 2);
  const brief = require('node:child_process').execFileSync(process.execPath, [cli, 'doctor', '--brief'], { encoding: 'utf8' });
  assert.match(brief, /Source1@/);
  assert.match(brief, /Peer peer-one  off/);
  assert.match(brief, /Source0@.*gaps 5.*held 1 since 2099-01-01/);
  assert.match(brief, /Web sync pauses.*\nHub sync.*\nRemote/);
  run("INSERT INTO projects VALUES ('Lake', 'Lake', '', ?, ?)", date, date);
  run("INSERT INTO access_grants VALUES (?, 'Lake', ?)", client.id, date);
  const recentCheck = new Date(Date.now() - 40 * 60000).toISOString();
  const dayAgo = new Date(Date.now() - 86400000).toISOString();
  web.push({ provider: 'chatgpt', label: 'Sample A', last_run_at: recentCheck, last_success_at: old },
    { provider: 'gemini', label: 'Sample A', paused: true },
    { provider: 'claude', label: 'Sample B', last_run_at: dayAgo },
    { provider: 'gemini', label: 'Sample C', paused: true, paused_code: 403, last_run_at: date });
  fs.writeFileSync(path.join(home, '.spar/websync-state.json'), JSON.stringify({ accounts: web }));
  for (const [provider, label] of [['chatgpt', 'Sample A'], ['claude-web', 'Sample B'], ['gemini', 'Sample C'],
    ['archive', '/private/name'], ['archive', 'C:\\private'], ['remote', 'spar_client_a'], ['remote', 'spar_client_b'],
    ['anthropic', 'claude'], ['openai', 'codex'], ['openai', 'local:birch'], ['xai', 'grok'],
    ['openai', 'openai:birch@sample'], ['openrouter', 'openrouter:tree/model'], ['codex', 'capture-codex']]) {
    const key = 'a' + db.prepare('SELECT count(*) AS n FROM provider_accounts').get().n;
    chat(key, addAccount(db, provider, label, date, key), 'Lake');
  }
  const page = health();
  assert.doesNotMatch(JSON.stringify(page), /private|@|spar_client/);
  const named = name => page.rows.find(r => r.name === name);
  assert.equal(named('chatgpt: Sample A')?.last_successful_check, recentCheck);
  assert.equal(named('chatgpt: Sample A').state, 'ok');
  assert.equal(named('claude: Sample B').state, 'late');
  assert.equal(named('gemini: Sample C').state, 'paused');
  assert.equal(named('gemini: Sample C').last_successful_check, null);
  assert.equal(page.rows.filter(r => r.name === 'archive').length, 2);
  for (const [name, gaps] of [['spar matches and players', 7], ['chats saved by connected apps', 2]]) {
    const row = named(name);
    assert.equal(row.state, 'ok');
    assert.equal(row.gaps, gaps);
    assert.equal(row.next_action, null);
    assert.equal(row.last_message_at, '2099-01-01T00:00:00.000Z');
  }
  for (let i = 0; i < 386; i++) {
    const key = 'lake' + i;
    chat(key, first, 'Lake', 'released', new Date(Date.UTC(2100, 0, i + 1)).toISOString());
  }
  const expected = tools.get('spar_list_conversations').run({ project: 'Lake', limit: 20 });
  const prepare = db.prepare.bind(db);
  let dated = 0, grouped = 0, statements = 0, lookups = 0;
  db.prepare = sql => {
    statements++;
    const stmt = prepare(sql);
    if (/FROM attachments f/.test(sql) && /GROUP BY/.test(sql)) grouped++;
    if (sql.includes('AS readableId')) {
      const get = stmt.get.bind(stmt);
      stmt.get = (...args) => { lookups++; return get(...args); };
    }
    if (sql.includes('AS updated_at FROM conversations c WHERE c.id = ?')) {
      const get = stmt.get.bind(stmt);
      stmt.get = (...args) => { dated++; return get(...args); };
    }
    return stmt;
  };
  assert.equal(health().gaps, 429);
  assert.equal(grouped, 1);
  assert.ok(lookups > 0 && lookups < 60, lookups);
  assert.ok(statements < 20, statements);
  const lake = context(4000, 'Lake');
  db.prepare = prepare;
  assert.deepEqual(lake.recent.map(r => r.conversation_id), expected.items.map(r => r.id));
  assert.ok(dated > 0 && dated <= 60, dated);
  let groupedChats = 0, plan;
  elapsed = 0;
  performance.now = () => elapsed;
  db.prepare = sql => {
    const stmt = prepare(sql);
    if (sql.includes('AS bound FROM conversations c')) {
      const all = stmt.all.bind(stmt);
      stmt.all = (...args) => {
        plan = prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail);
        const rows = all(...args);
        assert.equal(rows.length, 400);
        const iterate = rows[Symbol.iterator].bind(rows);
        rows[Symbol.iterator] = function* () {
          for (const row of iterate()) {
            if (++groupedChats === 3) elapsed += 3100;
            yield row;
          }
        };
        return rows;
      };
    }
    return stmt;
  };
  try {
    const interrupted = context(4000, 'Lake');
    assert.ok(interrupted.partial.includes('projects'));
    assert.equal(groupedChats, 3);
    assert.match(plan.join(' '), /SEARCH s USING (?:COVERING )?INDEX segments_by_conversation/);
    assert.match(plan.join(' '), /SEARCH m USING (?:COVERING )?INDEX (?:history_activity|messages_segment_created)/);
    assert.deepEqual(interrupted.recent, lake.recent);
  } finally {
    performance.now = clock;
    db.prepare = prepare;
  }
  assert.match(lake.coverage, /ok.*late.*Sample B.*paused.*Sample C.*newest.*oldest/i);
  assert.doesNotMatch(lake.coverage, /missing|not released/);
  assert.match(context(4000, 'Maple').coverage, /Some newer messages of chatgpt/);
  assert.equal(grouped, 1);
  assert.ok(lake.coverage.includes('newest check ' + date));
  assert.ok(lake.coverage.includes('oldest check ' + dayAgo));
  assert.equal(lake.omitted.projects, 0);
  assert.ok(!('chats' in lake.omitted));
  assert.match(context().coverage, /failed.*Archive/i);
  const groupedBrief = require('node:child_process').execFileSync(process.execPath, [cli, 'doctor', '--brief'], { encoding: 'utf8' });
  assert.match(groupedBrief, /spar matches and players  ok  last message/);
  assert.match(groupedBrief, /chats saved by connected apps  ok  last message/);
  // The owner's report says unknown too when the dates ran out of time, for single sources and groups.
  {
    const ownerReport = () => require('../../lib/hub/overview').health(db, { owner: true, limits: { ...listLimits, healthMs: 30000 } });
    const ok = report => report.rows.filter(row => row.state === 'ok' && row.type !== 'peer').map(row => Boolean(row.type));
    assert.ok(ok(ownerReport()).includes(true) && ok(ownerReport()).includes(false));
    const { prepare } = db;
    const clock = performance.now;
    let late = 0;
    db.prepare = sql => {
      if (sql.includes('AS bound')) late = 31000;
      return prepare.call(db, sql);
    };
    performance.now = () => clock.call(performance) + late;
    let report;
    try { report = ownerReport(); } finally {
      delete db.prepare;
      performance.now = clock;
    }
    assert.ok(report.partial.includes('last_message_at'));
    assert.deepEqual(ok(report), []);
  }
  const baseline = health();
  const blocked = addAccount(db, 'archive', 'Birch', date, 'a-birch');
  db.exec('BEGIN');
  for (let i = 0; i < 500; i++) chat('held' + i, blocked, 'Lake', 'quarantined');
  run("UPDATE conversation_segments SET imported_from='/private/' || id WHERE provider_account_id=?", blocked);
  run("DELETE FROM history_trust WHERE message_id='held0'");
  db.exec('COMMIT');
  let probes = 0, questions = 0;
  db.function('visibility_probe', id => { if (id === blocked) questions++; return id; });
  db.prepare = sql => {
    const stmt = prepare(sql);
    if (sql.includes('FROM provider_accounts a') && sql.includes('CROSS JOIN messages m')) {
      return prepare(sql.replace('s.provider_account_id = a.id', 's.provider_account_id = visibility_probe(a.id)'));
    }
    if (sql.includes('AS readableId')) {
      const get = stmt.get.bind(stmt);
      stmt.get = (...args) => {
        if (args[0].startsWith('held')) probes++;
        return get(...args);
      };
    }
    return stmt;
  };
  const hidden = health();
  assert.equal(questions, 1);
  questions = 0;
  assert.doesNotMatch(JSON.stringify(hidden), /Birch|private/);
  assert.ok(probes <= 40, probes);
  assert.equal(hidden.gaps, baseline.gaps);
  assert.equal(hidden.sources, baseline.sources);
  assert.ok(!hidden.rows.some(r => r.id === blocked));
  probes = 0;
  chat('older', blocked, 'Lake', 'released', '2000-01-01');
  const bounded = health();
  db.prepare = prepare;
  assert.equal(probes, 40);
  assert.equal(questions, 1);
  assert.equal(bounded.gaps, baseline.gaps + 1);
  assert.equal(bounded.rows.find(r => r.id === blocked).last_message_at, null);
  assert.equal(bounded.sources, baseline.sources + 1);
  assert.equal(bounded.rows.find(r => r.id === blocked).held_back, null);
  assert.ok(!('newest_saved_at' in bounded.rows.find(r => r.id === blocked)));
  assert.doesNotMatch(JSON.stringify(bounded), /private|held0/);
  listLimits.coverageMs = 0;
  const lateCoverage = context(4000, 'Lake');
  delete listLimits.coverageMs;
  assert.ok(lateCoverage.partial.includes('coverage'));
  assert.deepEqual(lateCoverage.recent, lake.recent);
  listLimits.recentMs = 0;
  const lateRecent = context();
  delete listLimits.recentMs;
  assert.ok(lateRecent.partial.includes('recent') && !lateRecent.recent.length && lateRecent.projects.length);
  chat('oldHold', captured, 'Maple', 'quarantined', '2001-01-01');
  assert.equal(find('daily').state, 'late');
  chat('staleHold', captured, 'Maple', 'quarantined', new Date(Date.now() - 20 * 86400000).toISOString());
  assert.equal(find('daily').held_back, false);
  chat('newHold', captured, 'Maple', 'quarantined', '2099-01-01T01:00:00.000Z');
  assert.equal(find('daily').held_back, false);
  run("UPDATE messages SET created_at='2099-01-01T02:00:00.000Z' WHERE id='newHold'");
  const daily = find('daily');
  assert.equal(daily.state, 'late');
  assert.equal(daily.held_back, true);
  assert.equal(daily.next_action, 'Check the sync schedule. ' + held.next_action);
  run("INSERT INTO local_only_messages(message_id) VALUES ('newHold')");
  assert.equal(find('daily').held_back, false);
  assert.ok(!('newest_saved_at' in find('daily')));
  run("INSERT INTO messages VALUES ('mixed', 'newHold', 'mixed', 1, 'user', 'Hi', NULL, '2098-01-01', NULL, NULL)");
  run("INSERT INTO history_trust(message_id,source,trust) VALUES ('mixed', 'spar-app', 'released')");
  assert.equal(find('daily').last_message_at, daily.last_message_at);
  assert.ok(!('newest_saved_at' in find('daily')));
  assert.equal(local.run({}).rows.find(r => r.id === 'daily').held_back, false);
  assert.equal(find('daily').state, 'late');
  const file = path.join(home, '.spar/websync-state.json');
  fs.writeFileSync(file, JSON.stringify({ accounts: web, padding: 'x'.repeat(300000) }));
  const sample = named('chatgpt: Sample A').id;
  assert.equal(find(sample).state, 'ok');
  record('web', 'canonical', '/private/websync.jsonl', date, 'completed');
  fs.writeFileSync(file, '{');
  assert.equal(find(sample).state, 'unknown');
  assert.match(health().coverage, /The state of the chat sync could not be read\./);
  assert.match(context().coverage, /The state of the chat sync could not be read\./);
  const warning = require('node:child_process').execFileSync(process.execPath, [cli, 'doctor', '--brief'], { encoding: 'utf8' });
  assert.match(warning, /The state of the chat sync could not be read\./);
  console.log('overview ok');
}
main().finally(() => {
  db.close();
  fs.rmSync(home, { recursive: true, force: true });
});
