'use strict';

// Checks for the one-call spar_run review fixes: run status and waits, the default run project,
// instructions, stdio backgrounding and paid overage. Player picks and the remote bridge run in their
// own processes (test/fakes/pick-players.js and test/fakes/bridge-wait.js).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

module.exports = async function testOneCall(ok) {
  const { summarize, waitForRun, resultReply } = require('../lib/hub/run-status');
  const time = offset => new Date(Date.now() + offset).toISOString();
  const runningRecord = () => ({ started_at: time(-1000), players: [{ side: 'left', id: 'claude' }], turns: [] });

  {
    // A planned run is not waited on, has no result block and says how to start it.
    const planned = { run_id: 'plan', status: 'planned' };
    const summary = summarize(planned);
    assert.equal(summary.cursor, 0);
    assert.match(summary.next, /has not started.*spar_start_run/);
    assert.equal('result' in summary, false);
    const begun = performance.now();
    const waited = await waitForRun(() => planned, { wait_seconds: 50 }, new Set(), () => true);
    assert.ok(performance.now() - begun < 500);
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
    let begun = performance.now();
    const late = await waitForRun(details, { wait_seconds: 50 }, new Set(), () => true, undefined, { started: performance.now() - 49_700 });
    assert.equal(late.status, 'running');
    assert.ok(performance.now() - begun < 1500, 'The wait is cut to what is left of the 50 seconds.');
    // With no wait slot free the call answers at once. A slot taken is given back once.
    begun = performance.now();
    await waitForRun(details, { wait_seconds: 50 }, new Set(), () => true, undefined, { reserve: () => null });
    assert.ok(performance.now() - begun < 500);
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
    assert.throws(() => pick(), { message: 'Name a project for runs on this connection (Phone). Projects it can run in: "Alpha", "Beta".' });
    for (const name of ['Gamma', 'Delta', 'Epsilon', 'Zeta']) allow(phone, addProject(db, name));
    assert.throws(() => pick(), error => error.expose === true && /: "Alpha", "Beta", "Delta", "Epsilon", "Gamma" and more\.$/.test(error.message) &&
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
    assert.equal(backgrounded('spar_get_run', pending), true);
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
    usage.observe('claude', event);
    assert.equal(usage.overage('claude'), true);
    assert.equal(usage.overage('codex'), false);
    ok('usage reports a player on paid overage');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }

  const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
  for (const script of ['pick-players.js', 'bridge-wait.js', 'relay-players.js']) {
    const result = spawnSync(process.execPath, [...flags, path.join(__dirname, 'fakes', script)], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    for (const line of result.stdout.trim().split('\n')) ok(line);
  }
};
