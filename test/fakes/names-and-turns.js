'use strict';

// Plain player names and refusal reasons, every turn in a run result, remote progress over server-sent
// events and recall from a project named in the task. Drives lib/remote/bridge.js in RUNS mode with a
// stand-in store and OAuth, in its own process with its own home folder. Project names are made up.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-names-turns-'));
process.env.HOME = process.env.USERPROFILE = root;

// Lockdown passes and CLIs are stood in for, so the alias checks start no real CLI.
let lockdown = true;
const recipes = require('../../lib/connector-recipes');
const realRefusal = recipes.connectorRefusal;
const agents = require('../../lib/agents');
agents.connectorRefusal = id => lockdown ? realRefusal(id) : null;
require('../../lib/run').pinCli = () => process.execPath;
agents.AGENTS.gemini.signedIn = async () => false;
agents.AGENTS.codex.signedIn = async () => true;
agents.AGENTS.claude.signedIn = async () => {
  require('../../lib/usage').claudeAccount('claude', require('../fixtures/player-usage.json').signIn);
  return true;
};
require('../../lib/openrouter').checkConnectorKey = async () => true;
let recalled;
const recall = require('../../lib/hub/recall');
recall.brief = (db, project) => {
  recalled = project;
  throw Object.assign(new Error('Stopped after recall in this test.'), { expose: true });
};
// The server builds the brief apart, and passes brief's arguments as a list.
recall.briefApart = async (db, [project]) => recall.brief(db, project);

let client;
require('../../lib/remote/oauth').createOAuth = () => ({ authenticate: () => client, challenge: 'Bearer', handle: () => {}, sync: () => {} });
const { attachBridge } = require('../../lib/remote/bridge');
const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');
const { initialize, runScope, chatsProject } = require('../../lib/hub/runs');
const { startMatch, saveMatch } = require('../../lib/hub/matches');
const runPlayers = require('../../lib/hub/run-players');

const activation = { mode: 'RUNS', run: 'test-run', pid: process.pid, dir: root, port: 1 };
const audit = [];
const store = {
  state: () => ({ ...activation }), lock: work => work(), config: () => ({ clients: [client] }),
  saveConfig() {}, audit(entry) { audit.push(entry); }, checkSynthetic() {}
};

function bridge(db, mode = 'RUNS') {
  const server = new EventEmitter();
  const active = { ...activation, mode };
  const activeStore = { ...store, state: () => ({ ...active }) };
  attachBridge(server, { activation: active, db, identity: null, store: activeStore, issuer: 'https://bridge.test', local: 'http://127.0.0.1:1',
    print() {}, checkRuns() {}, checkPrivate() {}, stops: new Set() });
  return (body, accept, protocol) => new Promise(resolve => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url: '/mcp', method: 'POST', complete: true, headers: { host: 'bridge.test',
      'content-type': 'application/json', authorization: 'Bearer test', ...(accept && { accept }), ...(protocol && { 'mcp-protocol-version': protocol }) } });
    const res = new EventEmitter();
    let status;
    let headers;
    let streamed = '';
    res.writeHead = (code, sent) => { status = code; headers = sent; res.headersSent = true; };
    res.write = text => { streamed += text; res.emit('chunk', text); return true; };
    res.end = (text = '') => {
      res.writableEnded = true;
      if (headers?.['Content-Type'] === 'text/event-stream') {
        const events = (streamed + text).split('\n\n').filter(Boolean).map(chunk => {
          assert.match(chunk, /^event: message\ndata: /);
          return JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6));
        });
        resolve({ status, headers, events, body: events.at(-1) });
      } else {
        let parsed = text;
        try { parsed = JSON.parse(text); } catch { /* plain text */ }
        resolve({ status, headers, body: parsed });
      }
      res.emit('finish');
    };
    res.destroy = () => { res.destroyed = true; resolve({ status: 'destroyed' }); };
    server.emit('request', req, res);
  });
}

let next = 0;
const rpc = (call, name, args, { token, accept, protocol } = {}) => call({ jsonrpc: '2.0', id: ++next, method: 'tools/call',
  params: { name: 'spar_' + name, arguments: args, ...(token !== undefined && { _meta: { progressToken: token } }) } }, accept, protocol);
const text = reply => {
  assert.equal(reply.status, 200, JSON.stringify(reply));
  const result = reply.body.result;
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
};

(async () => {
  const db = openHub(path.join(root, 'hub'));
  try {
    initialize(db);
    const account = addAccount(db, 'remote', 'Phone');
    client = { id: account, approved: true, revoked: false, images: false, last_used: new Date().toISOString() };
    const chats = chatsProject(db);
    const allow = project => db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    allow(chats);
    const call = bridge(db);
    // Before initialize, protocol_version is null and a missing Accept header logs "none".
    await rpc(call, 'get_run', { run_id: 'missing' });
    assert.deepEqual(audit.splice(0).map(({ progress_token, accept, protocol_version, response, progress_sent }) =>
      [progress_token, accept, protocol_version, response, progress_sent]), [
      [false, 'none', null, 'json', 0]
    ]);
    await call({ jsonrpc: '2.0', id: ++next, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    assert.deepEqual(audit.splice(0), [{
      client_id: account, event: 'initialize', client_name: null, client_version: null,
      capabilities_declared: false, capabilities: []
    }]);
    const initialized = await call({ jsonrpc: '2.0', id: ++next, method: 'initialize', params: {
      protocolVersion: '2025-06-18', clientInfo: { name: 'Moonkite Desk', version: '1.2.3' },
      capabilities: { experimental: { privateValue: 'hidden-capability-value' } }
    } });
    assert.equal(initialized.body.result.protocolVersion, '2025-06-18');
    const initAudit = audit.splice(0);
    assert.deepEqual(initAudit, [{
      client_id: account, event: 'initialize', client_name: 'Moonkite Desk', client_version: '1.2.3',
      capabilities_declared: true, capabilities: ['experimental']
    }]);
    assert.ok(!JSON.stringify(initAudit).includes('hidden-capability-value'));
    const api = 'openrouter:test/model';
    db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run(api, 'test-provider', 2);

    // (a) Plain names, in any case, become real ids. Profiles are kept.
    assert.deepEqual(['ChatGPT', ' ChatGPT ', 'gpt', 'OPENAI', 'Google', 'anthropic', 'Fable', 'chatgpt@work', 'Claude', 'claude@second', 'mystery']
      .map(runPlayers.realPlayer), ['codex', 'codex', 'codex', 'codex', 'gemini', 'claude', 'anthropic:claude-fable-5-2', 'codex@work', 'claude', 'claude@second', 'mystery']);
    let refused = text(await rpc(call, 'consult', { player: 'ChatGPT', question: 'One question' }));
    assert.match(refused.error, /^ChatGPT \(Codex\) is unavailable for connector runs\. /);
    assert.match(refused.error, new RegExp(`Players that work right now: [^.]*${api.replace(/[/.]/g, '\\$&')}`));
    assert.doesNotMatch(refused.error, /right now: [^.]*\bcodex\b/);
    refused = text(await rpc(call, 'consult', { player: 'chatgpt5', question: 'One question' }));
    assert.match(refused.error, /^"chatgpt5" is not a player name spar knows\. Players that work right now: .*Plain names work too: chatgpt, gpt or openai for codex/);
    refused = text(await rpc(call, 'consult', { player: 'openrouter:other/model', question: 'One question' }));
    assert.match(refused.error, /^openrouter:other\/model is not allowed in connector runs\. The owner can allow it with: spar runs enable-api /);
    refused = text(await rpc(call, 'consult', { player: 'fable', question: 'One question' }));
    assert.match(refused.error, /^Claude Fable 5\.2 on the Claude API budget is unavailable: No Claude API key is set up\. Run spar keys add anthropic <alias>.*Players that work right now: /);
    lockdown = false;
    const cold = text(await rpc(call, 'consult', { player: 'Google', question: 'One question', recall: false }, { accept: 'application/json' }));
    assert.equal(cold.status, 'error', JSON.stringify(cold));
    assert.ok(cold.notices.some(notice => /^gemini.*Subscription sign-in.*Players that work right now: claude, codex, openrouter:test\/model/.test(notice)), JSON.stringify(cold));
    assert.match(text(await rpc(call, 'plan_run', { task: 'Question', players: ['claude', 'codex'], closer: 'mystery', web: false })).error,
      /^"mystery" is not a player name spar knows\. Players that work right now: claude, gemini, codex, openrouter:test\/model\./);
    assert.match(text(await rpc(call, 'plan_run', { task: 'Question', players: ['claude', 'codex'], closer: 'gemini' })).error,
      /closer from players/);
    const offline = text(await rpc(call, 'plan_run', { task: 'Question', mode: 'relay', players: ['claude', 'google'], web: false }));
    assert.ok(offline.notices.includes('Gemini may still search the web even when web is off.'));
    // Not signed in, from the last sign-in check: the listing checks Gemini, which says no.
    const listed = text(await rpc(call, 'list_players', {}));
    assert.deepEqual(listed.items.find(item => item.id === 'codex').aliases, ['chatgpt', 'gpt', 'openai']);
    assert.deepEqual(listed.items.find(item => item.id === 'anthropic:claude-fable-5-2').aliases, ['fable']);
    assert.match(listed.player_names, /chatgpt, gpt or openai for codex, google for gemini/);
    for (let tries = 0; tries < 100; tries++) {
      if (text(await rpc(call, 'list_players', {})).items.find(item => item.id === 'gemini').signed_in === false) break;
      await delay(20);
    }
    // At the usage limit: Claude is refused with its usage reason and left out of the working names.
    const usageEvent = structuredClone(require('../fixtures/player-usage.json').claude);
    const reset = Math.floor(Date.now() / 1000) + 3600;
    usageEvent.rate_limit_info.resetsAt = usageEvent.rate_limit_info.unifiedWindows.seven_day.resetsAt = reset;
    await agents.AGENTS.claude.signedIn();
    require('../../lib/usage').createUsage({ home: root }).observe('claude', usageEvent);
    refused = text(await rpc(call, 'plan_run', { task: 'Question', players: ['Anthropic', 'codex'] }));
    // A capped Claude makes spar check sign-ins first. Gemini is not signed in here, so it is not listed.
    assert.match(refused.error, /^Claude's plan limit is used up .*Players that work right now: codex, openrouter:test\/model\.$/);
    fs.unlinkSync(path.join(root, '.spar', 'usage.json'));
    refused = text(await rpc(call, 'plan_run', { task: 'Question', players: ['google', 'chatgpt'] }));
    assert.match(refused.error, /^gemini is not signed in on the owner's computer\. Players that work right now: claude, codex, openrouter:test\/model\./);
    const descriptions = (await call({ jsonrpc: '2.0', id: ++next, method: 'tools/list' })).body.result.tools;
    for (const name of ['spar_run', 'spar_plan_run']) {
      assert.match(descriptions.find(tool => tool.name === name).inputSchema.properties.players.description, /chatgpt, gpt or openai mean codex/);
    }
    assert.match(descriptions.find(tool => tool.name === 'spar_consult').inputSchema.properties.player.description, /google means gemini/);
    // Accepted: the real ids are stored and reported.
    const planned = text(await rpc(call, 'plan_run', { task: 'Question', players: ['ChatGPT', 'Claude'], mode: 'relay', closer: 'CHATGPT' }));
    assert.equal(planned.error, undefined, JSON.stringify(planned));
    assert.deepEqual(planned.turn_order, ['claude', 'codex']);
    assert.equal(planned.closer, 'codex');
    assert.ok(planned.notices.includes('Player names: ChatGPT means codex.'), JSON.stringify(planned.notices));
    assert.deepEqual(JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(planned.plan_id).plan).players, ['codex', 'claude']);
    lockdown = true;
    console.log('connector run tools accept plain player names in any case, store the real id, and every player refusal says why and lists the names that work');

    // (b) A player that spoke twice keeps both turns in the result, in order, each paged on its own.
    const stamp = new Date().toISOString();
    const relay = startMatch({ players: ['claude', 'codex'], files: [], models: {}, efforts: {} }, 'Relay task', false);
    const replies = ['Opening '.repeat(3500), 'Middle reply', 'Closing reply'];
    relay.turns = replies.map((reply, index) => ({ turn: index + 1, sequence: index + 1, round: index < 2 ? 1 : 2,
      side: relay.players[index % 2].side, attempts: [{ prompt: 'Relay task', started_at: stamp, ended_at: stamp, reply }] }));
    Object.assign(relay, { connector_project: chats, connector_account: account, status: 'finished', ended_at: stamp,
      outcome: { ended_reason: 'limit', completed_turns: 3 } });
    delete relay.writer;
    db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
      .run(relay.id, account, chats, '{}', stamp, stamp);
    saveMatch(db, relay);
    const result = text(await rpc(call, 'get_run_result', { run_id: relay.id }));
    assert.deepEqual(result.turns.map(({ player, turn }) => [player, turn]), [['claude', 1], ['codex', 2], ['claude', 3]]);
    assert.deepEqual(result.player_replies.map(({ player, turn }) => [player, turn]), [['claude', 3], ['codex', 2]]);
    assert.equal(result.reply, 'Closing reply');
    assert.equal(result.turns[0].reply, replies[0].slice(0, 12_000));
    assert.equal(result.turns[0].next_offset, 12_000);
    assert.match(result.next, /turn set to its turn and offset set to its next_offset/);
    let full = result.turns[0].reply;
    for (let offset = result.turns[0].next_offset; offset !== null;) {
      const page = text(await rpc(call, 'get_run_result', { run_id: relay.id, turn: 1, offset }));
      assert.equal(page.reply, undefined);
      assert.equal(page.player_replies, undefined);
      assert.deepEqual(page.turns.map(({ turn }) => turn), [1]);
      full += page.turns[0].reply;
      offset = page.turns[0].next_offset;
    }
    assert.equal(full, replies[0]);
    assert.equal(text(await rpc(call, 'get_run_result', { run_id: relay.id, turn: 5 })).error, 'No such turn.');
    assert.equal(text(await rpc(call, 'get_run_result', { run_id: relay.id, turn: 1, player: 'claude' })).error, 'Set player or turn, not both.');
    assert.equal(text(await rpc(call, 'get_run_result', { run_id: relay.id, player: 'ChatGPT' })).player_replies[0].player, 'codex');
    // A two-turn solo relay has turn pages and keeps its legacy single reply.
    const solo = startMatch({ players: ['claude'], files: [], models: {}, efforts: {} }, 'Solo task', false);
    solo.turns = [replies[0], 'Solo closing'].map((reply, index) => ({
      turn: index + 1, sequence: index + 1, side: solo.players[0].side,
      attempts: [{ prompt: 'Solo task', started_at: stamp, ended_at: stamp, reply }]
    }));
    Object.assign(solo, { connector_project: chats, connector_account: account, status: 'finished', ended_at: stamp,
      outcome: { ended_reason: 'limit', completed_turns: 2 } });
    delete solo.writer;
    db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
      .run(solo.id, account, chats, '{}', stamp, stamp);
    saveMatch(db, solo);
    const soloResult = text(await rpc(call, 'get_run_result', { run_id: solo.id }));
    assert.ok(Array.isArray(soloResult.turns), JSON.stringify(soloResult));
    assert.deepEqual(soloResult.turns.map(({ player, turn }) => [player, turn]), [['claude', 1], ['claude', 2]]);
    assert.equal(soloResult.player_replies, undefined);
    assert.equal(soloResult.reply, 'Solo closing');
    const soloPage = text(await rpc(call, 'get_run_result', { run_id: solo.id, turn: 1, offset: soloResult.turns[0].next_offset }));
    assert.equal(soloPage.turns[0].reply, replies[0].slice(soloResult.turns[0].next_offset, 24_000));
    // Long turns are cut to fit the remote response limit, with the paging hint.
    const longRelay = startMatch({ players: ['claude', 'codex'], files: [], models: {}, efforts: {} }, 'Long relay task', false);
    longRelay.turns = Array.from({ length: 6 }, (_, index) => ({ turn: index + 1, sequence: index + 1, side: longRelay.players[index % 2].side,
      attempts: [{ prompt: 'Long relay task', started_at: stamp, ended_at: stamp, reply: String(index).repeat(9000) }] }));
    Object.assign(longRelay, { connector_project: chats, connector_account: account, status: 'finished', ended_at: stamp,
      outcome: { ended_reason: 'limit', completed_turns: 6 } });
    delete longRelay.writer;
    db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
      .run(longRelay.id, account, chats, '{}', stamp, stamp);
    saveMatch(db, longRelay);
    const long = await rpc(call, 'get_run_result', { run_id: longRelay.id });
    assert.ok(JSON.stringify(long.body).length <= 40_000);
    const cut = text(long);
    assert.equal(cut.turns.length, 6);
    assert.ok(cut.turns.every(turn => turn.next_offset > 0 && turn.reply.length === turn.next_offset));
    assert.match(cut.next, /turn set to its turn/);
    console.log('get_run_result returns every turn in order, keeps the latest replies, pages each turn and stays within the remote limit');

    // (c) Progress over server-sent events on the request's own response.
    const running = startMatch({ players: ['claude', 'codex'], files: [], models: {}, efforts: {} }, 'Held run', false);
    running.turn_limit = 2;
    Object.assign(running, { connector_project: chats, connector_account: account });
    const first = { prompt: 'Held run', started_at: new Date().toISOString() };
    running.turns = [{ turn: 1, side: running.players[0].side, attempts: [first] }];
    db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
      .run(running.id, account, chats, '{}', stamp, stamp);
    saveMatch(db, running);
    db.prepare("INSERT INTO connector_run_leases VALUES (?, 'run', ?, ?, NULL)").run(running.id, JSON.stringify({ ...running, label: 'Phone' }), Date.now());
    audit.length = 0;
    const optedOut = await rpc(call, 'get_run', { run_id: running.id, wait_seconds: 1, progress: false },
      { token: 'json-only', accept: 'application/json, text/event-stream;q=0' });
    assert.equal(optedOut.headers['Content-Type'], 'application/json');
    assert.equal(text(optedOut).status, 'running');
    assert.match(text(optedOut).message, /run is still going/i);
    const { readSince, waitForRun } = require('../../lib/hub/run-status');
    const initialMarker = async (record, run_id = record.id) =>
      (await waitForRun(() => ({ record, run_id, status: 'running' }), {}, new Set(), () => true,
        undefined, { follow: readSince(undefined, run_id) })).since;
    const follow = rpc(call, 'get_run', { run_id: running.id, since: await initialMarker(running) },
      { token: 'visible', accept: 'application/json, text/event-stream' });
    const streamed = rpc(call, 'get_run', { run_id: running.id, wait_seconds: 50, progress: false }, { token: 'tok-1', accept: 'application/json, text/event-stream; q=0.5' });
    const streamedId = next;
    await delay(400);
    Object.assign(first, { ended_at: new Date().toISOString(), reply: 'First answer' });
    saveMatch(db, running);
    const delta = await follow;
    assert.equal(delta.headers['Content-Type'], 'application/json');
    const newReply = text(delta);
    assert.equal(newReply.status, 'running');
    assert.deepEqual(newReply.turns.map(turn => turn.reply), ['First answer']);
    assert.equal(newReply.show_now, undefined);
    await delay(600);
    Object.assign(running, { status: 'finished', ended_at: new Date().toISOString(), outcome: { ended_reason: 'limit', completed_turns: 1 } });
    delete running.writer;
    saveMatch(db, running);
    db.prepare('DELETE FROM connector_run_leases WHERE run_id = ?').run(running.id);
    const sse = await streamed;
    assert.equal(sse.headers['Content-Type'], 'text/event-stream');
    const progress = sse.events.filter(item => item.method === 'notifications/progress').map(item => item.params);
    assert.ok(progress.length >= 2, JSON.stringify(sse.events));
    assert.ok(progress.every((item, index) => item.progressToken === 'tok-1' && item.progress === index + 1));
    assert.match(progress[0].message, /^Claude is thinking, turn 1 of 2, /);
    assert.ok(progress.some(item => item.message === 'Claude finished turn 1 (12 characters). ChatGPT is next.'), JSON.stringify(progress));
    assert.equal(sse.body.id, streamedId);
    assert.equal(text(sse).status, 'completed');
    // Without event-stream in Accept, or without a token, the answer is plain JSON as before.
    const plain = await rpc(call, 'get_run', { run_id: running.id, wait_seconds: 1, progress: false }, { token: 'tok-2', accept: 'application/json' });
    assert.equal(plain.headers['Content-Type'], 'application/json');
    assert.equal(text(plain).status, 'completed');
    const noToken = await rpc(call, 'get_run', { run_id: running.id }, { accept: 'application/json, text/event-stream', protocol: '2025-11-25' });
    assert.equal(noToken.headers['Content-Type'], 'application/json');
    const noEvents = await rpc(call, 'get_run', { run_id: running.id }, { token: 0, accept: 'Text/Event-Stream' });
    assert.equal(noEvents.headers['Content-Type'], 'application/json');
    const otherAccept = await rpc(call, 'get_run', { run_id: running.id }, { token: null, accept: 'text/plain', protocol: 'secret-proto-header' });
    assert.equal(otherAccept.headers['Content-Type'], 'application/json');
    assert.deepEqual(audit.map(({ progress_token, accept, protocol_version, response, progress_sent }) =>
      [progress_token, accept, protocol_version, response, progress_sent]), [
      [true, 'json', '2025-06-18', 'json', 0],
      [true, 'json+sse', '2025-06-18', 'json', 0],
      [true, 'json+sse', '2025-06-18', 'sse', progress.length],
      [true, 'json', '2025-06-18', 'json', 0],
      [false, 'json+sse', '2025-11-25', 'json', 0],
      [true, 'sse', '2025-06-18', 'json', 0],
      [false, 'other', '2025-06-18', 'json', 0]
    ]);
    for (const value of ['tok-1', 'tok-2', 'json-only', 'text/event-stream', 'text/plain', 'secret-proto-header']) {
      assert.ok(!JSON.stringify(audit).includes(value));
    }
    console.log('the remote bridge sends strictly increasing run progress as server-sent events when the caller accepts them, and plain JSON otherwise');

    const complete = text(await rpc(call, 'get_run', { run_id: running.id, since: newReply.since }));
    assert.equal(complete.status, 'completed');
    assert.deepEqual(complete.turns, []);
    assert.equal(complete.result.reply, 'First answer');
    const longDelta = text(await rpc(call, 'get_run', { run_id: longRelay.id, since: await initialMarker(undefined, longRelay.id) }));
    assert.equal(longDelta.turns.length, 6);
    assert.equal(longDelta.result.reply.length, longDelta.result.next_offset);
    const page = longDelta.turns[0];
    const more = text(await rpc(call, 'get_run_events', { run_id: longRelay.id, sequence: page.turn, text_offset: page.next_offset }));
    assert.equal(page.reply + more.items[0].reply, '0'.repeat(9000));
    console.log('the remote bridge accepts since markers, returns new turn pages as JSON and skips replies already delivered');

    // (d) A project named in the task is used for recall when the connection can run in it.
    const lanternfish = addProject(db, 'Lanternfish');
    const fish = addProject(db, 'Moonfish');
    allow(lanternfish);
    const ask = (task, extra = {}) => rpc(call, 'plan_run', { task, players: [api], ...extra }).then(text);
    const named = await ask('What is my lanternfish project about?');
    assert.equal(named.error, undefined, JSON.stringify(named));
    assert.ok(named.notices.includes('Recall: on, using the Lanternfish project, named in your request. To turn it off, ask not to use your memory. To go deeper, ask to dig into your past chats.'), JSON.stringify(named.notices));
    const stored = row => JSON.parse(db.prepare('SELECT project_id, plan FROM connector_runs WHERE id = ?').get(row.plan_id).plan);
    assert.deepEqual(stored(named).recall_project, { id: lanternfish, name: 'Lanternfish' });
    assert.equal(stored(named).history_scope.recall_project, lanternfish);
    assert.equal(db.prepare('SELECT project_id FROM connector_runs WHERE id = ?').get(named.plan_id).project_id, chats);
    // Only whole words: a longer word is not the title.
    assert.equal(stored(await ask('Lanternfishs are cute')).recall_project, undefined);
    // No grant, no recall from it: the title is not even matched.
    const ungranted = await ask('What is my Moonfish project about?');
    assert.equal(stored(ungranted).recall_project, undefined);
    assert.ok(ungranted.notices.some(notice => notice.startsWith('Recall: on, with approved memory')));
    assert.ok(!JSON.stringify(ungranted).includes(fish));
    // Recall off or an explicit project: nothing is named.
    assert.equal(stored(await ask('Lanternfish question', { recall: false })).recall_project, undefined);
    // Two granted titles named: ambiguous, so neither is used.
    allow(fish);
    const both = await ask('Compare Lanternfish and Moonfish');
    assert.equal(stored(both).recall_project, undefined);
    assert.ok(both.notices.includes('Your request names more than one project (Lanternfish, Moonfish), so recall used none of them. Name one project to recall from it.'));
    const revokeRun = project => db.prepare('DELETE FROM connector_permissions WHERE account_id = ? AND project_id = ?').run(account, project);
    revokeRun(chats);
    const noChats = await ask('Tell me about Lanternfish');
    assert.equal(noChats.error, undefined, JSON.stringify(noChats));
    assert.equal(db.prepare('SELECT project_id FROM connector_runs WHERE id = ?').get(noChats.plan_id).project_id, lanternfish);
    assert.equal(stored(noChats).history_scope.recall_project, lanternfish);
    assert.ok(noChats.notices.some(notice => notice.startsWith('Recall: on, using the Lanternfish project')));
    assert.equal(text(await rpc(call, 'start_run', { plan_id: noChats.plan_id })).error, 'Stopped after recall in this test.');
    assert.equal(recalled.id, lanternfish);
    revokeRun(fish);
    assert.equal(stored(await ask('Tell me about Lanternfish')).history_scope.recall_project, lanternfish);
    allow(fish);
    allow(chats);
    // start_run recalls from the pinned project, and refuses when its grant is gone.
    const started = text(await rpc(call, 'start_run', { plan_id: named.plan_id }));
    assert.equal(started.error, 'Stopped after recall in this test.');
    assert.equal(recalled.id, lanternfish);
    db.prepare('DELETE FROM connector_permissions WHERE account_id = ? AND project_id = ?').run(account, lanternfish);
    assert.equal(text(await rpc(call, 'start_run', { plan_id: named.plan_id })).error,
      'The project named for recall is no longer available on this connection. Create a new plan.');
    // A history-only grant (access_grants) counts on a private full-access bridge, never on runs-only.
    db.exec(`CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (
      account_id TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY(account_id, project_id))`);
    const kelp = addProject(db, 'Kelpfox');
    grant(db, account, kelp);
    assert.equal(stored(await ask('What is my Kelpfox project about?')).recall_project, undefined);
    const privateCall = bridge(db, 'PRIVATE');
    const historyNamed = text(await rpc(privateCall, 'plan_run', { task: 'What is my Kelpfox project about?', players: [api] }));
    assert.equal(historyNamed.error, undefined, JSON.stringify(historyNamed));
    assert.deepEqual(stored(historyNamed).recall_project, { id: kelp, name: 'Kelpfox' });
    assert.equal(stored(historyNamed).history_scope.recall_project, kelp);
    assert.equal(stored(historyNamed).history_scope.project, true);
    recalled = undefined;
    assert.equal(text(await rpc(privateCall, 'start_run', { plan_id: historyNamed.plan_id })).error, 'Stopped after recall in this test.');
    assert.equal(recalled.id, kelp);
    db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id = ?').run(account, kelp);
    assert.equal(text(await rpc(privateCall, 'start_run', { plan_id: historyNamed.plan_id })).error,
      'The project named for recall is no longer available on this connection. Create a new plan.');
    console.log('a project-less run recalls from a granted project named in the task, says so, pins it for start_run, and never uses an ungranted or ambiguous one');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
