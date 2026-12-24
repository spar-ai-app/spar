'use strict';

// Checks for the one-call spar_run review fixes: run status and waits, the default run project,
// instructions, stdio backgrounding and paid overage. Player picks and the remote bridge run in their
// own processes (test/fakes/pick-players.js, test/fakes/bridge-wait.js and test/fakes/names-and-turns.js).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

module.exports = async function testOneCall(ok) {
  const { summarize, waitForRun, resultReply, readSince, explicitRunWait } = require('../lib/hub/run-status');
  const time = offset => new Date(Date.now() + offset).toISOString();
  const runningRecord = () => ({ started_at: time(-1000), players: [{ side: 'left', id: 'claude' }], turns: [] });

  {
    const status = summarize({ run_id: 'r', status: 'running', record: runningRecord() });
    assert.match(status.next, /Call spar_get_run with run_id.*since.*Leave wait_seconds unset/);
    assert.deepEqual(readSince(status.since, status.run_id).seen, []);
    for (const tool of ['spar_run', 'spar_consult']) {
      assert.equal(explicitRunWait({ progress: false }, tool), true);
      assert.equal(explicitRunWait({ progress: false, wait_seconds: 0 }, tool), false);
    }
    assert.equal(explicitRunWait({ progress: false }, 'spar_get_run'), false);
    ok('active status supplies a follow marker and only run and consult default to a timed wait with progress false');
  }
  {
    // A planned run is not waited on, has no result block and says how to start it.
    const planned = { run_id: 'plan', status: 'planned' };
    const summary = summarize(planned);
    assert.equal(summary.cursor, 0);
    assert.match(summary.next, /has not started.*spar_start_run/);
    assert.equal('result' in summary, false);
    const waited = await waitForRun(() => planned, { wait_seconds: 50 }, new Set(), () => true, undefined, {
      reserve: () => assert.fail('A planned run must not reserve a wait slot.')
    });
    assert.equal(waited.status, 'planned');
    ok('a wait on a planned run returns at once and tells the caller to start it after approval');
  }
  {
    // Access revoked during a wait gives a refusal, not the last status.
    let calls = 0;
    await assert.rejects(waitForRun(() => ({ run_id: 'r', status: 'running', record: runningRecord() }),
      { wait_seconds: 5 }, new Set(), () => ++calls < 2), error => error.expose === true && error.message === 'Run access denied.');
    ok('a run wait whose access is revoked ends with a refusal');
  }
  {
    // The wait ends 50 seconds after the request arrived, so time spent before it counts.
    const details = () => ({ run_id: 'r', status: 'running', record: runningRecord() });
    const begun = performance.now();
    const late = await waitForRun(details, { wait_seconds: 50 }, new Set(), () => true, undefined, { started: performance.now() - 49_700 });
    assert.equal(late.status, 'running');
    // Distinguish the remaining wait from a fresh 50-second wait even under host load.
    assert.ok(performance.now() - begun < 20_000, 'The wait is cut to what is left of the 50 seconds.');
    // With no wait slot free the call answers at once. A slot taken is given back once.
    const slotsBusy = await waitForRun(details, { wait_seconds: 50 }, new Set(), () => true, undefined, { reserve: () => null });
    assert.match(slotsBusy.next, /Wait slots are busy/);
    const crowded = await waitForRun(() => ({ ...details(), record: { ...runningRecord(), warnings: ['界'.repeat(15_000)] } }),
      { wait_seconds: 50 }, new Set(), () => true, undefined, { remote: true, reserve: () => null });
    assert.ok(Buffer.byteLength(JSON.stringify(crowded)) < 40_000);
    assert.match(crowded.next, /Wait slots are busy.*since/);
    const inventory = { key_inventory: { openai: Array.from({ length: 50 }, (_, i) => ({ alias: 'sample-' + i })) } };
    const done = { ...runningRecord(), turns: [{ side: 'left', turn: 1, attempts: [
      { reply: '界'.repeat(20_000), started_at: time(-500), ended_at: time(0) }
    ] }] };
    const response = await waitForRun(() => ({ status: 'completed', record: done }), {}, new Set(), () => true,
      undefined, { remote: true, inventory });
    assert.deepEqual(response.key_inventory, inventory.key_inventory);
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(response))) <= 36_500);
    assert.equal(response.result.next_offset, response.result.reply.length);
    let released = 0;
    await waitForRun(details, { wait_seconds: 0.2 }, new Set(), () => true, undefined, { reserve: () => () => released++ });
    assert.equal(released, 1);
    ok('a run wait counts from request arrival and answers at once when no wait slot is free');
  }
  {
    // A fast run with no result named has no reply, even when its turns have no sequence.
    const record = { run_mode: 'fast', players: [{ side: 'left', id: 'claude' }],
      turns: [{ side: 'left', attempts: [{ reply: 'Early opening', started_at: time(-500) }] }] };
    assert.equal(resultReply(record, 'running').reply, undefined);
    // An interrupted run with no end time stops its clock at the last thing it did.
    const interrupted = { started_at: time(-10_000), players: [{ side: 'left', id: 'claude' }],
      turns: [{ side: 'left', turn: 1, attempts: [{ started_at: time(-9000), ended_at: time(-5000), reply: 'x' }] }] };
    const elapsed = summarize({ run_id: 'r', status: 'interrupted', record: interrupted }).elapsed_s;
    assert.ok(elapsed > 4 && elapsed < 6, String(elapsed));
    ok('a fast run with no result has no reply, and an interrupted run stops its clock');
  }

  {
    const record = runningRecord();
    record.players[0].id = 42;
    record.turns.push({ turn: 1, side: 'left', attempts: [{ started_at: time(-500) }] });
    const status = await waitForRun(() => ({ status: 'running', record }), { wait_seconds: 0.05 },
      new Set(), () => true, undefined, { onProgress: () => assert.fail('Malformed progress label') });
    assert.equal(status.status, 'running');
    ok('a progress formatting failure leaves the run status available');
  }
  {
    const record = runningRecord();
    record.turn_limit = 2;
    record.players.push({ side: 'right', id: 'codex' });
    const first = { started_at: time(-900) };
    const retry = { started_at: time(-500) };
    const turn = { turn: 1, side: 'left', attempts: [first] };
    const second = { started_at: time(-250) };
    record.turns.push(turn);
    let poll = 0;
    const messages = [];
    const status = await waitForRun(() => {
      if (++poll === 2) Object.assign(first, { ended_at: time(-600), error_code: 'unverified' });
      if (poll === 3) turn.attempts.push(retry);
      if (poll === 4) Object.assign(retry, { ended_at: time(0), reply: 'answer' });
      if (poll === 5) record.turns.push({ turn: 2, side: 'right', attempts: [second] });
      if (poll === 6) Object.assign(second, { ended_at: time(0), reply: 'done' });
      return { status: poll === 6 ? 'completed' : 'running', record };
    }, { wait_seconds: 5 }, new Set(), () => true, undefined, {
      onProgress: (...args) => messages.push(args)
    });
    assert.equal(status.status, 'completed');
    assert.equal(status.cursor, 4);
    assert.ok(messages.every(args => args.length === 1));
    const [opening, firstDone, closing, secondDone] = messages.map(([message]) => message);
    assert.equal(messages.length, 4);
    assert.match(opening, /^Claude is thinking, turn 1 of 2, /);
    assert.equal(firstDone, 'Claude finished turn 1 (6 characters). ChatGPT is next.');
    assert.match(closing, /^ChatGPT is thinking, turn 2 of 2, /);
    assert.equal(secondDone, 'ChatGPT finished turn 2 (4 characters).');
    ok('relay progress keeps a retry in the same turn and names the next player after success');
  }

  {
    const record = runningRecord();
    const run_id = 'maple-moth';
    let status = 'running';
    const details = () => ({ run_id, status, record });
    const wait = (since, options = {}) => waitForRun(details,
      { wait_seconds: 50 }, new Set(), () => true, undefined,
      { follow: readSince(since, run_id), ...options });
    const first = await wait(undefined, { started: performance.now() - 8000 });
    assert.equal(first.status, 'running');
    assert.equal(first.show_now, 'Asking Claude. The run is in progress.');
    assert.match(first.next, /Show show_now.*maple-moth and since.*Do not ask the user/);
    assert.deepEqual(first.turns, []);
    assert.throws(() => readSince(first.since, 'cedar-wren'), /since marker/);
    const short = await waitForRun(details, { wait_seconds: 1 }, new Set(), () => true, undefined, {
      started: performance.now() - 1000, follow: readSince(undefined, run_id),
      reserve: () => assert.fail('an expired maximum must not use a wait slot')
    });
    assert.equal(short.show_now, first.show_now);
    const opening = { started_at: time(0) };
    const followStart = performance.now();
    const started = wait(first.since);
    record.turns.push({ turn: 1, side: 'left', attempts: [opening] });
    const active = await started;
    assert.ok(performance.now() - followStart < 25_000);
    assert.equal(active.show_now, 'Claude is thinking.');
    const initialWait = wait(undefined);
    const following = wait(active.since);
    Object.assign(opening, { ended_at: time(0), reply: 'Maple Moth found the first answer.' });
    const answered = await following;
    assert.deepEqual(answered.turns, [{ player: 'claude', turn: 1, reply: opening.reply, next_offset: null }]);
    assert.equal(answered.show_now, undefined);
    const firstWithReply = await initialWait;
    assert.deepEqual(firstWithReply.turns, answered.turns);
    assert.match(firstWithReply.show_now, /^Asking Claude/);
    assert.match(firstWithReply.next, /Show show_now.*maple-moth and since/);
    assert.deepEqual((await wait(firstWithReply.since, { started: performance.now() - 50_000 })).turns, []);
    const unchanged = await wait(answered.since, { started: performance.now() - 50_000 });
    assert.deepEqual(unchanged.turns, []);
    assert.equal(unchanged.show_now, undefined);
    let current = answered;
    for (let poll = 3; poll <= 8; poll++) {
      current = await wait(current.since, { reserve: () => null });
      assert.equal(current.show_now, poll === 8 ? 'Still running. Say check to continue.' : undefined);
      assert.deepEqual(current.turns, []);
    }
    assert.match(current.next, /Stop calling tools.*When the user says check.*maple-moth/);
    const resumed = wait(current.since);
    const closing = { started_at: time(0), ended_at: time(0), reply: 'Maple Moth found the final answer.' };
    record.turns.push({ turn: 2, side: 'left', attempts: [closing] });
    record.ended_at = time(0);
    status = 'completed';
    const completed = await resumed;
    assert.equal(completed.status, 'completed');
    assert.deepEqual(completed.turns.map(turn => turn.reply), [closing.reply]);
    assert.equal(completed.result.reply, closing.reply);
    assert.deepEqual((await wait(completed.since)).turns, []);
    record.notices = ['skipped: ChatGPT, roster limit 2'];
    const quick = await wait(undefined);
    assert.equal(quick.show_now, record.notices[0]);
    assert.match(quick.next, /Show show_now/);
    assert.equal((await wait(quick.since)).show_now, undefined);
    record.notices = Array.from({ length: 1000 }, (_, n) => `skipped: ChatGPT@team${n}, usage limit reached`);
    const warning = 'Gemini may still search the web even when web is off.';
    record.notices.push(warning);
    const bounded = await wait(undefined, { remote: true });
    assert.ok(bounded.show_now.includes(warning));
    assert.ok(require('../lib/hub/run-status').fitsRemote(bounded));
    assert.equal(bounded.message_details_omitted, true);
    record.notices = record.notices.slice(0, 500);
    record.notices.push(warning);
    const compact = await wait(undefined, { remote: true });
    assert.equal(compact.notices.length, record.notices.length);
    assert.ok(compact.show_now.includes(warning));
    assert.match(compact.next, /skipped: lines/);
    assert.ok(require('../lib/hub/run-status').fitsRemote(compact));
    delete record.notices;
    ok('visible run waits report changes promptly, cap eight polls, and resume without repeating finished turns');

    status = 'running';
    const clock = Date.now;
    try {
      Date.now = () => clock() + 241_000;
      const timedCap = await wait(first.since);
      assert.equal(timedCap.show_now, 'Still running. Say check to continue.');
    } finally { Date.now = clock; }
    ok('visible run waits cap the chain at four minutes');
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-one-call-'));
  const { openHub, addAccount, addProject } = require('../lib/hub/store');
  const { selectProject, runScope, instructions, initialize, chatsProject } = require('../lib/hub/runs');
  const db = openHub(path.join(root, 'hub'));
  try {
    initialize(db);
    const phone = addAccount(db, 'remote', 'Phone');
    const stranger = addAccount(db, 'remote', 'Stranger');
    const allow = (account, project) => db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    const pick = options => selectProject(db, phone, undefined, runScope, options);
    const alpha = addProject(db, 'Alpha');
    allow(phone, alpha);
    allow(stranger, addProject(db, 'Hidden stranger project'));
    assert.equal(pick(), alpha, 'The only run grant is the default.');
    const beta = addProject(db, 'Beta');
    allow(phone, beta);
    assert.throws(() => pick(), { message: 'Name a project for runs. Projects it can run in: "Alpha", "Beta".\nConnection: Phone.' });
    for (const name of ['Gamma', 'Delta', 'Epsilon', 'Zeta']) allow(phone, addProject(db, name));
    assert.throws(() => pick(), error => error.expose === true && /: "Alpha", "Beta", "Delta", "Epsilon", "Gamma" and more\.\nConnection: /.test(error.message) &&
      !/Zeta|Hidden stranger/.test(error.message));
    // The bound project comes before Chats, and Chats before the single-grant default.
    assert.equal(pick({ boundProject: beta }), beta);
    allow(phone, chatsProject(db));
    assert.equal(pick(), chatsProject(db));
    assert.equal(selectProject(db, phone, 'Alpha', runScope, { boundProject: beta }), alpha, 'A named project comes first.');
    ok('the default run project is the named one, then the bound one, then Chats, then the only run grant, else a refusal naming up to five');

    // Only a connection with spar_run is told to call it.
    assert.match(instructions(db, phone, true, true), /call spar_run/);
    assert.doesNotMatch(instructions(db, phone, true, false), /spar_run/);
    assert.doesNotMatch(instructions(db, phone), /spar_run/);
    const { backgrounded } = require('../lib/hub/mcp');
    const pending = Promise.resolve({});
    for (const name of ['spar_get_run', 'spar_run', 'spar_start_run', 'spar_consult']) {
      assert.equal(backgrounded(name, pending), true);
    }
    // spar_plan_run can wait on a sign-in check, so it is answered in the background like the other run tools.
    assert.equal(backgrounded('spar_plan_run', pending), true);
    assert.equal(backgrounded('generate_image', pending), false);
    assert.equal(backgrounded('spar_search_history', pending), false);
    assert.equal(backgrounded('spar_get_run', {}), false);
    ok('instructions mention spar_run only with run tools, and stdio answers only run tool promises in the background');

    // Paid overage counts even when the owner allowed it.
    const { createUsage } = require('../lib/usage');
    const usage = createUsage({ memoryOnly: true, home: root });
    const event = structuredClone(require('./fixtures/player-usage.json').claude);
    const reset = Math.floor(Date.now() / 1000) + 3600;
    event.rate_limit_info.resetsAt = event.rate_limit_info.unifiedWindows.seven_day.resetsAt = reset;
    require('../lib/usage').claudeAccount('claude', require('./fixtures/player-usage.json').signIn);
    usage.observe('claude', event);
    assert.equal(usage.overage('claude'), true);
    assert.equal(usage.overage('codex'), false);
    ok('usage reports a player on paid overage');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }

  const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
  for (const script of ['pick-players.js', 'bridge-wait.js', 'relay-players.js', 'names-and-turns.js', 'unused-connector.js', 'solo-connector.js']) {
    const result = spawnSync(process.execPath, [...flags, path.join(__dirname, 'fakes', script)], { encoding: 'utf8', timeout: 180_000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    for (const line of result.stdout.trim().split('\n')) ok(line);
  }
};
