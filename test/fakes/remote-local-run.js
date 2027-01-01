'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
assert.ok(process.env.SPAR_HUB_DIR && process.env.SPAR_TEST_DISABLE_API_KEYCHAIN === '1');
// Keep the remote bridge and recording path real. Only the player calls use stand-ins.
require('./local-cli');
require('./local-connector-stubs');
const local = require('../../lib/local-player');
const makePlayer = local.makePlayer;
const reply = 'Juniper lake';
local.makePlayer = alias => ({
  ...makePlayer(alias),
  reachable: () => ({ done: Promise.resolve(true), ok: true }),
  async play() {
    await delay(20);
    return { text: reply, cost: 0 };
  }
});
const { openHub, addProject, addAccount, grant } = require('../../lib/hub/store');
const { initialize, runScope } = require('../../lib/hub/runs');
const { createMcpHandler } = require('../../lib/remote/bridge');

async function check(db) {
  initialize(db);
  require('../../lib/api-keys').add('local', 'qwen', 'fixture-local-key', {
    url: 'http://127.0.0.1:8000', model: 'fixture-qwen', displayName: 'Qwen', contextTokens: 8192, auto: false
  });
  const project = addProject(db, 'Lake');
  db.exec('CREATE TABLE remote_checkpoint_grants (account_id TEXT, project_id TEXT)');
  function app(label) {
    const id = addAccount(db, 'remote', label);
    grant(db, id, project);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(id, project, runScope);
    const client = { id, approved: true, last_used: new Date().toISOString() };
    const bridge = mode => createMcpHandler({ activation: { mode }, db, checkPrivate() {}, checkRuns() {},
      store: { lock: work => work(), state: () => ({ mode }), config: () => ({ clients: [client] }), audit() {} } });
    const runs = bridge('RUNS'), history = bridge('PRIVATE');
    return async (name, args, archive = false) => {
      const handler = archive || ['get_conversation', 'search_history'].includes(name) ? history : runs;
      const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'spar_' + name, arguments: args } });
      const send = (status, body) => {
        assert.equal(status, 200);
        return JSON.parse(body).result;
      };
      const response = handler.handle(client, raw, {}, send, undefined, undefined, undefined, undefined, () => ({}));
      const result = response.afterLock ? await response.afterLock() : response;
      const text = result.content[0].text;
      return result.isError ? { error: text } : JSON.parse(text);
    };
  }
  const first = app('Phone'), other = app('Tablet');
  const wait = { wait_seconds: 40, progress: false };
  const plan = await first('plan_run', { project, players: ['qwen'], task: 'Name a lake', recall: false });
  assert.equal(plan.local_only, true, JSON.stringify(plan));
  const started = await first('start_run', { plan_id: plan.plan_id, ...wait });
  assert.equal(started.status, 'completed', JSON.stringify(started));
  const run = { run_id: started.run_id };
  const saved = JSON.parse(db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(run.run_id).raw_json);
  const update = db.prepare('UPDATE matches SET raw_json = ? WHERE id = ?');
  // A connection lists the runs it started itself, and another connection does not (below).
  assert.deepEqual((await first('list_runs', {})).items.map(item => item.run_id), [run.run_id]);
  const legacy = { ...saved };
  delete legacy.connector_account;
  const q = require('../../lib/hub/quarantine');
  // An older version wrote this record here, so it keeps the proof that it ran on this computer.
  q.keepingProof(db, run.run_id, () => update.run(JSON.stringify(legacy), run.run_id));
  const status = await first('get_run', run);
  assert.equal(status.error, undefined);
  assert.equal(status.result.reply, reply);
  assert.equal(status.turns[0].model, 'fixture-qwen');
  assert.ok(status.elapsed_s > 0);
  const events = await first('get_run_events', run);
  assert.equal(events.items[0].reply, reply);
  assert.equal(events.elapsed_s, status.elapsed_s);
  const result = await first('get_run_result', run);
  assert.equal(result.reply, reply);
  assert.equal(result.turns[0].model, 'fixture-qwen');
  assert.equal(result.elapsed_s, status.elapsed_s);
  assert.equal(Object.hasOwn(events.items[0], 'model'), false);
  assert.deepEqual((await first('list_runs', {})).items.map(item => item.run_id), [run.run_id]);
  for (const tool of ['get_run', 'get_run_events', 'get_run_result', 'cancel_run']) {
    const denied = await other(tool, run);
    assert.match(denied.error, /Run access denied/);
    assert.deepEqual(denied, await other(tool, { run_id: randomUUID() }));
  }
  assert.deepEqual((await other('list_runs', {})).items, []);
  assert.match((await first('get_conversation', { conversation: run.run_id })).error, /unknown conversation/i);
  assert.equal((await first('search_history', { query: 'Juniper' })).total, 0);
  for (const record of [{ ...legacy, sync_origin: 'another-device' }, { ...legacy, connector_account: randomUUID() }]) {
    update.run(JSON.stringify(record), run.run_id);
    for (const tool of ['get_run', 'get_run_result']) {
      assert.match((await first(tool, run)).error, /Run access denied/);
    }
  }
  update.run(JSON.stringify(saved), run.run_id);
  q.markMatch(db, run.run_id);
  db.prepare("DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE content=?)").run(reply);
  for (const tool of ['get_run', 'get_run_events', 'get_run_result']) {
    const held = await first(tool, run);
    assert.equal(held.error, undefined);
    assert.doesNotMatch(JSON.stringify(held), /Juniper/);
  }
  const consult = await first('consult', { project, player: 'qwen', question: 'Name a tree', recall: false, ...wait });
  assert.equal(consult.status, 'completed', JSON.stringify(consult));
  assert.equal(consult.result.reply, reply);
  const mixed = await first('run', { project, players: ['qwen', 'claude'], task: 'Compare lakes', recall: false, ...wait });
  assert.equal(mixed.status, 'completed', JSON.stringify(mixed));
  assert.equal(mixed.local_only, false);
  const answers = await first('get_run_events', { run_id: mixed.run_id });
  assert.deepEqual(answers.items.map(item => item.reply), [reply, 'claude answer', 'claude final answer']);
  assert.equal((await first('get_conversation', { conversation: mixed.run_id })).id, mixed.run_id);
  // The closing prompt quotes the local answer too. Both hits belong to the mixed run.
  const hits = await first('search_history', { query: 'Juniper' });
  assert.equal(hits.total, 2);
  assert.deepEqual(hits.items.map(hit => hit.conversation_id), [mixed.run_id, mixed.run_id]);

  // The mixed run has released replies visible outside the starting app.
  const shared = { run_id: mixed.run_id };
  db.prepare("UPDATE matches SET raw_json = json_set(raw_json, '$.sync_origin', 'another-device') WHERE id = ?").run(mixed.run_id);
  assert.match((await first('get_run_events', shared)).error, /Run access denied/);
  const starter = db.prepare('SELECT account_id FROM connector_runs WHERE id = ?').get(mixed.run_id).account_id;
  db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id = ?').run(starter, project);
  assert.match((await first('get_run_events', shared, true)).error, /Run access denied/);
  const archived = await other('get_run_events', shared, true);
  assert.deepEqual(archived.items.map(item => item.reply), [reply, 'claude answer', 'claude final answer']);
  grant(db, starter, project);
  assert.match((await first('cancel_run', shared, true)).error, /Run access denied/);

  db.prepare("UPDATE matches SET raw_json = json_set(json_remove(raw_json, '$.sync_origin'), '$.connector_account', ?) WHERE id = ?")
    .run(randomUUID(), mixed.run_id);
  assert.match((await first('get_run', shared, true)).error, /Run access denied/);
}

const db = openHub(process.env.SPAR_HUB_DIR);
check(db).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => db.close());
