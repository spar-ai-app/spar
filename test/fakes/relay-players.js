'use strict';

// Relay runs with three and four stand-in players, in their own process. The player, probe, usage,
// registry and run-players modules are replaced before lib/hub/runs.js loads them, so no CLI starts and no
// API is called. Prints one line per passed check for test/one-call.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-relay-'));
Object.assign(process.env, { HOME: root, USERPROFILE: root, FAKE_STATE: root, SPAR_HUB_DIR: path.join(root, 'hub') });
// The run start notification on macOS is recorded, not shown.
require('./connector-notification');

const state = { budget: true, refused: false, signedOut: new Set(), spendAfterBudget: false };
const { recipes } = require('../../lib/connector-recipes');
const output = id => ('1234567890😀'.repeat(1400)) + ' final character for ' + id;
let replies = 0;
const stand = id => ({
  id,
  signedIn: async (_a, _b, _c, report) => { report('subscription'); return !state.signedOut.has(id); },
  play: async ({ web, onToolError }) => {
    if (state.longReplies) {
      const provider = id === 'gemini' ? 'gemini' : id;
      const check = recipes[provider].checker(web, () => {}, onToolError);
      if (id === 'codex') {
        const failed = { type: 'item.completed', item: { id: 'oak', type: 'web_search', status: 'error' } };
        check(failed);
        check(failed);
        check({ type: 'error', message: 'Tool call failed: synthetic private text' });
        check({ type: 'item.completed', item: {
          id: 'birch', type: 'error', status: 'error', message: 'Web search failed: synthetic private text'
        } });
      }
      if (id === 'gemini') {
        const failed = { event: 'step_update', step_update: {
          step_index: 0, step_type: 'tool', tool_info: { name: 'search_web', error: { message: 'synthetic private text' } }
        } };
        check(failed);
        check(failed);
        check({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool',
          tool_name: 'view_file', error: { message: 'permission check failed for view_file' } } });
        check({ event: 'step_update', step_update: { step_index: 2, step_type: 'model', error: { message: 'model error' } } });
      }
      if (id === 'claude') {
        check({ type: 'system', subtype: 'init', tools: ['WebSearch'], mcp_servers: [] });
        check({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', id: 'oak' }] } });
        const failed = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'oak', is_error: true, content: 'synthetic private text' }] } };
        check(failed);
        check(failed);
      }
      await delay(10);
      return { text: output(id) };
    }
    if (id === fable && state.spendAfterBudget) state.budget = false;
    return { text: `Answer ${++replies} by ${id}` };
  }
});
const players = require('../../lib/players');
players.listedPlayerIds = players.playerIds = () => ['codex', 'codex@two', 'codex@three', 'codex@four', 'gemini', 'claude'];
players.validPlayer = () => true;
players.player = id => id.startsWith('openrouter:') ? require('../../lib/openrouter').makePlayer(id.slice('openrouter:'.length)) :
  { ...stand(id), bin: id === 'gemini' ? 'agy' : id === 'claude' ? 'claude' : 'codex', configDir: path.join(process.env.SPAR_HUB_DIR, id) };
require('../../lib/agents').connectorRefusal = () => null;
const run = require('../../lib/run');
run.pinCli = () => '/fake/cli';
run.cliVersion = () => 'fake 1.0';
run.managedClaudeSources = () => [];
require('../../lib/usage').createUsage = () => ({
  rank: list => (state.rankReverse ? [...list].reverse() : list).filter(id => id !== state.limited),
  refusal: () => undefined, describe: id => { state.described?.push(id); return 'unknown'; },
  overage: id => state.overage === id
});
const active = require('../../lib/active');
active.registerMatch = () => ({ release() {} });
active.activeMatches = () => [];
const runPlayers = require('../../lib/hub/run-players');
const keys = require('../../lib/api-keys');
const fixtureKey = { id: 'relay-fixture-key', alias: 'default', auto: true, defaultRevision: 0 };
keys.resolveConfigured = () => fixtureKey;
const budget = () => (state.budget ? { ok: true } : { ok: false, reason: 'The Claude API budget is spent.' });
// state.refused: the Claude API budget player is refused outright, as getPlayer does at start once the budget is spent.
runPlayers.budgetPlayer = id => state.refused ? { reason: 'The Claude API budget is spent.' }
  : { agent: { ...stand(id), api: true, billing: 'api_budget', keyBinding: runPlayers.keyBinding('anthropic', fixtureKey), precheck: budget } };

const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');
const { addRunTools, runScope } = require('../../lib/hub/runs');
const { createTools } = require('../../lib/hub/mcp-tools');
const { callTool } = require('../../lib/hub/mcp');
const { runHub } = require('../../lib/hub/cli');

const fable = 'anthropic:claude-fable-5-2';

(async () => {
  const db = openHub(process.env.SPAR_HUB_DIR);
  try {
    const account = addAccount(db, 'local', 'Relay caller');
    const project = addProject(db, 'Relay project');
    const tools = new Map();
    addRunTools(db, { id: account }, tools, { stops: new Set() });
    // This matrix repeats the same prompt across player combinations.
    require('../../lib/hub/run-guards').configure(db, ['loop', '100']);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    const call = async (name, args, list = tools) => {
      const result = await callTool(list, { name: 'spar_' + name, arguments: args }, 'masked');
      const text = result.content[0].text;
      return result.isError ? { error: text } : JSON.parse(text);
    };
    const always = id => {
      db.exec("DELETE FROM connector_run_settings WHERE key GLOB 'always-player:*'");
      db.prepare('INSERT INTO connector_run_settings VALUES (?)').run('always-player:' + id);
    };
    const plan = async (players, turns) => {
      const planned = await call('plan_run', { project, task: 'Relay task', players, ...(turns !== undefined && { turns }) });
      assert.ok(planned.plan_id, JSON.stringify(planned));
      return planned;
    };
    const finish = async (id, expected = 'completed') => {
      const started = await call('start_run', { plan_id: id, wait_seconds: 0 });
      assert.equal(started.status, 'running', JSON.stringify(started));
      let status;
      for (let tries = 0; tries < 300; tries++) {
        status = await call('get_run', { run_id: id });
        if (status.status !== 'running') break;
        assert.ok(status.poll_after_s >= 5 && status.poll_after_s <= 30);
        assert.ok(status.since);
        assert.equal(status.next, `Call spar_get_run with run_id ${id} and since ${status.since}. Leave wait_seconds unset. Do not sleep.`);
        await delay(20);
      }
      assert.equal(status.status, expected, JSON.stringify(status));
      return status;
    };
    // The JSON the owner sees from spar history match and spar history matches.
    const hub = argv => {
      const printed = [];
      assert.equal(runHub(argv, line => printed.push(line)), 0);
      return JSON.parse(printed[0]);
    };
    const shown = id => hub(['history', 'match', id]);
    const listed = id => hub(['history', 'matches']).find(match => match.id === id);
    const relayBody = turn => {
      const { prompt, web } = turn.attempts[0];
      const body = prompt.split('\n\n')[0];
      assert.equal(prompt, require('../../lib/connector-recipes').recipePrompt('codex', body, web));
      return JSON.parse(body);
    };
    const peers = turn => relayBody(turn).peer_answers;
    const reply = (record, n) => record.turns[n - 1].attempts[0].reply;

    // Three players: the opener gets the plain task, then each turn gets every other player's latest reply.
    always('off');
    const three = ['codex', 'codex@two', 'codex@three'];
    const trio = await plan(three, 4);
    assert.deepEqual(trio.turn_order, [...three, 'codex']);
    assert.match(trio.disclosures[0].first_prompt, /^You are codex\. Turn 1 of 4.*Scheduled to speak after you: Codex@two, Codex@three, Codex (?:@default )?\(you\)\./);
    const trioStatus = await finish(trio.plan_id);
    assert.deepEqual(trioStatus.turns.map(turn => turn.player), [...three, 'codex']);
    const trioRecord = shown(trio.plan_id);
    assert.equal(trioRecord.turns[0].attempts[0].prompt, trio.disclosures[0].first_prompt);
    assert.match(relayBody(trioRecord.turns[3]).relay_position,
      /^You are codex\. Turn 4 of 4.*Spoke before you: Codex \(you\), Codex@two, Codex@three\./);
    assert.deepEqual(trioRecord.turns.map(turn => turn.round), [1, 1, 1, 2]);
    assert.deepEqual(peers(trioRecord.turns[1]), [{ player: 'codex', answer: reply(trioRecord, 1) }]);
    assert.deepEqual(peers(trioRecord.turns[2]), [{ player: 'codex', answer: reply(trioRecord, 1) },
      { player: 'codex@two', answer: reply(trioRecord, 2) }]);
    assert.deepEqual(peers(trioRecord.turns[3]), [{ player: 'codex@two', answer: reply(trioRecord, 2) },
      { player: 'codex@three', answer: reply(trioRecord, 3) }]);
    assert.deepEqual(trioRecord.turns.map(turn => turn.side), ['left', 'right', 'p3', 'left']);
    assert.deepEqual(listed(trio.plan_id).players.map(({ id, side }) => [id, side]),
      [['codex', 'left'], ['codex@two', 'right'], ['codex@three', 'p3']]);
    assert.deepEqual((await call('get_run_events', { run_id: trio.plan_id })).items.map(item => item.player), [...three, 'codex']);
    assert.equal((await call('get_run_result', { run_id: trio.plan_id })).reply, reply(trioRecord, 4));
    console.log('a three-player relay of stand-in players explains the speaking order, sends each turn every other player\'s latest reply, and history lists all three');

    // Four players: no room for the always-player, and turns five and six see all three peers.
    always(fable);
    const four = [...three, 'codex@four'];
    const quartet = await plan(four, 6);
    assert.deepEqual(quartet.turn_order, [...four, 'codex', 'codex@two']);
    // Four Codex accounts: allowed (different accounts), and noted.
    assert.deepEqual(quartet.notices, ['These players use the same provider, different accounts.', 'Recall: on, with approved memory from this project and, where this connection is allowed, matching past chats from this project and approved general memory. To turn it off, ask not to use your memory. To go deeper, ask to dig into your past chats.']);
    await finish(quartet.plan_id);
    const quartetRecord = shown(quartet.plan_id);
    assert.deepEqual(quartetRecord.players.map(player => player.side), ['left', 'right', 'p3', 'p4']);
    assert.deepEqual(quartetRecord.turns.map(turn => turn.side), ['left', 'right', 'p3', 'p4', 'left', 'right']);
    assert.equal(quartetRecord.turns[0].attempts[0].prompt, quartet.disclosures[0].first_prompt);
    assert.deepEqual(peers(quartetRecord.turns[4]), [2, 3, 4].map(n => ({ player: four[n - 1], answer: reply(quartetRecord, n) })));
    assert.deepEqual(peers(quartetRecord.turns[5]), [{ player: 'codex', answer: reply(quartetRecord, 5) },
      { player: 'codex@three', answer: reply(quartetRecord, 3) }, { player: 'codex@four', answer: reply(quartetRecord, 4) }]);
    assert.deepEqual(listed(quartet.plan_id).players.map(({ id, side }) => [id, side]),
      four.map((id, index) => [id, ['left', 'right', 'p3', 'p4'][index]]));
    console.log('a four-player relay rotates through the roster, shares all three peers\' latest replies, and history lists all four');

    // A relay whose turn order never reaches the always-player does not add it.
    const pair = await plan(['codex', 'codex@two'], 2);
    assert.deepEqual(pair.turn_order, ['codex', 'codex@two']);
    assert.deepEqual(pair.disclosures.map(item => item.player), ['codex', 'codex@two']);
    assert.match(pair.notices[0], /^Always-player anthropic:claude-fable-5-2 was not added: this relay has no turn for it\.$/);
    const storedPlan = id => JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(id).plan);
    assert.equal(storedPlan(pair.plan_id).auto_player, undefined);
    db.prepare('DELETE FROM connector_runs WHERE id = ?').run(pair.plan_id);
    console.log('a relay adds the always-player only when its turn order reaches it');

    // An added always-player whose budget runs out mid-run is skipped, and the run goes on.
    const added = await plan(['codex', 'codex@two'], 4);
    assert.deepEqual(added.turn_order, ['codex', 'codex@two', fable, 'codex']);
    assert.equal(storedPlan(added.plan_id).auto_player, fable);
    state.budget = false;
    const addedStatus = await finish(added.plan_id);
    const addedRecord = shown(added.plan_id);
    assert.deepEqual(addedRecord.turns.map(turn => turn.side), ['left', 'right', 'left']);
    assert.ok(addedStatus.notices.includes(`Always-player ${fable} was skipped for the rest of this run. The Claude API budget is spent.`),
      JSON.stringify(addedStatus.notices));
    assert.deepEqual(peers(addedRecord.turns[2]), [{ player: 'codex@two', answer: reply(addedRecord, 2) }]);
    // The skipped turn leaves no gap in turn numbers, in the record, the status or the events.
    assert.deepEqual(addedRecord.turns.map(turn => [turn.turn, turn.sequence]), [[1, 1], [2, 2], [3, 3]]);
    assert.deepEqual(addedStatus.turns.map(turn => turn.n), [1, 2, 3]);
    assert.equal(addedStatus.cursor, 4);
    const repliesAfterSkip = (await call('get_run_result', { run_id: added.plan_id })).player_replies;
    assert.deepEqual(repliesAfterSkip.map(({ player, round, stale }) => [player, round, stale]), [['codex', 2, undefined], ['codex@two', 1, undefined]]);
    assert.deepEqual((await call('get_run_events', { run_id: added.plan_id })).items.map(item => [item.turn, item.player]),
      [[1, 'codex'], [2, 'codex@two'], [3, 'codex']]);
    // A Claude API budget player the caller named still stops the run when its budget runs out.
    always('off');
    state.budget = true;
    const refusal = 'Claude Fable 5.2 on the Claude API budget is unavailable: The Claude API budget is spent. Nothing else was started in its place. Ask the user what to do.';
    state.refused = true;
    const refused = await call('plan_run', { project, task: 'Relay task', players: ['codex', 'FABLE'], turns: 3 });
    assert.ok(refused.error.startsWith(refusal + ' '), refused.error);
    assert.match(refused.error, /(?:Players that work|No player works) right now/);
    state.refused = false;
    state.spendAfterBudget = true;
    for (const turns of [4, undefined]) {
      // Put Fable first so it also closes the fast run.
      const named = await plan(['FaBlE', 'codex'], turns);
      assert.deepEqual(storedPlan(named.plan_id).players, [fable, 'codex']);
      const namedStatus = await finish(named.plan_id, 'error');
      assert.equal(namedStatus.error_code, 'api_budget_unavailable');
      assert.equal(namedStatus.result.reply, null);
      assert.equal(namedStatus.next, null);
      assert.equal((await call('get_run_result', { run_id: named.plan_id })).player_replies, undefined);
      assert.ok(namedStatus.notices.some(notice => notice.startsWith(refusal + ' Players that work right now: ')), JSON.stringify(namedStatus));
      assert.equal(shown(named.plan_id).turns.filter(turn => turn.attempts.some(attempt => attempt.reply)).length, 2);
      state.budget = true;
    }
    state.spendAfterBudget = false;
    console.log('a named Fable alias refuses at plan time and stops a relay or fast run when a later budget check fails');

    const remote = new Map();
    addRunTools(db, { id: account }, remote, { remote: true });
    for (const turns of [4, undefined]) {
      always('off');
      state.rankReverse = turns === undefined;
      state.limited = 'codex@four';
      db.exec("INSERT INTO connector_run_settings VALUES ('approval')");
      const args = { project, task: 'Review this patch', ...(turns !== undefined && { turns }) };
      const preview = await call('plan_run', args, remote);
      const skip = state.rankReverse ? 'skipped: ChatGPT, roster limit 2' : 'skipped: Claude, roster limit 2';
      assert.ok(preview.notices?.includes(skip), JSON.stringify(preview));
      db.prepare('DELETE FROM connector_runs WHERE id = ?').run(preview.plan_id);
      const picked = await call('run', { ...args, wait_seconds: 0 });
      assert.equal(picked.status, 'approval_required', JSON.stringify(picked));
      const partner = state.rankReverse ? 'gemini' : 'codex';
      assert.deepEqual(storedPlan(picked.plan_id).players, state.rankReverse ? ['claude', 'gemini'] : ['codex', 'gemini']);
      assert.ok(picked.notices.includes(skip));
      assert.ok(picked.notices.includes('skipped: ChatGPT@two, ' + (state.rankReverse ? 'roster limit 2' : 'provider already represented')));
      assert.ok(picked.notices.includes('skipped: ChatGPT@four, usage limit reached'));
      state.rankReverse = false;
      state.limited = undefined;
      db.exec("DELETE FROM connector_run_settings WHERE key = 'approval'");
      const started = await call('start_run', { plan_id: picked.plan_id, wait_seconds: 0 }, remote);
      assert.ok(started.show_now.split('\n').includes(skip));
      assert.ok(started.show_now.includes('Gemini may still search the web even when web is off.'));
      const finished = await call('get_run', { run_id: started.run_id, wait_seconds: 10, progress: false });
      assert.equal(finished.status, 'completed');
      const result = await call('get_run_result', { run_id: picked.plan_id }, remote);
      assert.deepEqual(result.notices.filter(line => line.startsWith('skipped:')), preview.notices.filter(line => line.startsWith('skipped:')));
      // Plans saved before automatic paid picks were removed keep their original skip label.
      const legacy = await plan([fable, partner], turns);
      const saved = { ...storedPlan(legacy.plan_id), auto_player: fable, auto_player_fit: true };
      db.prepare('UPDATE connector_runs SET plan = ? WHERE id = ?').run(JSON.stringify(saved), legacy.plan_id);
      always(fable);
      state.spendAfterBudget = true;
      const pickedStatus = await finish(legacy.plan_id);
      assert.ok(pickedStatus.notices.includes(`Picked player ${fable} was skipped for the rest of this run. The Claude API budget is spent.`),
        JSON.stringify(pickedStatus.notices));
      assert.equal(pickedStatus.result.player, partner);
      state.spendAfterBudget = false;
      state.budget = true;
    }
    console.log('a task-fit Fable pick skips a later turn in relay and fast runs and keeps its original skip label');

    // A CLI always-player that fails its sign-in check at start is skipped before any turn.
    always('codex@three');
    const cli = await plan(['codex', 'codex@two'], 4);
    assert.deepEqual(cli.turn_order, ['codex', 'codex@two', 'codex@three', 'codex']);
    assert.match(cli.disclosures[0].roster, /roster is in every prompt.*automatic player.*skipped/);
    state.signedOut.add('codex@three');
    const cliStatus = await finish(cli.plan_id);
    state.signedOut.clear();
    assert.ok(cliStatus.notices.includes('Always-player codex@three was skipped for the rest of this run. Its subscription sign-in could not be verified.'),
      JSON.stringify(cliStatus.notices));
    const cliRecord = shown(cli.plan_id);
    assert.deepEqual(cliRecord.turns.map(turn => [turn.turn, turn.side]), [[1, 'left'], [2, 'right'], [3, 'left']]);
    assert.doesNotMatch(cliRecord.turns[0].attempts[0].prompt, /Codex@three/);
    console.log('an added CLI always-player that fails its sign-in check at start is skipped with a notice, and the relay goes on');

    // An added always-player refused at start (its budget ran out after an approved plan) is skipped
    // with a notice in a relay and in a fast run, and neither run fails.
    always(fable);
    const lateRelay = await plan(['codex', 'codex@two'], 4);
    state.refused = true;
    const lateRelayStatus = await finish(lateRelay.plan_id);
    state.refused = false;
    const refusedNotice = `Always-player ${fable} was skipped for the rest of this run. The Claude API budget is spent.`;
    assert.ok(lateRelayStatus.notices.includes(refusedNotice), JSON.stringify(lateRelayStatus.notices));
    assert.deepEqual(shown(lateRelay.plan_id).turns.map(turn => turn.side), ['left', 'right', 'left']);
    const fast = await call('plan_run', { project, task: 'Fast task', players: ['codex', 'codex@two'] });
    assert.equal(fast.mode, 'fast', JSON.stringify(fast));
    assert.deepEqual(fast.disclosures.map(item => item.player), ['codex', 'codex@two', fable]);
    state.refused = true;
    const fastStatus = await finish(fast.plan_id);
    state.refused = false;
    assert.ok(fastStatus.notices.includes(refusedNotice), JSON.stringify(fastStatus.notices));
    const fastRecord = shown(fast.plan_id);
    const fableTurn = fastRecord.turns.find(turn => turn.side === 'p3');
    assert.equal(fableTurn.attempts[0].launched, false);
    assert.equal(fableTurn.attempts.some(attempt => attempt.reply !== undefined), false);
    assert.ok(fastStatus.result.reply, JSON.stringify(fastStatus));
    always('off');
    console.log('an added always-player refused at the start of a relay or a fast run is skipped with a notice, and the run completes');

    // Starting a plan with existing plan notices and recall across a brief SQLITE_BUSY lock does not
    // duplicate runtime notices or write them back into the stored plan.
    always(fable);
    const busyPlan = await call('plan_run', { project, task: 'Use my memory: Busy start check', players: ['codex', 'codex@two'], turns: 3, recall: 'deep' });
    const beforePlan = storedPlan(busyPlan.plan_id);
    const blocker = openHub(process.env.SPAR_HUB_DIR, { recover: false });
    try {
      blocker.exec('BEGIN IMMEDIATE');
      setTimeout(() => { try { blocker.exec('COMMIT'); } catch {} }, 350);
      const started = await call('start_run', { plan_id: busyPlan.plan_id, wait_seconds: 0 });
      assert.equal(started.status, 'running', JSON.stringify(started));
      assert.equal(started.notices.filter(line => line === 'No relevant memory found.').length, 1, JSON.stringify(started.notices));
      assert.deepEqual(storedPlan(busyPlan.plan_id), beforePlan);
      for (let tries = 0; tries < 300; tries++) {
        if ((await call('get_run', { run_id: busyPlan.plan_id })).status !== 'running') break;
        await delay(20);
      }
      assert.equal((await call('get_run', { run_id: busyPlan.plan_id })).status, 'completed');
    } finally {
      try { blocker.exec('ROLLBACK'); } catch {}
      blocker.close();
      always('off');
    }

    const api = 'openrouter:fixture/spruce';
    db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run(api, 'fixture-provider', 2);
    grant(db, account, project);
    const { addFolder, scanFiles } = require('../../lib/hub/files');
    const shared = path.join(root, 'shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'spruce.txt'), '梟'.repeat(200_000));
    addFolder(db, project, shared);
    scanFiles(db, project);
    const outside = addProject(db, 'Other project');
    grant(db, account, outside);
    grant(db, account, null);
    const stamp = new Date().toISOString();
    for (const [where, title, content] of [[project, 'Run project chat', 'Invoice ledger shared note'],
      [outside, 'Other project chat', 'Invoice ledger outside note']]) {
      const cid = randomUUID(), sid = randomUUID();
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(cid, where, title, stamp, stamp);
      db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL)').run(sid, cid, account, sid, stamp);
      db.prepare('INSERT INTO messages (id, segment_id, position, role, content, created_at) VALUES (?, ?, 0, ?, ?, ?)')
        .run(randomUUID(), sid, 'assistant', content, stamp);
    }
    db.prepare(`INSERT INTO memory_entries (id, scope, kind, status, content, created_at, updated_at)
      VALUES (?, 'global', 'fact', 'pending', 'Invoice ledger pending memory', ?, ?)`).run(randomUUID(), stamp, stamp);
    const runsOnly = createTools(db, { id: account }, { local: true, runsOnly: true, connector: { stops: new Set() } });
    const recallPlan = await call('plan_run', { project, players: ['codex'], task: 'Use my memory: Invoice ledger', recall: 'deep' }, runsOnly);
    assert.equal(recallPlan.disclosures[0].history_scope, 'no history, approved memory only');
    const recallStart = await call('start_run', { plan_id: recallPlan.plan_id, wait_seconds: 0 }, runsOnly);
    const deepNotice = 'Recall: deep, with memory and past chats across your projects. To turn it off, ask not to use your memory.';
    assert.deepEqual(recallStart.notices, [deepNotice, 'No relevant memory found.']);
    const settledRecall = await call('get_run', { run_id: recallPlan.plan_id, wait_seconds: 1, progress: false }, runsOnly);
    assert.equal(settledRecall.status, 'completed');
    const recallResult = await call('get_run_result', { run_id: recallPlan.plan_id }, runsOnly);
    assert.deepEqual(recallResult.notices, [deepNotice, 'No relevant memory found.']);
    const recallPrompt = shown(recallPlan.plan_id).turns[0].attempts[0].prompt;
    assert.doesNotMatch(recallPrompt, /shared note|outside note|pending memory|Run project chat/);
    db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id IS NULL').run(account);
    console.log('runs-only deep recall quotes no history, even from the run project');

    const routerTools = createTools(db, { id: account }, { connector: { stops: new Set() } });
    process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY = 'fake-connector-key';
    const routerRequests = [];
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      routerRequests.push([new URL(url).pathname, options.method ?? 'GET']);
      return Response.json({ data: { is_management_key: false, include_byok_in_limit: true,
        limit_reset: null, limit: 2, limit_remaining: 0 } });
    };
    try {
      const capped = await call('run', { project, task: 'Review Spruce', players: [api], files: ['spruce.txt'], wait_seconds: 20, progress: false }, routerTools);
      assert.equal(capped.error_code, 'api_cap_unverified', JSON.stringify(capped));
      assert.deepEqual(routerRequests, [['/api/v1/key', 'GET']]);
      console.log('OpenRouter checks the key cap before sending a large evidence prompt');

      state.longReplies = true;
      let fast = false, credit = 1, completions = 0;
      globalThis.fetch = async (url, options) => {
        if (url.endsWith('/key')) {
          return Response.json({ data: { is_management_key: false, include_byok_in_limit: true,
            limit_reset: null, limit: 2, limit_remaining: credit } });
        }
        if (url.endsWith('/models')) return Response.json({ data: [{ id: 'fixture/spruce',
          context_length: 64000, top_provider: { max_completion_tokens: 12000 },
          pricing: { prompt: '0.000001', completion: '0.000002' } }] });
        const body = JSON.parse(options.body);
        completions++;
        assert.equal(body.max_tokens, 12000);
        assert.equal(body.plugins, undefined);
        const prompt = body.messages.at(-1).content;
        if (!fast) assert.match(JSON.parse(prompt).relay_position, /^You are openrouter:fixture\/spruce\. Turn 3 of 4.*Codex, Gemini.*after you: Claude.*unavailable/);
        return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: output(api) } }] }) + '\n');
      };
      const roster = ['codex', 'gemini', 'claude', api];
      const args = { project, task: 'Compare options', players: roster, mode: 'relay', closer: 'claude', web: true };
      const mixed = await call('plan_run', args);
      assert.deepEqual(mixed.turn_order, ['codex', 'gemini', api, 'claude']);
      assert.match(mixed.disclosures[0].first_prompt, /^You are codex\. Turn 1 of 4.*Spoke before you: no one.*after you: Gemini, OpenRouter, Claude/);
      const finished = await finish(mixed.plan_id);
      assert.deepEqual(finished.turns.map(turn => turn.tool_errors),
        [{ web_search: 1 }, { web_search: 1 }, undefined, { web_search: 1 }]);
      assert.doesNotMatch(JSON.stringify(finished), /synthetic private text/);
      for (const transport of [tools, remote]) {
        const run_id = mixed.plan_id;
        const first = await call('get_run_events', { run_id }, transport);
        assert.equal(first.items.length, 4);
        assert.match(first.next, /text_offset.*next_offset/);
        if (transport === remote) {
          const bytes = Buffer.byteLength(JSON.stringify(JSON.stringify(first)));
          assert.ok(bytes <= 38_000 && bytes > 37_980);
        } else assert.equal(Array.from(first.items[0].reply).length, 12_000);
        for (const item of first.items) {
          let { sequence, reply, next_offset } = item;
          assert.equal(item.reply_chars, Array.from(output(item.player)).length);
          while (next_offset !== null) {
            const page = await call('get_run_events', { run_id, sequence, text_offset: next_offset }, transport);
            assert.equal(page.items.length, 1);
            assert.equal(page.items[0].sequence, sequence);
            reply += page.items[0].reply;
            next_offset = page.items[0].next_offset;
          }
          assert.equal(reply, output(item.player));
        }
      }
      const direct = await call('run', { ...args, wait_seconds: 10, progress: false });
      assert.equal(direct.status, 'completed', JSON.stringify(direct));
      assert.deepEqual(direct.turns.map(turn => turn.player), mixed.turn_order);
      assert.equal(direct.poll_after_s, undefined);
      fast = true;
      const fastArgs = { project, task: 'Compare spruce and alder', players: [api, 'codex'],
        mode: 'fast', rounds: 1, wait_seconds: 10, progress: false };
      const before = completions;
      credit = 0.001;
      await call('run', fastArgs);
      assert.equal(completions, before, 'fast mode must refuse a key with insufficient remaining credit');
      credit = 1;
      await call('run', fastArgs);
      assert.equal(completions, before + 1, 'fast mode must launch an affordable turn');
      const listing = await call('list_players', { project });
      assert.equal(listing.max_players, 4);
      const suggested = listing.suggested_players.map(id => listing.items.find(item => item.id === id));
      assert.ok(suggested.every(item => item.available && item.signed_in === true));
      assert.equal(new Set(suggested.map(item => item.provider)).size, suggested.length);
      console.log('four mixed players finish in relay order with tool error counts and lossless local and remote reply pages');
    } finally {
      state.longReplies = false;
      globalThis.fetch = fetch;
      delete process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY;
    }

    const fourPlayers = ['codex', 'codex@two', 'codex@three', 'codex@four'];
    const rotated = await call('plan_run', { project, task: 'Review Alder', players: fourPlayers, turns: 6, closer: fourPlayers[3] });
    assert.deepEqual(rotated.turn_order, [...fourPlayers.slice(2), ...fourPlayers]);
    assert.match(rotated.notices.join(' '), /changes the opener.*codex@three/);
    await finish(rotated.plan_id);
    const latest = (await call('get_run_result', { run_id: rotated.plan_id })).player_replies;
    assert.deepEqual(latest.map(({ player, turn, stale }) => [player, turn, stale]),
      fourPlayers.map((player, index) => [player, index + 3, undefined]));
    assert.deepEqual(shown(rotated.plan_id).turns.map(turn => turn.round), [1, 1, 1, 1, 2, 2]);
    assert.equal((await call('run', { project, task: 'Review Alder', closer: 'codex' })).error, 'A closer needs named players.');
    console.log('a rotated six-turn relay names its new opener and reports the latest roster of replies as fresh');

    state.rankReverse = true;
    state.described = [];
    state.overage = 'codex@three';
    const ranked = await call('list_players', { project, limit: 3 });
    assert.deepEqual(state.described, ['codex', 'codex@two', 'codex@three']);
    assert.deepEqual(ranked.suggested_players, ['codex@two']);
    state.rankReverse = false;
    state.described = null;
    state.overage = undefined;
    console.log('player suggestions rank signed-in profiles from the requested page and skip paid overage');

    // A caller who has left starts nothing, also with named players and no picking.
    const gone = new AbortController();
    gone.abort();
    const leftTools = new Map();
    addRunTools(db, { id: account }, leftTools, { stops: new Set(), hangup: gone.signal });
    const plans = () => db.prepare('SELECT count(*) AS count FROM connector_runs').get().count;
    const before = plans();
    const ended = 'The request ended before the run started. Nothing was started.';
    assert.equal((await call('consult', { project, player: 'codex', question: 'Anyone there?' }, leftTools)).error, ended);
    assert.equal((await call('run', { project, task: 'Anyone there?', players: ['codex', 'codex@two'], turns: 2 }, leftTools)).error, ended);
    assert.equal(plans(), before);
    console.log('spar_run and spar_consult with named players start nothing once the caller has left');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
