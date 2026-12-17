'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const dns = require('node:dns').promises;
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const local = require('../lib/local-player');
const keys = require('../lib/api-keys');
const runs = require('../lib/hub/run-players');
const fixture = require('./fakes/local-openai-server');
const secret = 'fixture-blue-lake-only';
const id = 'local:qwen';

async function policy(ok) {
  assert.equal(keys.getProvider('local').billing, 'local');
  assert.deepEqual(keys.budgetProviderIds, ['anthropic', 'gemini', 'openai']);
  assert(!runs.budgetIds().includes(id) && !runs.isBudgetPlayer(id));
  assert.throws(() => runs.realPlayer(id), /only by name in terminal/);
  assert(!require('../lib/players').playerIds().includes(id));
  const plan = require('../lib/plan');
  assert(!plan.assign(plan.fallbackPieces('Write a note', false), [id])[0].player);
  assert(!plan.eligible(id, 'code') && !plan.eligible(id, 'image'));
  for (const host of ['localhost', '127.20.1.5', '[::1]', '[::ffff:127.0.0.1]']) {
    for (const scheme of ['http', 'https']) assert.equal(local.endpoint(scheme + '://' + host).zone, 'loopback');
  }
  assert.equal(local.endpoint('https://pc.lake.ts.net:8443/v1').zone, 'tailnet');
  // Raw tailnet and carrier-grade NAT addresses are refused on every scheme, as is plain http to a tailnet name.
  for (const host of ['100.64.0.0', '100.127.255.255', '[fd7a:115c:a1e0::5]', '[::ffff:100.65.1.1]']) {
    for (const scheme of ['http', 'https']) assert.throws(() => local.endpoint(scheme + '://' + host), /tailnet name/);
  }
  assert.throws(() => local.endpoint('http://pc.lake.ts.net:8443'), /Plain http is allowed only on this machine/);
  assert.throws(() => local.endpoint('http://pc.lake.ts.net'), /tailnet/);
  for (const host of ['0.0.0.0', '[::]', '10.0.0.5', '172.16.2.1', '192.168.1.50', '100.63.255.255',
    '100.128.0.0', '[::ffff:8.8.8.8]', '[fd7a:115c:a1e1::1]', 'example.com', 'api.openai.com:443/v1',
    'user:pass@127.0.0.1', '127.0.0.1?', '127.0.0.1#', '127.0.0.1?x=1', 'pc.ts.net.example.com']) {
    for (const scheme of ['http', 'https']) assert.throws(() => local.endpoint(scheme + '://' + host), /tailnet/);
  }
  assert.throws(() => local.endpoint('file:///etc'), /tailnet/);
  const lookup = dns.lookup;
  try {
    let ips = ['100.64.1.2'];
    dns.lookup = async (_, opts) => {
      assert.equal(opts.all, true);
      return ips.map(address => ({ address, family: 4 }));
    };
    const url = 'https://pc.lake.ts.net:8443';
    const pinned = await local.address(url);
    ips.push('8.8.8.8');
    await assert.rejects(local.address(url), /tailnet/);
    pinned.lookup('', {}, (err, address) => assert.equal(address, '100.64.1.2'));
    ips.pop();
    await assert.rejects(local.address('http://pc.lake.ts.net:8443'), /Plain http/);
    await assert.rejects(local.address('https://100.64.1.2:8443'), /tailnet name/);
    await assert.rejects(local.address('http://localhost'), /tailnet/);
    ips = ['127.0.0.1'];
    assert.equal((await local.address('https://localhost')).zone, 'loopback');
  } finally { dns.lookup = lookup; }
  ok('local address ranges, DNS pinning, connector and automatic selection refusals');
}

function cli(home, args, input = '', success = true) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub'),
    FAKE_STATE: home, NO_COLOR: '1', SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
    PATH: path.resolve(__dirname, 'fakes/bin') + path.delimiter + process.env.PATH };
  const argv = ['-r', require.resolve('./fakes/local-cli'), require.resolve('../bin/spar'), ...args];
  assert(!JSON.stringify(argv).includes(secret));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { env, cwd: home, timeout: 60000 });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', status => {
      try {
        assert(!(out + err).includes(secret));
        assert.equal(status === 0, success, out + err);
        resolve({ out, err });
      } catch (error) { reject(error); }
    });
    child.stdin.end(input);
  });
}

// File text attached with --file to a local-only match is kept for replay and never queued for sync.
async function attachedFile(home, run) {
  const store = require('../lib/hub/store');
  const sync = require('../lib/hub/sync-data');
  const attachment = path.join(home, 'lake-notes.txt');
  fs.writeFileSync(attachment, 'Blue Lake attachment text');
  await run(['--auto', '--left', id, '--right', 'local:pond', '--turns', '2', '--file', attachment, 'Private file']);
  const db = store.openHub(path.join(home, 'hub'));
  try {
    const row = db.prepare("SELECT id, raw_json FROM matches WHERE json_extract(raw_json, '$.task') = 'Private file'").get();
    assert.equal(JSON.parse(row.raw_json).local_only, true);
    const segments = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').all(row.id).map(s => s.id);
    const messages = db.prepare(`SELECT m.id, m.native_id, m.content FROM messages m
      JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ?`).all(row.id);
    const files = messages.filter(message => message.native_id?.startsWith('artifact:'));
    assert.equal(files.length, 1);
    assert.equal(files[0].content, 'Blue Lake attachment text');
    assert(messages.some(message => message.content.includes('Blue Lake attachment text') && !message.native_id));
    const marked = new Set(db.prepare('SELECT message_id FROM local_only_messages').all().map(entry => entry.message_id));
    for (const message of messages) assert(marked.has(message.id));
    const stored = `FROM attachments a JOIN messages m ON m.id = a.message_id
      JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ?`;
    const attachments = db.prepare('SELECT a.id ' + stored).all(row.id).map(entry => entry.id);
    assert.equal(attachments.length, 1);
    const mine = new Set([row.id, ...segments, ...messages.map(message => message.id), ...attachments]);
    const assertPrivate = () => {
      assert(!db.prepare('SELECT id FROM sync_outbox').all().some(entry => mine.has(entry.id)));
      assert(!sync.snapshotPage(db, { phase: 0 }, 100000).entries.some(entry => mine.has(entry.id)));
    };
    assertPrivate();
    for (const message of messages) assert.equal(sync.outgoing(db, { entity: 'messages', id: message.id }, 'fixture'), null);
    assert(require('../lib/hub/sync-files').exists(db, 'file_changes'));
    assert.equal(db.prepare(`SELECT count(*) n FROM file_changes WHERE local_id IN (SELECT a.id ${stored})`).get(row.id).n, 0);
    // Text added to a local-only match without being marked is still kept out of sync.
    db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
      VALUES ('unmarked-note', ?, 900, 'user', 'Unmarked text', '2026')`).run(segments[0]);
    mine.add('unmarked-note');
    assertPrivate();
    assert.equal(sync.outgoing(db, { entity: 'messages', id: 'unmarked-note' }, 'fixture'), null);
  } finally { db.close(); }
}

async function replay(home, run, ok) {
  const store = require('../lib/hub/store');
  const sync = require('../lib/hub/sync-data');
  const open = () => store.openHub(path.join(home, 'hub'));
  let db = open();
  try {
    const project = store.addProject(db, 'Lake');
    for (const name of [id, 'local:pond']) store.grant(db, store.addAccount(db, 'local', name), project);
    const tools = new Map();
    require('../lib/hub/runs').addRunTools(db, { id: 'fixture' }, tools, { local: true });
    await assert.rejects(async () => tools.get('spar_consult').run({ player: id, question: 'Write a note' }), /only by name in terminal/);
    for (const name of ['spar_plan_run', 'spar_run']) {
      await assert.rejects(async () => tools.get(name).run({ players: [id], task: 'Write a note' }), /only by name in terminal/);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM connector_runs').get().n, 0);
    db.exec("INSERT INTO connector_run_settings VALUES ('always-player:claude')");
    db.prepare(`INSERT INTO memory_entries(id,scope,project_id,kind,status,content,created_at,updated_at)
      VALUES('lake','project',?,'fact','verified','Choose a blue boat','2026','2026')`).run(project);
    db.exec(`INSERT INTO sync_config(singleton,enabled,device,folder,group_id) VALUES(1,1,'device','folder','group1');
      DROP TRIGGER sync_matches_UPDATE;
      CREATE TRIGGER sync_matches_UPDATE AFTER UPDATE ON matches BEGIN SELECT 1; END;`);
  } finally { db.close(); }
  const args = ['--auto', '--web', '--left', id, '--recall-project', 'Lake'];
  const consult = await run([...args, '--turns', '1', 'Private note'], secret);
  assert.match(consult.err, /Local-only run: Qwen runs on/);
  assert.match(consult.err, /Cloud always-player claude was skipped/);
  assert.match(consult.out, /Blue Lake Supply/);
  await run([...args, '--right', 'local:pond', '--turns', '3', 'Private debate']);
  assert(!fs.existsSync(path.join(home, 'cloud-call')));
  db = open();
  try {
    const matches = db.prepare('SELECT * FROM matches').all();
    assert.equal(matches.length, 2);
    for (const row of matches) {
      const match = JSON.parse(row.raw_json);
      assert(match.local_only && !match.web && match.cost_usd === 0 && match.billing === 'local');
      assert.equal(match.players.length, match.task === 'Private note' ? 1 : 2);
      assert.equal(sync.outgoing(db, { entity: 'matches', id: row.id }, 'fixture'), null);
    }
    const messages = db.prepare('SELECT * FROM messages').all();
    assert.equal(messages.length, 8);
    assert(!JSON.stringify(messages).includes(secret));
    assert.equal(db.prepare('SELECT count(*) n FROM local_only_messages').get().n, messages.length);
    assert.match(messages[0].content, /Choose a blue boat/);
    assert.equal(messages[1].content, 'Blue Lake Supply');
    const turn = JSON.parse(messages[0].raw_json);
    assert.equal(turn.cost_usd, 0);
    assert.equal(turn.attempts[0].provider.completion_id, 'fixture-completion');
    assert.equal(turn.attempts[0].provider.usage.total_tokens, 15);
    for (const row of messages) assert.equal(sync.outgoing(db, { entity: 'messages', id: row.id }, 'fixture'), null);
    const privateRows = row => ['matches', 'messages', 'conversations', 'conversation_segments'].includes(row.entity);
    assert(!db.prepare('SELECT * FROM sync_outbox').all().some(privateRows));
    assert(!sync.snapshotPage(db, { phase: 0 }, 100).entries.some(privateRows));
    const history = await run(['history', 'match', matches[0].id]);
    assert.match(history.out + history.err, /Blue Lake Supply/);
  } finally { db.close(); }
  await run(['--auto', '--left', id, '--right', 'claude', '--turns', '2', 'Shared note']);
  db = open();
  try {
    assert.equal(JSON.parse(db.prepare('SELECT raw_json FROM matches ORDER BY rowid DESC LIMIT 1').get().raw_json).local_only, false);
    assert.equal(db.prepare("SELECT count(*) n FROM sync_outbox WHERE entity = 'matches'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM sync_outbox WHERE entity = 'messages'").get().n, 4);
  } finally { db.close(); }
  await attachedFile(home, run);
  ok('local-only recall and replay stay private, mixed debates sync normally');
}

module.exports = async function localTests(ok, sqlite) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'local-player-'));
  const options = { secret, prefill: 40, delay: 5 };
  const { server, state } = fixture(options);
  const run = (...args) => cli(home, ...args);
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    process.env.HOME = process.env.USERPROFILE = home;
    await policy(ok);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const add = ['keys', 'add', 'local', 'qwen', '--url'];
    for (const host of ['https://api.openai.com:443/v1', 'https://example.com', 'http://pc.lake.ts.net:8443',
      'http://100.64.1.2:8080', 'https://100.64.1.2:8443', 'https://[fd7a:115c:a1e0::5]:8443']) {
      assert.match((await run([...add, host, '--stdin'], secret, false)).err, /tailnet/);
    }
    assert.equal(state.requests, 0);
    assert(!fs.existsSync(path.join(home, '.spar/api-keys/registry.json')));
    await run([...add, url, '--api-key', 'forbidden'], '', false);
    await run([...add, url, '--context', '0', '--stdin'], secret, false);
    await run([...add, url + '/v1', '--stdin'], secret);
    assert.equal(keys.resolve('local', 'qwen').model, 'fixture-qwen');
    const file = path.join(home, 'fixture.key');
    fs.writeFileSync(file, secret);
    await run(['players', 'add', 'local', 'lake', '--url', url, '--model', 'pond', '--name', 'Pond',
      '--context', '8192', '--auto', 'off', '--from-file', file]);
    await run(['keys', 'rename', 'local', 'lake', 'pond']);
    assert.equal(keys.resolve('local', 'pond').auto, false);
    assert.equal(local.makePlayer('pond').context_tokens, 8192);
    await run(['keys', 'auto', 'local@pond', 'on']);
    await run(['keys', 'set-url', 'local@pond', '--url', url]);
    for (const bad of ['http://pc.lake.ts.net:8443', 'http://100.64.1.2:8080', 'https://100.64.1.2:8443', 'https://example.com']) {
      assert.match((await run(['keys', 'set-url', 'local@pond', '--url', bad], '', false)).err, /tailnet/);
    }
    assert.equal(keys.resolve('local', 'pond').url, url);
    await run(['keys', 'rename', 'local', 'pond', 'claude'], '', false);
    // A new local endpoint, even the first, starts with auto-pick off until the owner turns it on.
    assert.equal(keys.resolve('local', 'qwen').auto, false);
    assert.match((await run(['keys', 'list', 'local'])).err, /local@qwen .*auto off.*\$0[\s\S]*local@pond .*auto on/);
    assert.match((await run(['players', 'list', 'local'])).err, /local:pond .*Pond.*ready/);
    for (const name of ['local', 'local@qwen']) {
      assert.match((await run(['keys', 'budget', name], '', false)).err, /Local players cost \$0 and do not use a budget/);
    }
    assert.match((await run(['--code', '--left', id, 'Change it'], '', false)).err, /only play chat/);
    const plan = JSON.parse((await run(['plan', '--players', id, '--json', 'Write a note'])).out);
    assert(plan.local_only && !plan.planner);
    assert.equal(plan.disclosures[0].context_tokens, 262144);
    assert.equal(plan.disclosures[0].model_class, 'local_chat');
    assert.equal(plan.disclosures[0].session.max_slots, 1);
    assert.equal(plan.pieces[0].cost_estimate, 0);
    const root = path.join(home, '.spar/api-keys');
    const registry = path.join(root, 'registry.json');
    const saved = fs.readFileSync(registry, 'utf8');
    assert(!saved.includes(secret));
    for (const key of JSON.parse(saved).local.keys) {
      const dir = path.join(root, key.ledgerDir);
      assert.deepEqual(fs.readdirSync(dir), ['secret']);
      if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'secret')).mode & 0o777, 0o600);
    }
    const before = state.requests;
    for (const edited of ['https://api.openai.com/v1', 'http://pc.lake.ts.net:8443', 'https://100.64.1.2:8443']) {
      fs.writeFileSync(registry, saved.replace(url, edited));
      assert.match((await run(['--left', id, '--turns', '1', 'Test'], '', false)).err, /tailnet/);
      assert.equal(state.requests, before);
    }
    fs.writeFileSync(registry, saved);
    // A local player is never silently paired with a cloud player.
    const requests = state.requests;
    assert.match((await run(['--auto', '--left', id, '--turns', '2', 'Test'], '', false)).err, /Name the other player with --right/);
    assert.match((await run(['--auto', '--right', id, '--turns', '2', 'Test'], '', false)).err, /Name the other player with --left/);
    assert.equal(state.requests, requests);
    assert(!fs.existsSync(path.join(home, 'cloud-call')));
    ok('local key commands, model discovery, V1 plan, zero budget and edited registry refusal');
    require('./fakes/windows-dpapi');
    assert.deepEqual(runs.redactKeyInput([secret]), ['[redacted]']);
    const agent = local.makePlayer('qwen');
    assert.deepEqual(agent.inputs, { text: true, images: false });
    assert.equal(agent.noWeb, true);
    assert.deepEqual(runs.runBilling([agent]), ['local']);
    assert(!JSON.stringify(agent).includes(url));
    // A match is local-only only when every seated player is local, whatever the caller says.
    const seat = extra => require('../lib/hub/matches').startMatch({ files: [], models: {}, efforts: {}, left: id, right: 'local:pond',
      localAgents: { [id]: agent, 'local:pond': local.makePlayer('pond') }, localOnly: true, ...extra }, 'Task', false);
    for (const extra of [{}, { p3: id }, { p3: id, p4: 'local:pond' }]) {
      assert.equal(seat(extra).local_only, true);
      assert.equal(seat(extra).billing, 'local');
    }
    for (const extra of [{ p3: 'claude' }, { p4: 'codex' }, { p3: id, p4: 'claude' }, { right: 'claude' }, { left: 'claude' }]) {
      const record = seat(extra);
      assert.equal(record.local_only, false);
      assert(!('billing' in record) && !('cost_usd' in record));
    }
    const chunks = [];
    options.parts = ['Blue ', secret.slice(0, 9), secret.slice(9), ' Lake'];
    const first = await agent.play({ prompt: 'Note ' + secret, onText: text => chunks.push(text) });
    assert.equal(first.text, 'Blue [redacted] Lake');
    assert(chunks.includes('Blue ') && !chunks.some(text => text.includes(secret.slice(0, 9))));
    delete options.parts;
    await agent.play({ prompt: 'Continue', resume: first.session });
    assert.equal(state.chats.at(-1).messages.length, 4);
    await agent.play({ prompt: 'Separate session' });
    await agent.play({ prompt: 'Third', resume: first.session });
    assert.equal(state.chats.at(-1).messages.length, 6);
    assert(!JSON.stringify(state.chats.at(-1)).includes('Separate session'));
    const changed = saved.replace(url, 'http://127.0.0.1:12345');
    fs.writeFileSync(registry, changed);
    await assert.rejects(agent.play({ prompt: 'Do not send' }), /changed/);
    fs.writeFileSync(registry, saved);
    for (const [name, value, pattern] of [['redirect', url + '/health', /redirect/], ['secret', 'different', /rejected/],
      ['error', true, /incomplete/], ['truncated', true, /incomplete/], ['length', true, /model limit/], ['drop', true, /unreachable/]]) {
      const count = state.requests;
      options[name] = value;
      await assert.rejects(agent.play({ prompt: 'Test' }), pattern);
      assert.equal(state.requests, count + 1);
      delete options[name];
      options.secret = secret;
    }
    ok('authenticated SSE, split secrets, slow first byte, history, redirects and interrupted replies');
    // The terminal deadline never counts a local turn's wait for the local server: a turn that waits
    // longer than the deadline for its first byte still succeeds.
    options.prefill = 1500;
    const waited = await require('../lib/match').play({
      task: 'Local wait', left: id, right: id, leftAgent: agent, rightAgent: agent, web: false, code: false,
      interactive: false, auto: true, turns: 1, models: {}, efforts: {}, noHistory: true, quiet: true, noAnim: true,
      cwd: home, turnDeadlineMs: 300,
    });
    options.prefill = 40;
    assert.equal(waited.turns, 1);
    assert.match(waited.answer, /Blue Lake Supply/);
    assert.equal(waited.log[0].truncated, undefined);
    ok('a local turn that waits longer than the terminal deadline still succeeds');
    if (sqlite) await replay(home, run, ok);
    else {
      await run(['--left', id, '--turns', '1', 'Private note']);
      const pending = path.join(home, '.spar/history-pending');
      assert(fs.readdirSync(pending).some(name => fs.readFileSync(path.join(pending, name), 'utf8').includes('"local_only":true')));
    }
    assert.match((await run(['players', 'list'])).err, /local:qwen .*ready/);
    assert.match((await run(['doctor'])).err, /local:qwen .*ready/);
    await run(['keys', 'remove', 'local', 'pond'], '', false);
    keys.edit('remove', 'local', 'pond', undefined, keys.removalTarget('local', 'pond'));
    assert.equal(keys.inventory('local').length, 1);
    assert.deepEqual(fs.readdirSync(path.join(root, keys.resolve('local', 'qwen').ledgerDir)), ['secret']);
    server.close();
    await assert.rejects(agent.probe(), /unreachable/);
    assert.match((await run(['--left', id, '--turns', '1', 'Test'], '', false)).err, /unreachable/);
    ok('local doctor, confirmed removal and offline refusal');
  } finally {
    if (server.listening) server.close();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
};
