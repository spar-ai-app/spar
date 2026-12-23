'use strict';

// Hub database errors in spar mcp: a busy hub is waited out, some errors get a fresh connection,
// a run call that already returned is never retried, and each failure leaves one line in
// ~/.spar/logs/mcp-errors.log that spar doctor shows. The tools come from test/fakes/mcp-errors.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, openHubReadOnly, addAccount } = require('../lib/hub/store');
const { logDatabaseError, maxLogBytes } = require('../lib/hub/mcp-errors');

const BIN = path.join(__dirname, '..', 'bin', 'spar.js');
const label = 'Juniper Desk';

module.exports = async function testMcpErrors(ok, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-mcp-errors-'));
  const hub = path.join(root, 'hub');
  const db = openHub(hub);
  addAccount(db, 'local', label);
  db.close();
  const logFile = path.join(root, 'logs', 'mcp-errors.log');
  const entries = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const sqliteArgs = process.execArgv.filter(arg => arg === '--experimental-sqlite');
  const children = [];

  const client = (extraEnv = {}) => {
    // SPAR_MCP_NO_RELOAD: '' runs the front and a worker, as a chat app does.
    const env = { ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: hub, SPAR_MCP_NO_RELOAD: '1', SPAR_ERROR_LOG: logFile, ...extraEnv };
    delete env.SPAR_MCP_WORKER;
    if (env.SPAR_MCP_NO_RELOAD === '') delete env.SPAR_MCP_NO_RELOAD;
    const child = spawn(process.execPath, [...sqliteArgs, '--require', require.resolve('./fakes/mcp-errors'), BIN, 'mcp', '--as', label], { env });
    const exited = new Promise(resolve => child.once('close', resolve));
    children.push({ child, exited });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    const order = [];
    const pending = new Map();
    let partial = '';
    child.stdout.setEncoding('utf8').on('data', text => {
      const lines = (partial + text).split('\n');
      partial = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        order.push(message.id);
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      }
    });
    let id = 0;
    const request = (method, params) => {
      const mine = ++id;
      const answer = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No answer to ${method}. stderr: ${stderr}`)), 30_000);
        pending.set(mine, message => { clearTimeout(timer); resolve(message); });
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) + '\n');
      return { id: mine, answer };
    };
    const call = async (name, args = {}) => {
      const { result, error } = await request('tools/call', { name, arguments: args }).answer;
      assert.equal(error, undefined, JSON.stringify(error));
      return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
    };
    const start = () => request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'errors-test', version: '1' } }).answer;
    return { child, exited, request, call, start, order, stderr: () => stderr };
  };

  const until = async check => {
    const deadline = Date.now() + 5000;
    while (!await check()) {
      assert.ok(Date.now() < deadline, 'fixture did not reach the expected state');
      await delay(10);
    }
  };

  try {
    const chat = client({ FAKE_RECOVERY: JSON.stringify({ busyWindow: 1500 }) });
    await chat.start();
    assert.equal((await chat.call('spar_fixture_pid')).connection, 1);

    // Busy twice, then free: the call is answered from the retry, and a ping sent meanwhile first.
    const busy = chat.request('tools/call', { name: 'spar_fixture_busy', arguments: {} });
    const ping = chat.request('ping', {});
    const [busyAnswer] = await Promise.all([busy.answer, ping.answer]);
    assert.equal(busyAnswer.result.isError, undefined, JSON.stringify(busyAnswer));
    assert.equal(JSON.parse(busyAnswer.result.content[0].text).calls, 3);
    assert.ok(chat.order.indexOf(ping.id) < chat.order.indexOf(busy.id), 'the ping waited for the busy call');
    ok('a call that finds the hub busy is tried again and answered, and other requests are answered meanwhile');

    // Busy past the window: the answer names the code and the log, and the log has no task text.
    const forever = await chat.call('spar_fixture_busy_forever', { task: 'Plan the Fernwood lantern walk\n    at Fernwood' });
    assert.match(forever.error, /^The local hub database could not complete the request \(SQLITE_BUSY\)\./);
    assert.match(forever.error, /kept trying for \d+ seconds? while the hub was busy/);
    assert.match(forever.error, /Details are in ~\/\.spar\/logs\/mcp-errors\.log\./);
    assert.doesNotMatch(forever.error, /\u2014/);
    const foreverLines = entries().filter(entry => entry.tool === 'spar_fixture_busy_forever');
    assert.equal(foreverLines.length, 1);
    assert.equal(foreverLines[0].sqlite, 'SQLITE_BUSY');
    assert.equal(foreverLines[0].errcode, 5);
    assert.equal(foreverLines[0].code, 'ERR_SQLITE_ERROR');
    assert.equal(foreverLines[0].account, label);
    assert.match(foreverLines[0].outcome, /failed/);
    assert.ok(foreverLines[0].stack.length > 0 && foreverLines[0].stack.length <= 8);
    assert.doesNotMatch(fs.readFileSync(logFile, 'utf8'), /Fernwood/);
    ok('a hub busy past the retry window answers with SQLITE_BUSY and writes one log line without the task');

    const syntax = await chat.call('spar_fixture_syntax');
    assert.match(syntax.error, /\(SQLITE_ERROR\)\. Details are in /);
    assert.equal((await chat.call('spar_fixture_pid')).connection, 1);
    assert.equal(entries().find(entry => entry.tool === 'spar_fixture_syntax').outcome, 'failed');
    ok('a SQL syntax error is answered and logged without reopening');

    // A connection error gets a fresh connection and one more try.
    const shortRead = await chat.call('spar_fixture_short_read');
    assert.equal(shortRead.error, undefined, shortRead.error);
    assert.equal(shortRead.connection, 2);
    const shortLines = entries().filter(entry => entry.tool === 'spar_fixture_short_read');
    assert.equal(shortLines.length, 1);
    assert.equal(shortLines[0].sqlite, 'SQLITE_IOERR_SHORT_READ');
    assert.match(shortLines[0].outcome, /fresh connection, answered/);
    assert.equal((await chat.call('spar_fixture_pid')).connection, 2);
    ok('a non-busy hub error reopens the connection, tries again and answers, with one log line');

    // A second call's reopen does not close the connection a retry in flight still uses.
    const slow = chat.request('tools/call', { name: 'spar_fixture_slow', arguments: {} });
    await until(async () => (await chat.call('spar_fixture_calls')).slow === 2);
    const brokenNow = await chat.call('spar_fixture_broken');
    assert.match(brokenNow.error, /\(SQLITE_IOERR_SHORT_READ\)\. spar tried again with a fresh connection\./);
    const during = await chat.call('spar_fixture_pid');
    await chat.call('spar_fixture_release_slow');
    const slowAnswer = await slow.answer;
    assert.equal(slowAnswer.result.isError, undefined, JSON.stringify(slowAnswer));
    const slowResult = JSON.parse(slowAnswer.result.content[0].text);
    assert.equal(slowResult.one, 1);
    assert.equal(slowResult.connection, during.connection - 1);
    await until(async () => (await chat.call('spar_fixture_pid')).closed === during.connection - 1);
    ok('a reopen while another retry is in flight keeps that retry\'s connection open');

    // A failure from a call built on a retired handle reuses the new connection.
    const stale = chat.request('tools/call', { name: 'spar_fixture_stale', arguments: {} });
    await until(async () => (await chat.call('spar_fixture_calls')).stale === 1);
    await chat.call('spar_fixture_broken');
    const fresh = await chat.call('spar_fixture_pid');
    await chat.call('spar_fixture_release_slow');
    const staleAnswer = await stale.answer;
    assert.equal(staleAnswer.result.isError, undefined, JSON.stringify(staleAnswer));
    assert.equal(JSON.parse(staleAnswer.result.content[0].text).connection, fresh.connection);
    assert.equal((await chat.call('spar_fixture_pid')).connection, fresh.connection);
    ok('a stale asynchronous failure preserves a connection another call already reopened');

    // A retry gets the time the request arrived, so a run wait counts the time already spent.
    const arrivedAnswer = await chat.call('spar_fixture_arrived');
    assert.ok(arrivedAnswer.age >= 90, JSON.stringify(arrivedAnswer));
    ok('a retried call counts its wait from when the request arrived');

    // A run call that returned and failed later is not tried again.
    const late = await chat.call('spar_fixture_late');
    assert.match(late.error, /\(SQLITE_BUSY\)/);
    await delay(300);
    assert.equal((await chat.call('spar_fixture_calls')).late, 1);
    assert.match(entries().find(entry => entry.tool === 'spar_fixture_late').outcome, /not retried/);
    ok('a run call that fails after it returned is logged and not retried');

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(logFile)).mode & 0o777, 0o700);
    }
    chat.child.stdin.end();
    assert.equal(await chat.exited, 0, chat.stderr());

    const building = client({ FAKE_BUILD_ERROR: '1' });
    await building.start();
    assert.equal((await building.call('spar_fixture_pid')).connection, 2);
    assert.match(entries().find(entry => entry.tool === 'spar_fixture_pid').outcome, /fresh connection, answered/);
    building.child.stdin.end();
    assert.equal(await building.exited, 0, building.stderr());
    ok('a database error while building tools recovers and answers the request');

    const listing = client({ FAKE_BUILD_ERROR: 'list' });
    await listing.start();
    const listed = await listing.request('tools/list', {}).answer;
    assert.equal(listed.error?.code, -32603);
    assert.match(listed.error.message, /SQLITE_IOERR_SHORT_READ/);
    assert.equal(entries().find(entry => entry.tool === 'tools_list').sqlite, 'SQLITE_IOERR_SHORT_READ');
    assert.equal((await listing.call('spar_fixture_pid')).connection, 1);
    listing.child.stdin.end();
    assert.equal(await listing.exited, 0, listing.stderr());
    ok('a database error while listing tools is logged and the server keeps answering');

    // Under the front, a worker whose fresh connection fails too answers and keeps serving. It never
    // exits to recover, because the front cannot replay requests it already forwarded.
    const app = client({ SPAR_MCP_NO_RELOAD: '' });
    await app.start();
    const { pid: first } = await app.call('spar_fixture_pid');
    const broken = await app.call('spar_fixture_broken');
    assert.match(broken.error, /\(SQLITE_IOERR_SHORT_READ\)\. spar tried again with a fresh connection\. Details are in /);
    const { pid: second } = await app.call('spar_fixture_pid');
    assert.equal(second, first);
    assert.doesNotMatch(app.stderr(), /starting it again|stopped before it answered|Restart the app/);
    app.child.stdin.end();
    assert.equal(await app.exited, 0, app.stderr());
    ok('under the front, a worker that cannot recover answers and keeps serving');

    // Run tools with stand-in players. A database error before the first player starts is tried again,
    // and the retry makes one plan and one run. One after a player started is never tried again.
    const runs = client({ FAKE_PLAYERS: '1', FAKE_STATE: root, FAKE_TIMINGS: JSON.stringify({ start: 200 }) });
    await runs.start();
    const runRows = () => {
      const reader = openHubReadOnly(hub);
      try { return reader.prepare('SELECT count(*) AS total FROM connector_runs').get().total; }
      finally { reader.close(); }
    };
    const before = runRows();
    await runs.call('spar_fixture_mode', { task: 'insert-busy' });
    const finished = await runs.call('spar_run', { task: 'Plan the Bramblecote orchard', players: ['codex', 'codex@two'], turns: 2 });
    assert.equal(finished.error, undefined, finished.error);
    assert.equal(finished.status, 'completed', JSON.stringify(finished));
    assert.ok(finished.run_id, JSON.stringify(finished));
    assert.equal((await runs.call('spar_fixture_calls'))['insert-busy'], 2);
    assert.equal(runRows(), before + 1, 'one plan and one run');
    const retried = entries().filter(entry => entry.tool === 'spar_run');
    assert.equal(retried.length, 1);
    assert.equal(retried[0].sqlite, 'SQLITE_BUSY');
    assert.match(retried[0].outcome, /^waited \d+ s, answered$/);
    assert.doesNotMatch(fs.readFileSync(logFile, 'utf8'), /Bramblecote/);
    ok('spar_run whose plan insert finds the hub busy twice is tried again, leaves one connector run and answers with the finished run');

    await runs.call('spar_fixture_mode', { task: 'after-start' });
    const playsBefore = (await runs.call('spar_fixture_calls')).play;
    const started = await runs.call('spar_run', { task: 'Second orchard task', players: ['codex@three', 'codex@four'], turns: 2 });
    assert.ok((await runs.call('spar_fixture_calls'))['after-start'] > 0, 'injected a read error after a player started');
    assert.match(started.error, /^The local hub database could not complete the request \(SQLITE_IOERR_SHORT_READ\)\./);
    assert.doesNotMatch(started.error, /fresh connection|kept trying/);
    await runs.call('spar_fixture_mode', { task: 'off' });
    assert.equal(runRows(), before + 2, 'no second plan or run');
    assert.ok((await runs.call('spar_fixture_calls')).play > playsBefore);
    const notRetried = entries().filter(entry => entry.tool === 'spar_run' && entry.sqlite === 'SQLITE_IOERR_SHORT_READ');
    assert.equal(notRetried.length, 1);
    assert.equal(notRetried[0].outcome, 'not retried');
    ok('spar_run that hits a hub error after a player started is answered with the error and not tried again');

    // A start transaction that stays busy past its own window is logged and tried again. Each retry's
    // new plan replaces the one before it, so one plan and one run are left.
    await runs.call('spar_fixture_mode', { task: 'start-busy' });
    const rowsBefore = runRows();
    const runLines = entries().filter(entry => entry.tool === 'spar_run').length;
    const busyStart = await runs.call('spar_run', { task: 'Plan the Thistledown hedge', players: ['codex', 'codex@two'], turns: 2 });
    assert.equal(busyStart.error, undefined, busyStart.error);
    assert.equal(busyStart.status, 'completed', JSON.stringify(busyStart));
    assert.ok((await runs.call('spar_fixture_calls'))['start-busy'] >= 2);
    await runs.call('spar_fixture_mode', { task: 'off' });
    assert.equal(runRows(), rowsBefore + 1, 'one plan and one run');
    const startLines = entries().filter(entry => entry.tool === 'spar_run').slice(runLines);
    assert.equal(startLines.length, 1);
    assert.equal(startLines[0].sqlite, 'SQLITE_BUSY');
    assert.match(startLines[0].outcome, /^waited \d+ s, answered$/);
    runs.child.stdin.end();
    assert.equal(await runs.exited, 0, runs.stderr());
    ok('spar_run whose start stays busy is logged, tried again, and leaves one plan and one run');

    // Once the chat app hangs up, a busy call is not tried again.
    const hung = client({ FAKE_STATE: root });
    await hung.start();
    hung.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'spar_fixture_hangup', arguments: {} } }) + '\n');
    const hangupCalls = path.join(root, 'hangup-calls');
    await until(() => fs.existsSync(hangupCalls));
    hung.child.stdin.end();
    assert.equal(await hung.exited, 0, hung.stderr());
    assert.equal(fs.readFileSync(hangupCalls, 'utf8'), fs.readFileSync(hangupCalls + '-at-end', 'utf8'));
    ok('a busy call is not tried again after the chat app hung up');

    const hungStart = client({ FAKE_PLAYERS: '1', FAKE_STATE: root });
    await hungStart.start();
    await hungStart.call('spar_fixture_mode', { task: 'start-hangup' });
    const plansBeforeHangup = runRows();
    const startRequest = hungStart.call('spar_run', { task: 'Plan the Alderwick trail', players: ['codex', 'codex@two'], turns: 2 });
    const attempts = path.join(root, 'start-hangup-attempts');
    await until(() => fs.existsSync(attempts));
    hungStart.child.stdin.end();
    const stopped = await startRequest;
    assert.ok(stopped.error, JSON.stringify(stopped));
    assert.equal(await hungStart.exited, 0, hungStart.stderr());
    assert.equal(fs.readFileSync(attempts, 'utf8'), fs.readFileSync(attempts + '-at-end', 'utf8'));
    assert.equal(runRows(), plansBeforeHangup + 1);
    const reader = openHubReadOnly(hub);
    try {
      assert.equal(reader.prepare('SELECT started FROM connector_runs ORDER BY rowid DESC LIMIT 1').get().started, null);
    } finally { reader.close(); }
    ok('hanging up during a busy start leaves the plan unstarted and stops further write attempts');

    const hungLaunch = client({ FAKE_PLAYERS: '1', FAKE_STATE: root, FAKE_SIGN_IN_HANGUP: '1' });
    await hungLaunch.start();
    await hungLaunch.call('spar_fixture_mode', { task: 'insert-busy' });
    const launchRequest = hungLaunch.call('spar_run', { task: 'Plan the Mossmere trail', players: ['codex', 'codex@two'], turns: 2 });
    await until(() => fs.existsSync(path.join(root, 'sign-in-ready')));
    hungLaunch.child.stdin.end();
    await launchRequest;
    assert.equal(await hungLaunch.exited, 0, hungLaunch.stderr());
    assert.equal(fs.existsSync(path.join(root, 'played-after-hangup')), false);
    ok('a retried run cannot launch its first player after chat disconnects during sign-in');

    // The log stays under 1 MB: past it, the oldest half goes.
    const old = JSON.stringify({ time: '2020-01-01T00:00:00.000Z', tool: 'spar_old', sqlite: 'SQLITE_BUSY', pad: 'x'.repeat(200) }) + '\n';
    fs.writeFileSync(logFile, old.repeat(Math.ceil(maxLogBytes / old.length) + 10));
    const error = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5, errstr: 'database is locked' });
    const previousLog = process.env.SPAR_ERROR_LOG;
    process.env.SPAR_ERROR_LOG = logFile;
    try {
      assert.equal(logDatabaseError(error, { tool: 'The rain turned the trail to mud.', label }), true);
    } finally {
      if (previousLog === undefined) delete process.env.SPAR_ERROR_LOG;
      else process.env.SPAR_ERROR_LOG = previousLog;
    }
    const size = fs.statSync(logFile).size;
    assert.ok(size < maxLogBytes && size > maxLogBytes / 3, String(size));
    assert.equal(entries().at(-1).tool, 'unknown');
    if (process.platform !== 'win32') assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
    ok('the connection error log is trimmed to under 1 MB and stays private');

    const { lockSync, unlock } = require('../lib/anthropic-budget');
    process.env.SPAR_ERROR_LOG = logFile;
    try {
      // A part line left by a full disk does not swallow the next entry.
      fs.writeFileSync(logFile, '{"time":"2020');
      assert.equal(logDatabaseError(error, { tool: 'spar_torn', label }), true);
      assert.equal(JSON.parse(fs.readFileSync(logFile, 'utf8').split('\n')[1]).tool, 'spar_torn');
      // A timed-out writer must report failure and leave the other writer's snapshot alone.
      const busy = lockSync({ dir: path.dirname(logFile), lock: logFile + '.lock', windows: true });
      try {
        const before = fs.readFileSync(logFile);
        assert.equal(logDatabaseError(error, { tool: 'spar_busy', label }), false);
        assert.deepEqual(fs.readFileSync(logFile), before);
      } finally { unlock(busy); }
      // A writer waits for another process to release the lock, then appends and trims.
      fs.writeFileSync(logFile, old.repeat(Math.ceil(maxLogBytes / old.length) + 10));
      const full = fs.statSync(logFile).size;
      const holder = spawn(process.execPath, ['-e', `
        const { lockSync, unlock } = require(${JSON.stringify(require.resolve('../lib/anthropic-budget'))});
        const lock = lockSync(${JSON.stringify({ dir: path.dirname(logFile), lock: logFile + '.lock', windows: true })});
        setTimeout(() => unlock(lock), 500);
      `]);
      const closed = new Promise(resolve => holder.on('close', resolve));
      await until(() => fs.existsSync(logFile + '.lock'));
      assert.equal(logDatabaseError(error, { tool: 'spar_held', label }), true);
      assert.equal(await closed, 0);
      assert.ok(fs.statSync(logFile).size < full);
      assert.equal(entries().at(-1).tool, 'spar_held');
    } finally {
      if (previousLog === undefined) delete process.env.SPAR_ERROR_LOG;
      else process.env.SPAR_ERROR_LOG = previousLog;
    }
    ok('a part line is closed off, and trimming waits for the log lock');

    // spar doctor shows recent lines and leaves out the ones older than a week.
    const line = (days, tool, code) => JSON.stringify({ time: new Date(Date.now() - days * 86_400_000).toISOString(), tool, sqlite: code }) + '\n';
    fs.writeFileSync(logFile, line(10, 'spar_list_projects', 'SQLITE_CORRUPT') + line(2, 'spar_run', 'SQLITE_IOERR_SHORT_READ'));
    const doctor = run(['doctor'], { env: { HOME: root, USERPROFILE: root, SPAR_HUB_DIR: hub, SPAR_ERROR_LOG: logFile } });
    const output = doctor.stdout + doctor.stderr;
    assert.match(output, /Recent spar connection errors/);
    assert.match(output, /spar_run {2}SQLITE_IOERR_SHORT_READ/);
    assert.doesNotMatch(output, /spar_list_projects|SQLITE_CORRUPT/);
    ok('spar doctor lists recent connection errors and leaves out lines older than 7 days');
  } finally {
    for (const { child, exited } of children) { child.kill(); await exited; }
    fs.rmSync(root, { recursive: true, force: true });
  }
};
