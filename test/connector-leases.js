'use strict';

const assert = require('node:assert/strict');
const { ANSWER_GUIDANCE } = require('../lib/prompts');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, addAccount, addProject } = require('../lib/hub/store');
const { initialize, chatsProject } = require('../lib/hub/runs');
const { startMatch, saveMatch, matchDetails } = require('../lib/hub/matches');
const { interrupted, playerKey } = require('../lib/hub/run-leases');
const { openWhenFree } = require('../lib/hub/mcp');
const { spawnPlan, addLeaseFlag } = require('../lib/run');
const { runConnectorStream, recipes } = require('../lib/connector-recipes');
const realPlayers = require('../lib/players');

if (process.argv[2] === 'lock') {
  const db = openHub(process.env.SPAR_HUB_DIR);
  db.exec('BEGIN IMMEDIATE');
  process.send('locked');
  // With a time, the lock is let go on its own, for a parent that is blocked in a synchronous wait.
  const release = () => {
    db.exec('ROLLBACK');
    db.close();
    process.disconnect();
  };
  if (process.argv[3]) setTimeout(release, Number(process.argv[3]));
  else process.once('message', release);
}

module.exports = async function testConnectorLeases(ok) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-leases-'));
  const hub = path.join(root, 'hub');
  const children = [];
  const db = openHub(hub);
  const fable = 'anthropic:claude-fable-5-2';
  const canUseBudget = Boolean(process.getuid);
  const ids = ['codex@fern', 'codex@juniper', 'codex@spruce', 'claude@mint', 'claude@basil'];
  const reply = [
    { type: 'message_start', message: { usage: { input_tokens: 100 } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Budget reply' } },
    { type: 'message_delta', usage: { output_tokens: 20 } },
    { type: 'message_stop' }
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  const leakyToken = 'Lk9xQz2fixtureVaLue7f3a';
  const env = { ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: hub,
    FAKE_STATE: root, SPAR_MCP_NO_RELOAD: '1', FAKE_BUDGET_REPLY: reply, FAKE_LEAKY_TOKEN: leakyToken };
  const mark = task => fs.writeFileSync(path.join(root, task + '.finish'), '');
  const started = task => fs.existsSync(path.join(root, task + '.started'));
  const until = async (fn, description, timeout = 12_000) => {
    const deadline = Date.now() + timeout;
    do {
      const result = await fn();
      if (result) return result;
      await delay(25);
    } while (Date.now() < deadline);
    assert.fail(description);
  };
  const track = child => {
    const closed = once(child, 'exit');
    children.push({ child, closed });
    return { child, closed };
  };
  const client = async (label, timings = {}, extraEnv = {}) => {
    const { child, closed } = track(fork(path.join(__dirname, '../bin/spar.js'), ['mcp', '--as', label], {
      silent: true, execArgv: ['--require', require.resolve('./fakes/connector-leases')],
      env: { ...env, ...extraEnv, FAKE_LEASE_TIMINGS: JSON.stringify(timings) }
    }));
    const pending = new Map();
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    closed.then(() => {
      for (const { reject } of pending.values()) reject(new Error('MCP exited: ' + stderr));
      pending.clear();
    });
    createInterface({ input: child.stdout }).on('line', line => {
      const message = JSON.parse(line);
      pending.get(message.id)?.resolve(message.result);
      pending.delete(message.id);
    });
    let id = 0;
    const request = (method, params) => new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    const tool = async (name, args) => {
      const result = await request('tools/call', { name: 'spar_' + name, arguments: args });
      return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
    };
    await request('initialize', { protocolVersion: '2025-11-25' });
    const plan = async (task, players, project) => {
      const result = await tool('plan_run', { task, players, project, turns: players.length === 1 ? 1 : 3 });
      assert.ok(result.plan_id, JSON.stringify(result));
      return result.plan_id;
    };
    const start = plan_id => tool('start_run', { plan_id, wait_seconds: 0 });
    const get = run_id => tool('get_run', { run_id });
    const ended = runId => until(async () => {
      const result = await get(runId);
      return result.status !== 'running' && result;
    }, 'Run did not end');
    return { child, closed, tool, plan, start, get, ended };
  };
  const lock = async () => {
    const { child, closed } = track(fork(__filename, ['lock'], { env, silent: true }));
    await Promise.race([once(child, 'message'), closed.then(() => assert.fail('Write-lock helper exited early'))]);
    return async () => { child.send('release'); await closed; };
  };
  const released = id => until(() => !db.prepare('SELECT 1 FROM connector_run_leases WHERE run_id = ?').get(id),
    'Run did not release its leases: ' + id);
  const persisted = id => db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(id)?.raw_json;
  const assertRunning = result => assert.equal(result.status, 'running', JSON.stringify(result));
  const enter = async (owner, task, player) => {
    const id = await owner.plan(task, [player]);
    assertRunning(await owner.start(id));
    await until(() => started(task), task + ' did not reach the player');
    return id;
  };
  const legacy = pid => {
    const record = startMatch({ players: [], files: [], models: {}, efforts: {} }, 'Legacy fixture', false);
    record.writer.pid = pid;
    db.exec('CREATE TABLE connector_run_slot (slot INTEGER PRIMARY KEY, id TEXT, writer TEXT)');
    db.prepare('INSERT INTO connector_run_slot VALUES (1, ?, ?)').run(record.id, JSON.stringify(record));
  };

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const task = JSON.parse(body).messages[0].content.split(ANSWER_GUIDANCE + '\n\n').at(-1);
    fs.writeFileSync(path.join(root, task + '.started'), '');
    while (!res.destroyed && !fs.existsSync(path.join(root, task + '.finish'))) await delay(15);
    if (!res.destroyed) res.end(reply);
  });
  try {
    {
      const started = '2030-01-01T00:00:00.000Z';
      const record = { status: 'running', started_at: started, updated_at: started, turns: [
        { turn: 1, round: 1, started_at: started, attempts: [{ started_at: started }] },
        { turn: 2, round: 2, attempts: [] }] };
      interrupted(record, Date.parse(started) + 2500);
      assert.equal(record.ended_at, '2030-01-01T00:00:02.500Z');
      assert.equal(record.turns[0].attempts[0].ended_at, record.ended_at);
      assert.equal(record.turns[0].ended_at, record.ended_at);
      assert.equal(record.turns[0].seconds, 2.5);
      assert.equal(record.turns[1].ended_at, undefined);
      ok('reaping ends an open fast turn and its attempt at the last heartbeat');
    }

    {
      // A hub's first use of the run tools waits for a held write lock as a run start does, though tool
      // connections wait only 250 ms, and the 250 ms wait is put back afterwards.
      const freshDir = path.join(root, 'fresh-hub');
      const fresh = openHub(freshDir);
      try {
        const { child, closed } = track(fork(__filename, ['lock', '700'], { env: { ...env, SPAR_HUB_DIR: freshDir }, silent: true }));
        await Promise.race([once(child, 'message'), closed.then(() => assert.fail('Write-lock helper exited early'))]);
        fresh.exec('PRAGMA busy_timeout = 250');
        initialize(fresh);
        assert.ok(fresh.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'connector_run_leases'").get());
        assert.equal(fresh.prepare('PRAGMA busy_timeout').get().timeout, 250);
        await closed;
      } finally { fresh.close(); }

      // spar mcp retries its whole hub open while the hub is busy, and gives up with the busy error.
      const busyError = () => Object.assign(new Error('database is locked'), { errcode: 5 });
      let tries = 0;
      assert.equal(await openWhenFree(() => { if (++tries < 3) throw busyError(); return 'opened'; }), 'opened');
      assert.equal(tries, 3);
      tries = 0;
      await assert.rejects(openWhenFree(() => { tries++; throw new Error('Hub directory must be a directory.'); }), /must be a directory/);
      assert.equal(tries, 1);
      await assert.rejects(openWhenFree(() => { throw busyError(); }, 300), /database is locked/);
      ok('first-use run setup waits out a held write lock, and spar mcp retries a busy hub open');
    }

    if (process.platform !== 'win32') {
      // The real player definitions, not the fake: each named profile gets its own lease key.
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-profiles-'));
      const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      process.env.HOME = process.env.USERPROFILE = home;
      try {
        for (const [bin, name] of [['codex', 'fern'], ['codex', 'juniper'], ['claude', 'mint']]) {
          await realPlayers.runPlayers(['add', bin, name], () => {});
        }
        const keys = ['codex@fern', 'codex@juniper', 'claude@mint', 'codex', 'claude', 'gemini']
          .map(id => playerKey(realPlayers.player(id)));
        assert.equal(new Set(keys).size, keys.length, keys.join('\n'));
        assert.equal(keys[0], 'player:codex:' + fs.realpathSync(path.join(home, '.spar', 'profiles', 'codex-fern')));
        assert.match(keys[5], /^player:agy:.*gemini-home$/);
      } finally {
        Object.assign(process.env, saved);
        fs.rmSync(home, { recursive: true, force: true });
      }
      ok('real codex@ and claude@ profiles set configDir, so each has its own lease, apart from codex, claude and agy');

      // A profile folder reached through a symlinked home keys the same before and after the CLI creates it.
      const realHome = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-real-home-'));
      const linkedHome = realHome + '-link';
      fs.symlinkSync(realHome, linkedHome);
      try {
        const agent = { bin: 'codex', configDir: path.join(linkedHome, 'profiles', 'codex-oak') };
        const before = playerKey(agent);
        fs.mkdirSync(agent.configDir, { recursive: true });
        assert.equal(playerKey(agent), before);
        assert.equal(before, 'player:codex:' + path.join(fs.realpathSync(realHome), 'profiles', 'codex-oak'));
        // An unreadable profile path throws from playerKey (list_players catches it, checked below).
        const file = path.join(realHome, 'not-a-folder');
        fs.writeFileSync(file, '');
        assert.throws(() => playerKey({ bin: 'codex', configDir: path.join(file, 'profile') }), { code: 'ENOTDIR' });
      } finally {
        fs.unlinkSync(linkedHome);
        fs.rmSync(realHome, { recursive: true, force: true });
      }
      ok('a missing profile folder behind a symlinked home keeps its lease key once the CLI creates it');

      // --lease-until goes straight after the supervisor script on every guarded layout.
      const supervisor = path.join(__dirname, '..', 'lib', 'connector-child.js');
      const plain = spawnPlan({ command: '/bin/cli', prefix: ['--x'] }, ['arg'], { guarded: true, win: false });
      assert.ok(addLeaseFlag(plain.args, 123));
      assert.deepEqual(plain.args, [supervisor, '--lease-until=123', '/bin/cli', '--x', 'arg']);
      const sandboxed = process.platform === 'darwin'
        ? spawnPlan({ command: '/bin/cli', prefix: [] }, ['arg'], { guarded: true, sandboxProfile: '(version 1)', win: false }).args
        : [supervisor, '/usr/bin/sandbox-exec', '-p', '(version 1)', '/bin/cli', 'arg'];
      assert.ok(addLeaseFlag(sandboxed, 456));
      assert.deepEqual(sandboxed, [supervisor, '--lease-until=456', '/usr/bin/sandbox-exec', '-p', '(version 1)', '/bin/cli', 'arg']);
      const wrapped = ['--inspect=0', supervisor, '/bin/cli'];
      assert.ok(addLeaseFlag(wrapped, 789));
      assert.deepEqual(wrapped, ['--inspect=0', supervisor, '--lease-until=789', '/bin/cli']);
      const unsupervised = ['/bin/cli', 'arg'];
      assert.equal(addLeaseFlag(unsupervised, 1), false);
      assert.deepEqual(unsupervised, ['/bin/cli', 'arg']);
      ok('the lease deadline flag lands right after the supervisor in plain and sandboxed guarded launches');

      // The connector stream used by real Codex and Gemini turns passes onOutput and watchLease to runCli.
      let outputs = 0;
      let watched = false;
      const event = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'forwarded' } });
      const streamed = await runConnectorStream(recipes.codex, [], {
        launch: { command: process.execPath, prefix: ['-e', `console.log(${JSON.stringify(event)})`] }, env: process.env,
        onOutput: () => { outputs++; },
        watchLease: renew => { watched = true; renew(Date.now() + 60_000); return () => {}; }
      }, null);
      assert.equal(streamed.reply, 'forwarded');
      assert.ok(outputs > 0);
      assert.ok(watched);
      ok('connector CLI turns report output to the watchdog and pass the lease deadline to the supervisor');
    }

    if (canUseBudget) {
      // Some sandboxes deny loopback. Use an injected fetch there.
      server.listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        env.FAKE_BUDGET_SERVER = `http://127.0.0.1:${server.address().port}`;
      } catch (error) {
        if (!['EACCES', 'EPERM'].includes(error.code)) throw error;
      }
      fs.mkdirSync(path.join(root, '.spar'), { mode: 0o700 });
      // Keep the parent's actual home outside the fixture.
      const budgetSetup = track(fork(path.join(__dirname, '../bin/spar.js'), ['players', 'budget', 'anthropic', '--cap', '100', '--until',
        new Date(Date.now() + 2 * 3600_000).toISOString()], { env, silent: true }));
      assert.deepEqual(await budgetSetup.closed, [0, null]);
    }

    for (const label of ['Rowan', 'Aster']) addAccount(db, 'local', label);
    legacy(2_000_000_000);
    initialize(db);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'connector_run_slot'").get(), undefined);
    legacy(process.pid);
    const a = await client('Rowan');
    const b = await client('Aster');
    const peer = await client('Rowan');
    const old = await a.plan('old-slot', [ids[0]]);
    assert.match((await a.start(old)).error, /A run from an older spar is active/);
    db.exec('DELETE FROM connector_run_slot');
    assert.throws(() => db.prepare('UPDATE connector_runs SET started = ? WHERE id = ?').run(new Date().toISOString(), old),
      /Connector run lease required/);
    mark('old-slot');
    assertRunning(await a.start(old));
    await a.ended(old);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'connector_run_slot'").get(), undefined);
    ok('dead legacy slots migrate and live legacy slots refuse starts');

    const guardAccount = addAccount(db, 'local', 'Guard tests');
    const noon = Date.UTC(2026, 11, 21, 12);
    const guards = await client('Guard tests', {}, { FAKE_START_TIME: String(noon) });
    const advance = async time => {
      const reply = once(guards.child, 'message');
      guards.child.send({ time });
      assert.equal((await reply)[0], time);
    };
    const launch = async (task, project) => {
      mark(task);
      const id = await guards.plan(task, [ids[0]], project);
      const result = await guards.start(id);
      assert.equal(result.run_id, id, JSON.stringify(result));
      await released(id);
      return id;
    };
    // Tasks that differ only by a number are different work and must not trip the loop guard.
    const distinct = i => 'review-item-' + i;
    const first = await launch(distinct(0));
    assert.equal(db.prepare('SELECT started FROM connector_runs WHERE id = ?').get(first).started, new Date(noon).toISOString());
    await advance(noon + 299999);
    for (let i = 1; i < 49; i++) await launch(distinct(i));
    for (const project of ['Luma', 'Nori', 'Pavo', 'Rilo', 'Sola', 'Tavi']) {
      addProject(db, project);
      await launch('check-index', project);
    }
    ok('the same task starts in six different projects');
    for (let i = 0; i < 5; i++) await launch('same-task');
    const sixth = await guards.plan('same-task', [ids[0]]);
    const loop = 'Run loop detected. This task is paused until ' + new Date(noon + 899999).toISOString() + ' (resets in 10 min).';
    assert.deepEqual(await guards.start(sixth), { error: loop });
    const clock = path.join(root, 'status-clock.js');
    const statusAt = time => {
      fs.writeFileSync(clock, `Date.now = () => ${time};`);
      const status = require('node:child_process').spawnSync(process.execPath, ['--require', clock, require.resolve('../bin/spar'), 'status'],
        { env, encoding: 'utf8' });
      assert.equal(status.status, 0, status.stderr);
      return status.stdout;
    };
    assert.ok(statusAt(noon + 299999).includes(loop));
    assert.ok(statusAt(noon + 86400000).includes(loop.replace('(resets in 10 min).', '(reset 23 h 46 min ago)')));
    ok('CLI spar mcp and local MCP share stdio and return the loop deadline also shown by spar status');
    const slots = await client('Rowan', {}, { FAKE_START_TIME: String(noon + 299999) });
    const occupied = [];
    const unavailable = await guards.plan('player-busy', [ids[1]]);
    for (let i = 0; i < 4; i++) occupied.push(await enter(slots, 'occupied-' + i, ids[i]));
    const different = await guards.plan('different-task', [ids[4]]);
    assert.match((await guards.start(different)).error, /^4 connector runs are active.*spar_cancel_run/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM connector_guard_trips WHERE account_id = ? AND guard = 'burst'").get(guardAccount).n, 0);
    mark('occupied-0');
    await released(occupied[0]);
    assert.match((await guards.start(unavailable)).error, /Player codex@juniper is busy in run/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM connector_guard_trips WHERE account_id = ? AND guard = 'burst'").get(guardAccount).n, 0);
    ok('loop, full slots and a player taken after planning leave no burst pause at 60 starts');

    const clears = noon + 299999 + 300000;
    const paused = { error: 'Run burst detected. New starts for this account are paused until ' + new Date(clears).toISOString() + ' (resets in 5 min).' };
    assert.deepEqual(await guards.start(different), paused);
    const trip = db.prepare("SELECT * FROM connector_guard_trips WHERE account_id = ? AND guard = 'burst'").get(guardAccount);
    assert.equal(trip.clears - trip.time, 300000);
    for (let i = 1; i < 4; i++) mark('occupied-' + i);
    await Promise.all(occupied.map(released));
    ok('start 61 reports the burst deadline across projects with a free slot and the clock unchanged');

    await advance(clears - 1);
    paused.error = paused.error.replace('5 min', '1 min');
    assert.deepEqual(await guards.start(different), paused);
    await advance(clears);
    await launch('burst-recovery');
    ok('a different task starts exactly five minutes after the burst refusal');
    mark('same-task');
    const otherAccount = await slots.plan('same-task', [ids[0]]);
    assert.equal((await slots.start(otherAccount)).run_id, otherAccount);
    await released(otherAccount);
    await advance(noon + 899999);
    assert.equal((await guards.start(sixth)).run_id, sixth);
    await released(sixth);
    ok('a loop stops only the sixth matching start on the same account until the window clears');

    const nextDay = noon + 86400000;
    for (let i = 0; i < 150; i++) {
      await advance(nextDay + i * 60000);
      await launch('daily-' + distinct(i));
    }
    ok('150 distinct starts a minute apart on one day all succeed');
    // A connector record left running with no run lease (its lease was released, then its final save
    // never landed) is finished as interrupted the next time a hub opens.
    const orphan = startMatch({ players: [ids[0]], files: [], models: {}, efforts: {} }, 'Orphan fixture', false);
    Object.assign(orphan, { connector_account: 'orphan-account', connector_project: chatsProject(db) });
    saveMatch(db, orphan);
    assert.match(persisted(orphan.id), /"status":"running"/);
    openHub(hub).close();
    assert.match(persisted(orphan.id), /"status":"interrupted"/);
    ok('hub recovery finishes a running connector record that has no run lease');

    const playerFailure = await a.plan('broken-player', [ids[0]]);
    assertRunning(await a.start(playerFailure));
    assert.equal((await a.ended(playerFailure)).error_code, 'player_failed');
    const brokenPrompt = await a.plan('broken-prompt', [ids[0]]);
    mark('broken-prompt');
    assertRunning(await a.start(brokenPrompt));
    assert.equal((await a.ended(brokenPrompt)).error_code, 'internal_error');
    fs.unlinkSync(path.join(root, 'broken-prompt.finish'));
    const fast = await a.tool('plan_run', { task: 'broken-prompt', players: [ids[0], ids[3]] });
    assert.ok(fast.plan_id, JSON.stringify(fast));
    mark('broken-prompt');
    assertRunning(await a.start(fast.plan_id));
    assert.equal((await a.ended(fast.plan_id)).error_code, 'internal_error');
    ok('connector status distinguishes a failed player call from an internal prompt error');

    const noAnswers = await a.tool('plan_run', { task: 'broken-player', players: [ids[0], ids[3]] });
    assert.equal(noAnswers.mode, 'fast');
    assertRunning(await a.start(noAnswers.plan_id));
    const unanswered = await a.ended(noAnswers.plan_id);
    assert.equal(unanswered.error_code, 'no_answers');
    assert.deepEqual(unanswered.turns.map(turn => turn.error_code), ['player_failed', 'player_failed']);
    ok('a fast run whose every opening fails ends no_answers, not internal_error');

    const left = await enter(a, 'left', ids[0]);
    const right = await enter(b, 'right', ids[1]);
    mark('left');
    mark('right');
    assert.deepEqual((await Promise.all([a.ended(left), b.ended(right)])).map(run => run.result.reply),
      [`Reply from ${ids[0]}`, `Reply from ${ids[1]}`]);
    // The run answers "ended" just before its record file gets the final save, so wait briefly for it.
    for (const id of [left, right]) {
      const until = Date.now() + 10_000;
      while (!/"status":"finished"/.test(persisted(id)) && Date.now() < until) await new Promise(r => setTimeout(r, 50));
      assert.match(persisted(id), /"status":"finished"/);
    }
    const savedReply = db.prepare(`SELECT m.content FROM messages m JOIN conversation_segments s ON m.segment_id = s.id
      WHERE s.conversation_id = ? AND m.role = 'assistant'`);
    assert.equal(savedReply.get(left).content, `Reply from ${ids[0]}`);
    assert.equal(savedReply.get(right).content, `Reply from ${ids[1]}`);
    ok('two MCP processes run disjoint profiles and save both replies');

    assert.equal((await a.tool('cancel_run', { run_id: left })).status, 'completed');
    assert.equal((await peer.tool('cancel_run', { run_id: left })).status, 'completed');
    const unstarted = await a.plan('unstarted', [ids[0]]);
    assert.equal((await peer.tool('cancel_run', { run_id: unstarted })).status, 'cancelled');
    assert.match(persisted(left), /"status":"finished"/);
    ok('cancel_run on a completed run reports its status and closes a never-started plan, not interrupted');

    // Finished records are visible before the separate lease release commits.
    await Promise.all([released(left), released(right)]);
    const plans = await Promise.all([a.plan('race-a', [ids[0]]), b.plan('race-b', [ids[0]])]);
    const racers = [a, b];
    const results = await Promise.all(racers.map((owner, index) => owner.start(plans[index])));
    const winner = results.findIndex(result => result.status === 'running');
    assert.notEqual(winner, -1, JSON.stringify(results));
    const loser = 1 - winner;
    assert.match(results[loser].error, /Player codex@fern is busy in run .* \(chat (Rowan|Aster)\)/);
    mark('race-a');
    mark('race-b');
    await racers[winner].ended(plans[winner]);
    await released(plans[winner]);
    assertRunning(await racers[loser].start(plans[loser]));
    await racers[loser].ended(plans[loser]);
    await released(plans[loser]);
    ok('simultaneous starts take one profile lease and the refused plan can start later');

    const cap = await enter(a, 'cap-cli', ids[0]);
    const rest = canUseBudget ? Array(3).fill(fable) : ids.slice(1, 4);
    const budgetRuns = [];
    for (let i = 0; i < 3; i++) {
      const owner = i === 0 ? a : b;
      budgetRuns.push({ owner, id: await enter(owner, 'cap-' + i, rest[i]) });
    }
    const fifth = await b.plan('fifth', [ids[4]]);
    assert.match((await b.start(fifth)).error, /^4 connector runs are active/);
    mark('cap-cli');
    await a.ended(cap);
    await released(cap);
    if (canUseBudget) {
      const budgetFile = () => JSON.parse(fs.readFileSync(path.join(root, '.spar', 'anthropic-budget.json'), 'utf8'));
      const held = budgetFile();
      assert.ok(held.spent_usd >= 1.92 && held.spent_usd <= held.cap_usd);
      const fourth = await a.plan('budget-fourth', [fable]);
      assert.match((await a.start(fourth)).error, /is busy in run/);
      assert.ok(!started('budget-fourth'));
      assert.equal(budgetFile().spent_usd, held.spent_usd);
    }
    // Hold the three releases after their final saves, without locking the hub.
    db.exec(`CREATE TRIGGER hold_cap BEFORE DELETE ON connector_run_leases
      WHEN OLD.resource = 'run'
      BEGIN SELECT RAISE(ABORT, 'hold lease release'); END`);
    for (let i = 0; i < 3; i++) mark('cap-' + i);
    const replies = await Promise.all(budgetRuns.map(({ id, owner }) => owner.ended(id)));
    assert.deepEqual(replies.map(run => run.result.reply),
      rest.map(player => player === fable ? 'Budget reply' : `Reply from ${player}`));
    ok(canUseBudget ? 'four runs and three Claude API budget runs are allowed, with the next start refused' : 'four runs are allowed, with the next start refused');

    db.prepare('INSERT INTO connector_run_settings VALUES (?)').run('always-player:' + ids[0]);
    const optional = await b.plan('optional', [ids[1], ids[3]]);
    const used = await enter(a, 'used', ids[0]);
    const listed = await b.tool('list_players', {});
    assert.equal(listed.items.find(item => item.id === ids[0]).busy, true);
    // A required CLI player is checked before the cap. Budget runs hold no named CLI players.
    const probe = await b.plan('lease-probe', [ids[1], ids[3]]);
    assert.match((await b.start(probe)).error, canUseBudget ? /^4 connector runs are active/ : /Player codex@juniper is busy in run/);
    db.exec('DROP TRIGGER hold_cap');
    await Promise.all(budgetRuns.map(({ id }) => released(id)));
    mark('optional');
    assertRunning(await b.start(optional));
    assert.match((await b.ended(optional)).notices.join(' '), /was skipped.*is busy/);
    mark('picked');
    const picked = await b.tool('run', { task: 'picked', turns: 2, wait_seconds: 5, progress: false });
    assert.equal(picked.status, 'completed');
    assert.ok(picked.turns.every(turn => turn.player !== ids[0]));
    mark('used');
    await a.ended(used);
    db.exec("DELETE FROM connector_run_settings WHERE key GLOB 'always-player:*'");
    ok('list and automatic picks account for a busy player and a saved plan skips its busy added player');

    const slow = await enter(a, 'locked', ids[0]);
    let unlock = await lock();
    mark('locked');
    await until(async () => {
      const blocked = await a.get(slow);
      assert.equal(blocked.status, 'running');
      return blocked.turns[0].chars > 0;
    }, 'The held write lock hid the finished reply.');
    await delay(5000);
    await unlock();
    assert.equal((await a.ended(slow)).result.reply, `Reply from ${ids[0]}`);
    ok('a five-second write lock leaves get_run responsive and the turn is saved afterwards');

    const queued = await a.plan('start-locked', [ids[0]]);
    unlock = await lock();
    const starting = a.start(queued);
    await delay(800);
    await unlock();
    assertRunning(await starting);
    mark('start-locked');
    await a.ended(queued);
    ok('a start that meets a held write lock retries and starts once the lock clears');

    const leaky = await enter(a, 'leaky', ids[0]);
    unlock = await lock();
    mark('leaky');
    const view = await until(async () => {
      const result = await a.get(leaky);
      return result.warnings.length && result;
    }, 'The owner did not show the warning', 3000);
    assert.equal(view.status, 'running');
    assert.ok(!JSON.stringify(view).includes(leakyToken), 'The owner showed an unredacted warning');
    assert.match(view.warnings[0], /\[redacted\]/);
    await unlock();
    const leakyEnd = await a.ended(leaky);
    assert.ok(!JSON.stringify(leakyEnd).includes(leakyToken));
    ok('the owner answers get_run from memory redacted, as a saved record is');

    // Starting the lock helper is part of this fixture's setup and can outlast the silence test's timer.
    const short = await client('Rowan', { retry: 450, ttl: 1600, lost: 1150 });
    const shortPeer = await client('Rowan', { ttl: 1600, lost: 1150 });
    const late = await enter(short, 'late', ids[0]);
    unlock = await lock();
    mark('late');
    const failed = await short.ended(late);
    assert.equal(failed.error_code, 'hub_write_failed');
    assert.equal(failed.result.reply, `Reply from ${ids[0]}`);
    await delay(1700);
    await unlock();
    const replacement = await enter(shortPeer, 'replacement', ids[0]);
    mark('replacement');
    await shortPeer.ended(replacement);
    await until(() => persisted(late)?.includes('hub_write_failed'), 'Late reply was not saved');
    assert.equal(fs.readFileSync(path.join(root, 'late.started'), 'utf8').trim(), ids[0]);
    ok('an exhausted write retry keeps the reply in memory and saves it later without replaying');

    const brief = await client('Rowan', { retry: 450 });
    const held = await enter(brief, 'release-held', ids[2]);
    unlock = await lock();
    mark('release-held');
    assert.equal((await brief.ended(held)).error_code, 'hub_write_failed');
    await delay(300);
    await unlock();
    // The lease TTL here is the default 90 s, so only a retried DELETE frees the profile this soon.
    await until(() => persisted(held)?.includes('"status":"finished"'), 'The final record was not saved', 3000);
    await until(() => !db.prepare('SELECT 1 FROM connector_run_leases WHERE run_id = ?').get(held),
      'The lease was not released after the lock cleared', 3000);
    const reuse = await enter(peer, 'release-reuse', ids[2]);
    mark('release-reuse');
    await peer.ended(reuse);
    ok('a run that ends while the hub is briefly locked saves its record and releases its profile once the lock clears');

    {
      // The final save times out busy, and the lock clears while the lease could be released (about
      // 1.5 s after the lock, with 1 s write windows). The lease is kept until the save lands, so no
      // process sees a released lease with a record still running.
      const gap = await client('Rowan', { retry: 450, release: 1000, finalRetry: 1500 });
      const busySave = await enter(gap, 'save-busy', ids[2]);
      const { child: locker, closed: unlocked } = track(fork(__filename, ['lock', '1900'], { env, silent: true }));
      await Promise.race([once(locker, 'message'), unlocked.then(() => assert.fail('Write-lock helper exited early'))]);
      mark('save-busy');
      let releasedEarly = false;
      await until(() => {
        const lease = db.prepare("SELECT 1 FROM connector_run_leases WHERE run_id = ? AND resource = 'run'").get(busySave);
        const running = /"status":"running"/.test(persisted(busySave));
        if (!lease && running) releasedEarly = true;
        return !lease && !running;
      }, 'The run was not saved and released after the lock cleared', 8000);
      assert.equal(releasedEarly, false, 'The lease was released while the final record was still running');
      assert.match(persisted(busySave), /"error_code":"hub_write_failed"/);
      await unlocked;
      gap.child.kill();
      await gap.closed;
      ok('a final save that waits on a busy hub keeps the lease until the save lands');
    }

    {
      // A cancel that arrives after the final reply is saved leaves the run completed, in relay and fast.
      const relay = await a.plan('late-cancel', [ids[0]]);
      assertRunning(await a.start(relay));
      const relayEnd = await a.ended(relay);
      assert.equal(relayEnd.status, 'completed');
      assert.equal(relayEnd.result.reply, `Reply from ${ids[0]}`);
      assert.equal(db.prepare('SELECT cancel FROM connector_runs WHERE id = ?').get(relay).cancel, 1);
      const fast = await a.tool('plan_run', { task: 'late-cancel-fast', players: [ids[0], ids[3]] });
      assert.equal(fast.mode, 'fast');
      assertRunning(await a.start(fast.plan_id));
      const fastEnd = await a.ended(fast.plan_id);
      assert.equal(fastEnd.status, 'completed');
      assert.equal(fastEnd.turns.length, 3);
      assert.equal(db.prepare('SELECT cancel FROM connector_runs WHERE id = ?').get(fast.plan_id).cancel, 1);
      ok('a cancel that arrives after the final reply is saved leaves the run completed');
    }

    {
      // The owner's cancel_run arrives while the last reply waits on a busy save. The run completes,
      // and cancel_run answers completed, not cancelled.
      const id = await enter(a, 'cancel-saving', ids[0]);
      unlock = await lock();
      mark('cancel-saving');
      await until(async () => (await a.get(id)).turns[0]?.chars > 0, 'The reply did not reach the owner', 3000);
      const cancelling = a.tool('cancel_run', { run_id: id });
      await delay(300);
      await unlock();
      const answer = await cancelling;
      assert.equal(answer.status, 'completed', JSON.stringify(answer));
      assert.equal((await a.ended(id)).status, 'completed');
      ok('an owner cancel during the final reply save answers with the final status, completed');
    }

    {
      // An unreadable profile path (ENOTDIR) leaves list_players working.
      const badFile = path.join(root, 'bad-profile');
      fs.writeFileSync(badFile, '');
      const lister = await client('Rowan', {}, { FAKE_BAD_PROFILE: path.join(badFile, 'profile') });
      const listing = await lister.tool('list_players', {});
      assert.equal(listing.error, undefined, listing.error);
      assert.equal(listing.items.find(item => item.id === ids[4]).busy, false);
      lister.child.kill();
      await lister.closed;
      ok('list_players still lists every player when one profile path cannot be resolved');
    }

    const slowCancel = await enter(shortPeer, 'slow-cancel', ids[1]);
    assert.equal((await shortPeer.tool('cancel_run', { run_id: slowCancel })).status, 'cancelled');
    const unwound = await shortPeer.ended(slowCancel);
    assert.equal(unwound.status, 'cancelled');
    assert.equal(unwound.error_code, undefined);
    ok('a cancel that takes longer than the lease-loss window to unwind still ends cancelled');

    const quitter = await client('Rowan', { retry: 450, release: 150, finalWindow: 600, ttl: 1600, lost: 1150 });
    const abandoned = await enter(quitter, 'abandoned', ids[3]);
    unlock = await lock();
    mark('abandoned');
    assert.equal((await quitter.ended(abandoned)).error_code, 'hub_write_failed');
    // Once the final window ends the owner drops its copy and answers from the hub like any process.
    await until(async () => (await quitter.get(abandoned)).status === 'interrupted', 'The owner kept a run it gave up saving', 6000);
    await unlock();
    ok('an owner that gives up saving a run drops it from memory');

    const silence = await client('Rowan', { silent: 350 });
    const silent = await enter(silence, 'silent', ids[0]);
    assert.equal((await silence.ended(silent)).error_code, 'no_output_timeout');
    const pid = Number(fs.readFileSync(path.join(root, 'silent.started'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    const emitting = await enter(silence, 'emitting', ids[0]);
    const emitted = await silence.ended(emitting);
    assert.equal(emitted.status, 'completed');
    assert.ok(Number.isFinite(emitted.last_output_s) && emitted.last_output_s >= 0);
    if (canUseBudget) {
      const api = await enter(silence, 'silent-api', fable);
      assert.equal((await silence.ended(api)).error_code, 'no_output_timeout');
    }
    ok(canUseBudget ? 'silent CLI and Claude API budget players time out while an emitting CLI finishes' : 'a silent CLI times out while an emitting CLI finishes');

    const own = await enter(a, 'own-cancel', ids[0]);
    unlock = await lock();
    assert.equal((await a.tool('cancel_run', { run_id: own })).status, 'cancelled');
    assert.equal((await a.ended(own)).status, 'cancelled');
    await unlock();
    const other = await enter(a, 'other-cancel', ids[1]);
    unlock = await lock();
    assert.match((await peer.tool('cancel_run', { run_id: other })).error, /cancel was not saved.*chat Rowan/);
    await unlock();
    assert.equal((await peer.tool('cancel_run', { run_id: other })).cancellation_requested, true);
    assert.equal((await a.ended(other)).status, 'cancelled');
    ok('owner cancel stops under lock and cross-process cancel reports busy and can be retried');

    if (process.platform !== 'win32') {
      const dying = await client('Rowan');
      const killed = await enter(dying, 'killed', ids[2]);
      const lease = db.prepare("SELECT heartbeat FROM connector_run_leases WHERE run_id = ? AND resource = 'run'");
      const attemptStarted = Date.parse(matchDetails(db, { raw_json: persisted(killed) }, -1, 0, false).turns[0].attempts[0].started_at);
      await until(() => lease.get(killed)?.heartbeat > attemptStarted, 'No heartbeat followed the first attempt.');
      dying.child.kill('SIGKILL');
      await dying.closed;
      const { heartbeat } = lease.get(killed);
      const death = await peer.get(killed);
      assert.equal(death.status, 'interrupted');
      assert.equal(death.turns[0].seconds, (heartbeat - attemptStarted) / 1000);
      // Opening the hub reaps the dead lease, so history shows the end without a run start or cancel.
      assert.match(persisted(killed), /"status":"running"/);
      openHub(hub).close();
      assert.match(persisted(killed), /"status":"interrupted"/);
      assert.equal((await peer.tool('cancel_run', { run_id: killed })).status, 'interrupted');
      const freed = await enter(peer, 'freed', ids[2]);
      mark('freed');
      await peer.ended(freed);
      assert.match(persisted(killed), /"status":"interrupted"/);
      ok('a killed owner frees its profile and reaping saves its last heartbeat as the end');

      const hanging = await client('Rowan', { ttl: 1600, lost: 1150 });
      const hung = await hanging.plan('hung', [ids[3], ids[4]]);
      assertRunning(await hanging.start(hung));
      await until(() => started('hung'), 'Hung fixture did not start');
      hanging.child.kill('SIGSTOP');
      await delay(1700);
      const hungPid = Number(fs.readFileSync(path.join(root, 'hung.started'), 'utf8'));
      const ticks = path.join(root, 'hung.started.ticks');
      const before = fs.statSync(ticks).size;
      await delay(200);
      assert.equal(fs.statSync(ticks).size, before, 'The suspended owner’s player stopped before its profile was reused.');
      const resumed = await enter(shortPeer, 'after-hung', ids[3]);
      hanging.child.kill('SIGCONT');
      mark('hung');
      await until(async () => (await hanging.get(hung)).error_code === 'lease_lost', 'Resumed owner did not report lease loss');
      assert.equal(fs.readFileSync(path.join(root, 'hung.started'), 'utf8'), String(hungPid));
      assert.equal(fs.statSync(ticks).size, before);
      assert.match(persisted(hung), /"error_code":"lease_lost"/);
      mark('after-hung');
      await shortPeer.ended(resumed);
      ok('a suspended owner loses its lease and plays no further turns after resuming');
    }
  } finally {
    for (const { child } of children) if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await Promise.allSettled(children.map(({ closed }) => closed));
    server.closeAllConnections?.();
    server.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};
