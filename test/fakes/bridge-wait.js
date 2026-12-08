'use strict';

// Drives lib/remote/bridge.js in RUNS mode with a stand-in store and OAuth, in its own process. The
// store's lock behaves like the real one: synchronous, and a second taker gets REMOTE_BUSY.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-bridge-wait-'));
let client;
require('../../lib/remote/oauth').createOAuth = () => ({ authenticate: () => client, challenge: 'Bearer', handle: () => {}, sync: () => {} });
const { attachBridge } = require('../../lib/remote/bridge');
const { openHub, addAccount, addProject } = require('../../lib/hub/store');
const { initialize, runScope } = require('../../lib/hub/runs');
const { startMatch, saveMatch } = require('../../lib/hub/matches');

const activation = { mode: 'RUNS', run: 'test-run', pid: process.pid, dir: root, port: 1 };
let held = false;
let lockTaken = 0;
const store = {
  state: () => ({ ...activation }),
  lock(work) {
    if (held) throw Object.assign(new Error('Another remote operation is in progress.'), { code: 'REMOTE_BUSY' });
    held = true;
    lockTaken++;
    try { return work(); } finally { held = false; }
  },
  config: () => ({ clients: [client] }),
  saveConfig() {}, audit() {}, checkSynthetic() {}
};

function bridge(options = {}) {
  const server = new EventEmitter();
  attachBridge(server, { activation, db: options.db, identity: null, store, issuer: 'https://bridge.test', local: 'http://127.0.0.1:1',
    print() {}, checkRuns() {}, stops: new Set(), ...options });
  return body => new Promise(resolve => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url: '/mcp', method: 'POST', complete: true,
      headers: { host: 'bridge.test', 'content-type': 'application/json', authorization: 'Bearer test' } });
    const res = new EventEmitter();
    let status;
    res.writeHead = code => { status = code; };
    res.end = text => {
      res.writableEnded = true;
      let parsed = text;
      try { parsed = JSON.parse(text); } catch { /* plain text refusal */ }
      resolve({ status, body: parsed });
      res.emit('finish');
    };
    res.destroy = () => { res.destroyed = true; resolve({ status: 'destroyed' }); };
    server.emit('request', req, res);
  });
}

let next = 0;
const rpc = (call, name, args) => call({ jsonrpc: '2.0', id: ++next, method: 'tools/call', params: { name: 'spar_' + name, arguments: args } });
const text = reply => {
  assert.equal(reply.status, 200, JSON.stringify(reply));
  const result = reply.body.result;
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
};
const within = (promise, ms, what) => Promise.race([promise, delay(ms).then(() => assert.fail(what))]);

(async () => {
  const db = openHub(path.join(root, 'hub'));
  try {
    initialize(db);
    const account = addAccount(db, 'remote', 'Phone');
    client = { id: account, approved: true, revoked: false, images: false, last_used: new Date().toISOString() };
    const project = addProject(db, 'Phone project');
    const other = addProject(db, 'Bound project');
    for (const id of [project, other]) db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, id, runScope);
    const running = () => {
      const record = startMatch({ left: 'claude', right: 'codex', files: [], models: {}, efforts: {} }, 'Held run', false);
      Object.assign(record, { connector_project: project, connector_account: account, run_mode: 'fast' });
      const time = new Date().toISOString();
      db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
        .run(record.id, account, project, '{}', time, time);
      saveMatch(db, record);
      db.prepare("INSERT INTO connector_run_leases VALUES (?, 'run', ?, ?, NULL)")
        .run(record.id, JSON.stringify({ ...record, label: 'Phone' }), Date.now());
      return record;
    };
    const finish = record => {
      Object.assign(record, { status: 'finished', ended_at: new Date().toISOString(), outcome: { ended_reason: 'cancelled', completed_turns: 0 } });
      delete record.writer;
      saveMatch(db, record);
      db.prepare('DELETE FROM connector_run_leases WHERE run_id = ?').run(record.id);
    };
    const call = bridge({ db });

    // A get_run wait does not hold the operation lock, so a cancel is answered while it waits.
    const first = running();
    const waiting = rpc(call, 'get_run', { run_id: first.id, wait_seconds: 50 });
    await delay(100);
    assert.equal(held, false, 'The lock is free while a run wait is pending.');
    const cancelled = text(await within(rpc(call, 'cancel_run', { run_id: first.id }), 2000, 'cancel_run waited behind get_run'));
    assert.equal(cancelled.cancellation_requested, true);
    finish(first);
    assert.equal(text(await within(waiting, 2000, 'the wait did not see the end')).status, 'cancelled');
    console.log('a remote cancel_run is answered while a get_run wait is pending, and the wait holds no lock');

    // Waits are capped below the request limit: past twelve, a call answers at once and a slot stays free.
    const second = running();
    const waits = Array.from({ length: 12 }, () => rpc(call, 'get_run', { run_id: second.id, wait_seconds: 50 }));
    await delay(100);
    const extra = text(await within(rpc(call, 'get_run', { run_id: second.id, wait_seconds: 50 }), 2000, 'a thirteenth wait was held'));
    assert.equal(extra.status, 'running');
    assert.equal(text(await within(rpc(call, 'cancel_run', { run_id: second.id }), 2000, 'no slot left for cancel_run')).cancellation_requested, true);
    finish(second);
    for (const reply of await within(Promise.all(waits), 2000, 'waits did not end')) assert.equal(text(reply).status, 'cancelled');
    console.log('remote run waits keep request slots free for calls that do not wait');

    // A bound project is the default for a run plan. Without one, two run grants mean naming a project.
    db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run('openrouter:test/model', 'test-provider', 2);
    const plan = { task: 'Question', players: ['openrouter:test/model'], turns: 1 };
    const refused = text(await rpc(call, 'plan_run', plan));
    assert.equal(refused.error, 'Name a project for runs on this connection (Phone). Projects it can run in: "Bound project", "Phone project".');
    const bound = bridge({ db, boundProject: other });
    const planned = text(await rpc(bound, 'plan_run', plan));
    assert.equal(db.prepare('SELECT project_id FROM connector_runs WHERE id = ?').get(planned.plan_id).project_id, other);
    assert.ok(lockTaken > 0);
    console.log('the remote bridge passes its bound project to run tools as the default project');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
