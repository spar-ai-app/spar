'use strict';
// Runs in its own process with a throwaway HOME: a connector debate of the fake Codex CLI and a Claude API budget
// player. The Claude API is an injected fetch, so nothing opens a socket. Prints one line
// per passed check for test/anthropic-connector.js.
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./windows-dpapi');

const key = 'fixture-budget-connector-key-never-print';
const cedar = 'fixture-budget-connector-cedar-never-print';
const birch = 'fixture-budget-connector-birch-never-print';
const safe = value => [key, cedar, birch].every(secret => !value.includes(secret));
const keychain = new Map();
const state = process.env.FAKE_STATE;
process.env.SPAR_TEST_DISABLE_API_KEYCHAIN = '1';
// Record every process spar starts, and any launch that carries the key in its arguments or environment.
const launches = [];
for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const original = childProcess[method];
  childProcess[method] = function (...args) {
    const options = args.find(arg => arg && typeof arg === 'object' && !Array.isArray(arg));
    const seen = JSON.stringify([args.filter(arg => typeof arg !== 'function'), options?.env ?? process.env]);
    launches.push({ method, file: String(args[0]), key: !safe(seen) });
    if (method === 'spawnSync' && args[0] === '/usr/bin/security') {
      const [action, , service] = args[1];
      if (action === '-i') {
        const [, name, value] = /^add-generic-password -s (\S+) -a spar -w (\S+)\n$/.exec(options.input);
        keychain.set(name, value);
        return { status: 0 };
      }
      return { status: keychain.has(service) ? 0 : 44, stdout: keychain.get(service) ?? '' };
    }
    return original.apply(this, args);
  };
}

// The legacy suite exercises the mocked Keychain throughout.
if (process.platform === 'darwin' && !process.env.SPAR_TEST_CONNECTOR_KEY_SELECTION) {
  delete process.env.SPAR_TEST_DISABLE_API_KEYCHAIN;
}

const anthropic = require('../../lib/anthropic');
const { configure } = require('../../lib/anthropic-budget');
const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');
const { initialize, runScope } = require('../../lib/hub/runs');
const { createTools } = require('../../lib/hub/mcp-tools');
const { callTool } = require('../../lib/hub/mcp');
const { matchDetails } = require('../../lib/hub/matches');
const { recipes } = require('../../lib/connector-recipes');

const requests = [];
const reply = 'Budget answer with search.';
let broken = false;
let unauthorized = false;
const fetch = async (url, options) => {
  requests.push({ url, headers: options.headers, body: JSON.parse(options.body) });
  if (unauthorized) return new Response(null, { status: 401 });
  // A stream that ends after message_start: the reservation stays in the budget.
  if (broken) return new Response('data: ' + JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 900 } } }) + '\n\n');
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 900, output_tokens: 1 } } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reasoning' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } },
    { type: 'content_block_start', index: 2, content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] } },
    { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: reply } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 300, server_tool_use: { web_search_requests: 1 } } },
    { type: 'message_stop' },
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
};
const make = anthropic.makePlayer;
const hasKey = anthropic.hasKey;
anthropic.makePlayer = model => make(model, { keyReader: () => key, fetch });
let keyPresent = true;
anthropic.hasKey = () => keyPresent;
const cost = (900 * 8000 + 300 * 40000 + 1e7) / 1e9;

(async () => {
  fs.mkdirSync(path.join(os.homedir(), '.spar'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(os.homedir(), '.spar', 'lockdown-probes.json'), JSON.stringify([{ provider: 'codex',
    platform: process.platform, recipe: recipes.codex.id, version: 'fake-codex 1.0', passed: true }]), { mode: 0o600 });
  const db = openHub(process.env.SPAR_HUB_DIR);
  const project = addProject(db, 'Budget project', '');
  const account = addAccount(db, 'test', 'Budget caller');
  grant(db, account, project);
  initialize(db);
  db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
  const tools = createTools(db, { id: account }, { connector: { stops: new Set() } });
  const call = (name, args) => {
    const result = callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked');
    const text = result.content[0].text;
    assert.ok(safe(text));
    return result.isError ? { error: text } : JSON.parse(text);
  };
  // Run tools that check availability or wait for progress return a promise.
  const callAsync = async (name, args) => {
    const result = await callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked');
    const text = result.content[0].text;
    assert.ok(safe(text));
    return result.isError ? { error: text } : JSON.parse(text);
  };
  const fable = 'anthropic:claude-fable-5-2';
  const listed = () => call('list_players', { project, limit: 100 }).items.filter(item => item.id.startsWith('anthropic:'));

  if (process.env.SPAR_TEST_CONNECTOR_KEY_SELECTION) {
    anthropic.makePlayer = make;
    anthropic.hasKey = hasKey;
    const keys = require('../../lib/api-keys');
    const provider = 'anthropic';
    const other = provider + ':claude-haiku-5-5';
    const until = new Date(Date.now() + 2 * 3600000).toISOString();
    const invoke = (mode, player) => mode === 'consult'
      ? callAsync('consult', { project, player, question: 'Check key selection', wait_seconds: 20 })
      : callAsync('run', { project, task: 'Check key selection', players: [player, other + '@birch'],
        mode, wait_seconds: 20, progress: false });
    const modes = ['consult', 'fast', 'relay'];
    // Missing-key advice is available before configuring either player.
    for (const mode of modes) {
      const unavailable = mode === 'consult' ? await invoke(mode, fable)
        : await callAsync('plan_run', { project, task: 'Check missing key', mode, players: [fable, other] });
      assert.match(unavailable.error, /spar keys add anthropic <alias>.*spar keys budget anthropic@<alias>/);
    }
    // Switch to the in-process mock for managed Keychain writes and reads.
    if (process.platform === 'darwin') delete process.env.SPAR_TEST_DISABLE_API_KEYCHAIN;
    keys.add(provider, 'cedar', cedar);
    assert.equal(keys.resolve(provider).alias, 'cedar');
    assert.equal(keys.inventory(provider).find(key => key.default)?.alias, 'cedar');
    keys.add(provider, 'birch', birch);
    assert.equal(keys.inventory(provider).find(key => key.default)?.alias, 'cedar');
    assert.equal(keys.resolve(provider, 'birch').auto, false);
    assert.equal(keys.resolve(provider, 'cedar').alias, 'cedar');
    for (const alias of ['cedar', 'birch']) {
      configure(['--cap', '100', '--until', until], () => {}, keys.budgetPaths(provider, alias));
    }
    const originalFetch = global.fetch;
    global.fetch = fetch;
    const completed = async (mode, player) => {
      const before = requests.length;
      let run = await invoke(mode, player);
      for (let tries = 0; run.status === 'running' && tries < 300; tries++) {
        await new Promise(resolve => setTimeout(resolve, 30));
        run = await callAsync('get_run', { run_id: run.run_id });
      }
      assert.equal(run.status, 'completed', JSON.stringify(run));
      assert.ok(requests.slice(before).some(request => request.headers['x-api-key'] === cedar));
    };
    for (const mode of modes) await completed(mode, fable);
    keys.edit('auto', provider, 'birch', 'on');
    keys.edit('auto', provider, 'cedar', 'off');
    for (const mode of modes) {
      const before = requests.length;
      const refused = await invoke(mode, fable);
      assert.match(refused.error, /auto-pick off.*spar keys auto anthropic@cedar on.*spar keys default anthropic/);
      assert.equal(requests.length, before);
      await completed(mode, fable + '@cedar');
    }
    global.fetch = originalFetch;
    console.log('fast, relay and consult show setup advice, run with the first default, and allow an explicit pin when auto-pick is off');
    db.close();
    return;
  }

  const setUp = 'Claude API has no budget set. Run spar keys budget anthropic --amount <usd> --expires <date>.';
  assert.deepEqual(listed().map(item => [item.id, item.available, item.reason]),
    anthropic.models.map(model => ['anthropic:' + model, false, setUp]));
  const noBudget = (await callAsync('consult', { project, player: 'FaBlE', question: 'Question' })).error;
  assert.ok(noBudget.startsWith(`Claude Fable 5.2 on the Claude API budget is unavailable: ${setUp} Nothing else was started in its place. Ask the user what to do. `), noBudget);
  assert.match(noBudget, /(?:Players that work|No player works) right now/);
  assert.doesNotMatch(noBudget, /right now: [^.]*(?:anthropic:|\bfable\b)/);
  const until = new Date(Date.now() + 2 * 3600000).toISOString();
  configure(['--cap', '100', '--until', until], () => {});
  keyPresent = false;
  const noKey = listed().find(item => item.id === fable);
  assert.equal(noKey.available, false);
  assert.equal(noKey.reason, 'No Claude API key is set up. Run spar keys add anthropic <alias>, then spar keys budget anthropic@<alias> --amount <usd> --expires <date>.');
  keyPresent = true;
  const ready = listed().find(item => item.id === fable);
  assert.deepEqual(ready, { id: fable, provider: 'anthropic', billing: 'api_budget', signed_in: null, usage: 'unknown',
    available: true, busy: false, key_alias: 'default', budget_left_usd: 100, budget_until: until, aliases: ['fable'] });
  console.log('connector listing shows Claude API players unavailable with the fix command, then available with the budget left');

  const plan = await callAsync('plan_run', { project, task: 'Compare two options', players: ['codex', fable], turns: 2, web: true });
  assert.ok(plan.plan_id, JSON.stringify(plan));
  assert.deepEqual(plan.disclosures[1], { player: fable, provider: 'anthropic', task: 'Compare two options', web: true,
    system_prompt: require('../../lib/openrouter').SYSTEM, via: 'anthropic_api', billing: 'api_budget',
    first_prompt: null, peer_output: true, history_scope: "only the run's project",
    roster: 'The roster is in every prompt for this relay. Names include profiles when needed to tell players apart. If an automatic player is skipped, the run prompt can differ from this preview.' });
  assert.equal(call('start_run', { plan_id: plan.plan_id, wait_seconds: 0, progress: false }).status, 'running');
  let status;
  for (let tries = 0; tries < 300; tries++) {
    status = (await callAsync('get_run', { run_id: plan.plan_id })).status;
    if (status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(status, 'completed', JSON.stringify(matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?')
    .get(plan.plan_id)).turns));
  const result = call('get_run_result', { run_id: plan.plan_id });
  assert.equal(result.reply, reply);
  assert.deepEqual(result.billing, ['api_budget']);
  const record = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(plan.plan_id));
  const [codexTurn, fableTurn] = record.turns.map(turn => turn.attempts.at(-1));
  assert.equal(codexTurn.billing, 'subscription');
  assert.equal(fableTurn.billing, 'api_budget');
  assert.equal(fableTurn.cost_usd, cost);
  assert.equal(Math.round(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.spar', 'anthropic-budget.json'), 'utf8')).spent_usd * 1e9),
    Math.round(cost * 1e9));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(requests[0].headers['x-api-key'], key);
  assert.deepEqual(requests[0].body.tools, [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }]);
  assert.equal('thinking' in requests[0].body, false);
  console.log('a connector debate of Codex and Claude Fable completes with api_budget billing and the attempt cost');

  // The fake claude CLI never started, every process that did start was the codex stand-in or a
  // system helper, and no launch carried the key.
  const started = fs.readFileSync(path.join(state, 'args.log'), 'utf8').trim().split('\n').map(line => line.split(' ')[0]);
  assert.deepEqual([...new Set(started)], ['codex']);
  assert.equal(fs.existsSync(path.join(state, 'keys-claude')), false);
  assert.ok(launches.length > 0);
  assert.deepEqual(launches.filter(launch => launch.key), []);
  assert.ok(!launches.some(launch => /(?:^|[\\/])claude(?:\.cmd)?$/.test(launch.file)));
  console.log('the budget run never starts the Claude CLI and no child process sees the key');

  // A failed Claude API budget attempt records the cost it left in the budget: here the full reservation.
  broken = true;
  const budgetFile = path.join(os.homedir(), '.spar', 'anthropic-budget.json');
  const spentBefore = Math.round(JSON.parse(fs.readFileSync(budgetFile, 'utf8')).spent_usd * 1e9);
  const consult = await callAsync('consult', { project, player: fable, question: 'Broken question', wait_seconds: 0 });
  assert.equal(consult.status, 'running', JSON.stringify(consult));
  let failed;
  for (let tries = 0; tries < 300; tries++) {
    failed = await callAsync('get_run', { run_id: consult.run_id });
    if (failed.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(failed.status, 'error', JSON.stringify(failed));
  const failedAttempt = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(consult.run_id)).turns[0].attempts[0];
  const spentAfter = Math.round(JSON.parse(fs.readFileSync(budgetFile, 'utf8')).spent_usd * 1e9);
  assert.ok(failedAttempt.cost_usd > 0);
  assert.equal(Math.round(failedAttempt.cost_usd * 1e9), spentAfter - spentBefore);
  console.log('a failed Claude API budget attempt records the reservation it left in the budget as its cost');
  unauthorized = true;
  const lostKey = await callAsync('consult', { project, player: 'fable', question: 'Check the key' });
  assert.equal(lostKey.status, 'error');
  assert.equal(lostKey.error_code, 'api_budget_unavailable');
  assert.equal(lostKey.notices.length, 2);
  assert.match(lostKey.notices[1], /Players that work right now: /);
  assert.deepEqual([lostKey.notices[0], lostKey.notices[1].split(' Players that work right now: ')[0]], [
    'Recall: on, with approved memory from this project and, where this connection is allowed, matching past chats from this project and approved general memory. To turn it off, ask not to use your memory. To go deeper, ask to dig into your past chats.',
    'Claude Fable 5.2 on the Claude API budget is unavailable: Claude API request failed (HTTP 401). Nothing else was started in its place. Ask the user what to do.'
  ]);
  assert.equal(lostKey.result.reply, null);
  console.log('a named Fable consult stops when the Claude API refuses its key at launch');

  const { addFolder, scanFiles } = require('../../lib/hub/files');
  const shared = path.join(state, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'spruce.txt'), '梟'.repeat(200_000));
  addFolder(db, project, shared);
  scanFiles(db, project);
  const spent = JSON.parse(fs.readFileSync(budgetFile, 'utf8')).spent_usd;
  const shortReservation = anthropic.reservationFor(fable.split(':')[1], 8192, false);
  configure(['--cap', (spent + shortReservation / 1e9).toFixed(9), '--until', until], () => {});
  const beforeLarge = requests.length;
  const large = await callAsync('run', { project, task: 'Review Spruce', players: [fable], files: ['spruce.txt'], wait_seconds: 20, progress: false });
  assert.equal(large.error_code, 'api_budget_unavailable', JSON.stringify(large));
  assert.equal(requests.length, beforeLarge);
  console.log('Claude API budget reserves the full evidence prompt before sending a request');
  // Exercise the real managed player and key store, including legacy migration, through MCP.
  anthropic.makePlayer = make;
  anthropic.hasKey = hasKey;
  const keys = require('../../lib/api-keys');
  const provider = 'anthropic';
  if (process.platform === 'darwin') keychain.set('spar-anthropic-api', key);
  else fs.writeFileSync(path.join(os.homedir(), '.spar', 'anthropic-api-key'), key, { mode: 0o600 });
  const legacyBefore = fs.readFileSync(budgetFile, 'utf8');
  keys.add(provider, 'cedar', cedar);
  keys.add(provider, 'birch', birch);
  keys.edit('default', provider, 'cedar');
  keys.edit('auto', provider, 'cedar', 'on');
  const ledger = alias => keys.ledger(provider, keys.resolve(provider, alias));
  const cedarLedger = ledger('cedar');
  const birchLedger = ledger('birch');
  const cap = paths => configure(['--cap', '20', '--until', until], () => {}, paths);
  const budgetState = paths => JSON.parse(fs.readFileSync(paths.file, 'utf8'));
  const current = () => listed().find(item => item.id === fable);
  assert.match(current().reason, /no budget set.*budget anthropic@cedar/);
  cap(cedarLedger);
  cap(birchLedger);
  fs.writeFileSync(cedarLedger.file, JSON.stringify({ ...budgetState(cedarLedger), until: '2000-01-01T00:00:00.000Z' }));
  assert.match(current().reason, /expired.*budget anthropic@cedar/);
  cap(cedarLedger);
  assert.equal(current().key_alias, 'cedar');
  assert.equal(current().budget_left_usd, 20);
  const missing = await callAsync('consult', { project, player: fable + '@missing', question: 'Unknown pin' });
  assert.match(missing.error, /spar players keys list anthropic/);

  const actualCost = (900 * 8000 + 300 * 40000) / 1e9;
  const charged = [];
  global.fetch = async (url, options) => {
    const first = charged.length === 0;
    const paths = charged.length < 2 ? cedarLedger : birchLedger;
    const secret = charged.length < 2 ? cedar : birch;
    assert.ok(options.headers['x-api-key'] === secret);
    assert.ok(budgetState(paths).spent_usd >= 5.12);
    assert.equal(fs.readFileSync(budgetFile, 'utf8'), legacyBefore);
    charged.push(paths.keyId);
    // Force a continuation after changing the default. Its reservation still belongs to Cedar.
    if (first) {
      keys.edit('auto', provider, 'cedar', 'off');
      keys.edit('default', provider, 'default');
    }
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 900 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer ' + secret } },
      { type: 'message_delta', delta: { stop_reason: first ? 'max_tokens' : 'end_turn' }, usage: { output_tokens: 300 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  };
  for (const [player, alias] of [[fable, 'cedar'], [fable + '@birch', 'birch']]) {
    const run = await callAsync('consult', { project, player, question: 'Check the selected budget' });
    assert.equal(run.status, 'completed', JSON.stringify(run));
    const result = call('get_run_result', { run_id: run.run_id });
    assert.equal(result.turns[0].key_alias, alias);
    assert.match(result.reply, /\[redacted\]/);
    const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(run.run_id);
    assert.ok(safe(row.raw_json));
    const attempt = matchDetails(db, row).turns[0].attempts[0];
    assert.equal(attempt.key_alias, alias);
    assert.equal(attempt.cost_usd, actualCost * (alias === 'cedar' ? 2 : 1));
  }
  assert.deepEqual(charged, [cedarLedger.keyId, cedarLedger.keyId, birchLedger.keyId]);
  assert.equal(budgetState(cedarLedger).calls, 2);
  assert.equal(budgetState(birchLedger).calls, 1);
  assert.equal(budgetState(cedarLedger).spent_usd, actualCost * 2);
  assert.equal(budgetState(birchLedger).spent_usd, actualCost);
  assert.equal(fs.readFileSync(budgetFile, 'utf8'), legacyBefore);
  for (const paths of [cedarLedger, birchLedger]) assert.ok(safe(fs.readFileSync(paths.log, 'utf8')));
  assert.deepEqual(launches.filter(launch => launch.key), []);
  console.log('connector default and pinned keys pay from their own budgets, continuations stay pinned, and replies and records hide secrets');
  // Run both engines through plan and start with a non-default pin.
  global.fetch = async (_url, options) => {
    assert.equal(options.headers['x-api-key'] === birch, true);
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 10 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Pinned answer ' + birch } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  };
  for (const mode of ['fast', 'relay']) {
    keys.edit('default', provider, 'cedar');
    const pinned = fable + '@birch';
    const planned = await callAsync('plan_run', { project, task: 'Check the pinned key', mode,
      players: [pinned, 'codex'], web: true });
    assert.ok(planned.plan_id, JSON.stringify(planned));
    assert.ok(JSON.stringify(planned).includes(pinned));
    keys.edit('default', provider, 'default');
    const started = await callAsync('start_run', { plan_id: planned.plan_id, wait_seconds: 20, progress: false });
    let report = started;
    for (let tries = 0; report.status === 'running' && tries < 300; tries++) {
      await new Promise(resolve => setTimeout(resolve, 30));
      report = await callAsync('get_run', { run_id: planned.plan_id });
    }
    assert.equal(report.status, 'completed', JSON.stringify(report));
    const row = db.prepare('SELECT id, raw_json FROM matches WHERE id = ?').get(planned.plan_id);
    assert.ok(safe(row.raw_json));
    const attempts = matchDetails(db, row).turns.flatMap(turn => turn.attempts);
    const paid = attempts.filter(attempt => attempt.billing === 'api_budget');
    assert.ok(paid.length);
    assert.ok(safe(JSON.stringify(attempts)));
    assert.ok(paid.some(attempt => attempt.key_alias === 'birch' && attempt.reply?.includes('[redacted]')),
      JSON.stringify(paid));
    const { outgoing, snapshotRow } = require('../../lib/hub/sync-data');
    const messages = db.prepare(`SELECT m.id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.conversation_id = ? AND m.content LIKE ?`).all(row.id, '%[redacted]%');
    assert.ok(messages.length);
    for (const message of messages) {
      const snapshot = snapshotRow(db, { entity: 'messages', id: message.id });
      const wire = outgoing(db, snapshot, 'fixture-device');
      assert.ok(wire?.row.content.includes('[redacted]') && safe(JSON.stringify(wire)));
    }
    const audit = [];
    const log = console.log;
    try {
      console.log = line => audit.push(line);
      assert.equal(require('../../lib/hub/run-owner').runOwner(['audit', row.id]), 0);
    } finally { console.log = log; }
    assert.ok(audit.length && audit.every(safe));
  }
  db.close();
})().catch(error => { console.error(error); process.exitCode = 1; });
