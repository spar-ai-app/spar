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
const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');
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
  return (body, onFrame) => new Promise(resolve => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url: '/mcp', method: 'POST', complete: true,
      headers: { host: 'bridge.test', 'content-type': 'application/json', authorization: 'Bearer test' } });
    const res = new EventEmitter();
    if (onFrame) {
      req.headers.accept = 'text/event-stream';
      res.write = onFrame;
    }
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
    const running = (players = ['claude', 'codex']) => {
      const record = startMatch({ players, files: [], models: {}, efforts: {} }, 'Held run', false);
      Object.assign(record, { connector_project: project, connector_account: account, run_mode: 'fast' });
      const time = new Date().toISOString();
      db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
        .run(record.id, account, project, '{}', time, time);
      saveMatch(db, record);
      db.prepare("INSERT INTO connector_run_leases VALUES (?, 'run', ?, ?, NULL)")
        .run(record.id, JSON.stringify({ ...record, label: 'Phone' }), Date.now());
      return record;
    };
    const finish = (record, outcome = { ended_reason: 'cancelled', completed_turns: 0 }) => {
      Object.assign(record, { status: 'finished', ended_at: new Date().toISOString(), outcome });
      delete record.writer;
      saveMatch(db, record);
      db.prepare('DELETE FROM connector_run_leases WHERE run_id = ?').run(record.id);
    };
    const call = bridge({ db });

    {
      const initialProjects = text(await rpc(call, 'list_projects', {}));
      const added = addProject(db, 'Recently granted project');
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, added, runScope);
      const latestProjects = text(await rpc(call, 'list_projects', {}));
      assert.equal(latestProjects.total, initialProjects.total + 1);
      assert.ok(latestProjects.items.some(item => item.id === added));
      db.prepare('DELETE FROM connector_permissions WHERE account_id = ? AND project_id = ?').run(account, added);

      const listing = text(await rpc(call, 'list_players', { project }));
      assert.ok(listing.items.some(item => item.signed_in === null && item.signed_in_note));

      const searching = running(['codex']);
      searching.turns.push({ turn: 1, sequence: 1, side: searching.players[0].side, attempts: [
        { prompt: 'Check a fixture', started_at: searching.started_at, web_search: true, searching_web: true }
      ] });
      saveMatch(db, searching);
      const activeSearch = text(await rpc(call, 'get_run', { run_id: searching.id, wait_seconds: 0 }));
      assert.match(activeSearch.show_now, /Codex is searching the web/);
      const events = text(await rpc(call, 'get_run_events', { run_id: searching.id }));
      assert.equal(events.items[0].progress, 'Codex is searching the web');
      finish(searching);
      const result = text(await rpc(call, 'get_run_result', { run_id: searching.id }));
      assert.equal(result.elapsed_s, (Date.parse(searching.ended_at) - Date.parse(searching.started_at)) / 1000);
      console.log('remote project listing, search progress and elapsed time use the current hub records');
    }

    // Large escaped progress tokens and the last RPC event share one HTTP body.
    const stream = running();
    const token = '\u0001'.repeat(128);
    const frames = [];
    const streamed = await call({ jsonrpc: '2.0', id: token, method: 'tools/call', params: {
      name: 'spar_get_run', _meta: { progressToken: token },
      arguments: { run_id: stream.id, wait_seconds: 5, progress: false }
    } }, frame => {
      frames.push(frame);
      if (frames.length !== 1) return;
      const stamp = new Date().toISOString();
      stream.turns = stream.players.map(({ side }, index) => ({
        turn: index + 1, sequence: index + 1, side,
        attempts: [{ prompt: 'Stream', started_at: stamp, ended_at: stamp, reply: '界'.repeat(20_000) }]
      }));
      stream.result = { sequence: 1 };
      finish(stream, { ended_reason: 'limit', completed_turns: 2 });
    });
    assert.ok(frames.length);
    const wireBytes = Buffer.byteLength(frames.join('') + streamed.body);
    assert.ok(wireBytes <= 40_000, `SSE response used ${wireBytes} bytes`);
    const final = text({ status: streamed.status, body: JSON.parse(streamed.body.split('data: ')[1]) });
    assert.ok(final.result.reply.length > 0);
    assert.equal(final.result.next_offset, final.result.reply.length);

    // A get_run wait does not hold the operation lock, so a cancel is answered while it waits.
    const first = running();
    const waiting = rpc(call, 'get_run', { run_id: first.id, wait_seconds: 50, progress: false });
    await delay(100);
    assert.equal(held, false, 'The lock is free while a run wait is pending.');
    const cancelled = text(await within(rpc(call, 'cancel_run', { run_id: first.id }), 2000, 'cancel_run waited behind get_run'));
    assert.equal(cancelled.cancellation_requested, true);
    finish(first);
    assert.equal(text(await within(waiting, 2000, 'the wait did not see the end')).status, 'cancelled');
    console.log('a remote cancel_run is answered while a get_run wait is pending, and the wait holds no lock');

    // Waits are capped below the request limit: past twelve, a call answers at once and a slot stays free.
    const second = running();
    const waits = Array.from({ length: 12 }, () => rpc(call, 'get_run', { run_id: second.id, wait_seconds: 50, progress: false }));
    await delay(100);
    const extra = text(await within(rpc(call, 'get_run', { run_id: second.id, wait_seconds: 50, progress: false }), 2000, 'a thirteenth wait was held'));
    assert.equal(extra.status, 'running');
    assert.ok(extra.poll_after_s >= 5 && extra.poll_after_s <= 30);
    assert.equal(text(await within(rpc(call, 'cancel_run', { run_id: second.id }), 2000, 'no slot left for cancel_run')).cancellation_requested, true);
    finish(second);
    for (const reply of await within(Promise.all(waits), 2000, 'waits did not end')) assert.equal(text(reply).status, 'cancelled');
    console.log('remote run waits keep request slots free for calls that do not wait');

    const maple = running();
    const mapleArgs = { run_id: maple.id, wait_seconds: 50 };
    const visible = rpc(call, 'get_run', mapleArgs);
    let legacyReturned = false;
    const legacy = rpc(call, 'get_run', { ...mapleArgs, progress: false }).then(reply => {
      legacyReturned = true;
      return text(reply);
    });
    await delay(100);
    const mapleTime = new Date().toISOString();
    maple.turns = [{ turn: 1, sequence: 1, side: maple.players[0].side,
      attempts: [{ prompt: 'Review Maple Moth', started_at: mapleTime, ended_at: mapleTime, reply: 'Maple Moth found an answer.' }] }];
    saveMatch(db, maple);
    const update = text(await within(visible, 2000, 'the first turn did not end the visible wait'));
    assert.equal(update.status, 'running');
    assert.match(update.show_now, /^Asking Claude and ChatGPT/);
    assert.deepEqual(update.turns.map(turn => turn.reply), ['Maple Moth found an answer.']);
    assert.ok(update.since);
    assert.ok(update.next.includes(update.since));
    assert.equal(legacyReturned, false);
    const following = rpc(call, 'get_run', { ...mapleArgs, since: update.since });
    finish(maple, { ended_reason: 'limit', completed_turns: 1 });
    const complete = text(await within(following, 2000, 'the follow-up did not see completion'));
    assert.equal(complete.status, 'completed');
    assert.deepEqual(complete.turns, []);
    const oldStatus = await within(legacy, 2000, 'the timed wait did not see completion');
    assert.equal(oldStatus.status, 'completed');
    assert.equal(oldStatus.since, undefined);
    console.log('an explicit 50-second remote wait shows the first answer while the legacy wait stays open');

    // A bound project is the default for a run plan. Without one, two run grants mean naming a project.
    db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run('openrouter:test/model', 'test-provider', 2);
    const plan = { task: 'Question', players: ['openrouter:test/model'], turns: 1 };
    const refused = text(await rpc(call, 'plan_run', plan));
    assert.equal(refused.error, 'Name a project for runs on this connection (Phone). Projects it can run in: "Bound project", "Phone project".');
    const bound = bridge({ db, boundProject: other });
    const planned = text(await rpc(bound, 'plan_run', plan));
    assert.equal(db.prepare('SELECT project_id FROM connector_runs WHERE id = ?').get(planned.plan_id).project_id, other);
    const task = '梟'.repeat(32_000);
    const longPlan = text(await rpc(bound, 'plan_run', { ...plan, task }));
    assert.ok(longPlan.plan_id, JSON.stringify(longPlan));
    assert.match(longPlan.notices.join(' '), /preview shows the first 512 characters/);
    assert.equal(db.prepare("SELECT json_extract(plan, '$.task') AS task FROM connector_runs WHERE id = ?")
      .get(longPlan.plan_id).task, task);
    assert.equal((await rpc(bound, 'consult', { question: task })).status, 413);
    const completed = running();
    const stamp = new Date().toISOString();
    completed.turns = completed.players.map(({ side }, index) => ({
      turn: index + 1, sequence: index + 1, side, round: 1,
      attempts: [{ prompt: 'Held run', started_at: stamp, ended_at: stamp, reply: String(index).repeat(15_000) }]
    }));
    delete completed.run_mode;
    saveMatch(db, completed);
    const unfinished = text(await rpc(call, 'get_run_result', { run_id: completed.id }));
    assert.equal(unfinished.reply, '1'.repeat(12_000));
    assert.equal(unfinished.player_replies, undefined);
    completed.run_mode = 'fast';
    completed.result = { sequence: 1, player: completed.players[0].id };
    completed.notices = ['\\'.repeat(4250)];
    completed.warnings = ['W'.repeat(7500)];
    finish(completed, { ended_reason: 'limit', completed_turns: 2 });
    const result = text(await rpc(call, 'get_run_result', { run_id: completed.id }));
    assert.equal(result.reply.length, 12_000);
    assert.deepEqual(result.notices, completed.notices);
    assert.deepEqual(result.warnings, completed.warnings);
    assert.equal(result.next_offset, 12_000);
    assert.deepEqual(result.player_replies.map(({ turn }) => turn), [1, 2]);
    assert.ok(result.player_replies.every(({ reply, next_offset }) => reply.length === next_offset && next_offset > 0));
    assert.match(result.next, /with player set to its ID and offset set to its next_offset/);
    assert.doesNotMatch(result.next, /spar_propose_memory|spar_create_checkpoint/);
    const pageTwo = text(await rpc(call, 'get_run_result', { run_id: completed.id, offset: result.next_offset }));
    assert.deepEqual(pageTwo.player_replies.map(({ reply }) => reply.slice(0, 10)), ['0'.repeat(10), '1'.repeat(10)]);
    for (const [index, first] of result.player_replies.entries()) {
      let full = first.reply;
      let offset = first.next_offset;
      while (offset !== null) {
        const page = text(await rpc(call, 'get_run_result', { run_id: completed.id, player: first.player, offset }));
        assert.equal(page.reply, undefined);
        assert.equal(page.player_replies.length, 1);
        full += page.player_replies[0].reply;
        offset = page.player_replies[0].next_offset;
      }
      assert.equal(full, String(index).repeat(15_000));
    }
    assert.match(text(await rpc(call, 'get_run_result', { run_id: completed.id, player: 'unknown' })).error, /Unknown player/);
    let boundary = 15_000;
    const original = index => String(index) + '\u0001'.repeat(boundary) + '😀' + '\u0001'.repeat(15_000 - boundary) + ' end';
    const saveRelay = () => {
      const relay = running(['codex', 'gemini', 'claude', 'openrouter:test/model']);
      delete relay.run_mode;
      relay.turns = Array.from({ length: 6 }, (_, index) => ({
        turn: index + 1, sequence: index + 1, side: relay.players[index % relay.players.length].side,
        attempts: [{ prompt: 'Relay task', started_at: stamp, ended_at: stamp, reply: original(index) }]
      }));
      finish(relay, { ended_reason: 'limit', completed_turns: 6 });
      return relay.id;
    };
    const sample = text(await rpc(call, 'get_run_events', { run_id: saveRelay() }));
    const bytes = Buffer.byteLength(JSON.stringify(JSON.stringify(sample)));
    assert.ok(bytes <= 38_000 && bytes > 38_000 - 6 * 7, 'the page leaves room for the envelope');
    // Put an emoji at the last character of the page. It costs fewer bytes than the escaped control.
    boundary = sample.items[0].next_offset - 2;
    const run_id = saveRelay();
    const events = text(await rpc(call, 'get_run_events', { run_id }));
    assert.equal(events.error, undefined);
    assert.equal(events.items.length, 6);
    for (const item of events.items) {
      const { sequence, reply_chars } = item;
      assert.equal(reply_chars, Array.from(original(sequence - 1)).length);
      assert.equal(item.next_offset, Array.from(item.reply).length);
      assert.equal(Array.from(item.reply)[boundary + 1], '😀');
      let { reply, next_offset } = item;
      while (next_offset !== null) {
        const page = text(await rpc(call, 'get_run_events', { run_id, sequence, text_offset: next_offset }));
        assert.equal(page.items.length, 1, JSON.stringify(page));
        reply += page.items[0].reply;
        next_offset = page.items[0].next_offset;
      }
      assert.equal(reply, original(sequence - 1));
    }
    console.log('the remote bridge pages six long turn replies within its response limit');

    const files = Array.from({ length: 32 }, (_, index) => '\u0001'.repeat(255) + String.fromCharCode(65 + index));
    grant(db, account, other);
    const deniedPlan = text(await rpc(bound, 'plan_run', { ...plan, task: '\u0001'.repeat(32_000), files, folder_id: '\u0001'.repeat(256) }));
    assert.match(deniedPlan.error, /attachments are unavailable/);
    const deniedStart = text(await rpc(bound, 'start_run', { plan_id: longPlan.plan_id, files }));
    assert.match(deniedStart.error, /attachments are unavailable/);

    console.log('remote run tools accept a 32000-character Unicode task and page all player replies');

    assert.ok(lockTaken > 0);
    console.log('the remote bridge passes its bound project to run tools as the default project');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
