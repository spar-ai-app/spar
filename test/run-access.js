'use strict';

// Run access from inside a chat: local accounts run everywhere by default (every project, projects
// created later and chats with no project, filed under Chats), remote accounts keep per-project
// grants, clear refusals when the owner turned runs everywhere off, and spar_request_run_access
// with the stand-in prompt from test/fakes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, addAccount, addProject, grant } = require('../lib/hub/store');
const { initialize, runScope, historyScope, grantCommand, chatsId, selectProject } = require('../lib/hub/runs');
const { runAccessPrompt } = require('./fakes/run-access-harness');

module.exports = async function testRunAccess(ok) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-run-access-'));
  const database = path.join(root, 'hub');
  const cli = path.join(__dirname, '..', 'bin', 'spar.js');
  const harness = path.join(__dirname, 'fakes', 'run-access-harness.js');
  const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
  const env = { ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: database, FAKE_STATE: root };
  const saved = Object.fromEntries(['SPAR_TEST_RUN_ACCESS_PROMPT', 'FAKE_RUN_ACCESS_ANSWER', 'FAKE_RUN_ACCESS_HOLD', 'FAKE_STATE']
    .map(key => [key, process.env[key]]));
  const db = openHub(database);
  const { createTools } = require('../lib/hub/mcp-tools');
  const { callTool } = require('../lib/hub/mcp');
  const access = require('../lib/hub/run-access');
  const promptLog = path.join(root, 'run-access-prompt.log');
  const prompts = () => fs.existsSync(promptLog) ? fs.readFileSync(promptLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const spar = (...args) => spawnSync(process.execPath, [...flags, cli, ...args], { env, encoding: 'utf8' });
  try {
    const fixture = path.join(root, 'remote');
    fs.mkdirSync(fixture);
    const privacy = spawnSync(process.execPath, [...flags, require.resolve('./fakes/remote-local-run')], {
      env: { ...env, HOME: fixture, USERPROFILE: fixture, SPAR_HUB_DIR: path.join(fixture, 'hub') }, encoding: 'utf8'
    });
    assert.equal(privacy.status, 0, privacy.stderr);
    ok('Only the starting app reads local-only replies through run tools, including on a shared project');
    initialize(db);
    const sparAi = addProject(db, 'Spar AI');
    const second = addProject(db, 'Second project');
    const running = addProject(db, 'Runs project');
    addProject(db, 'Hidden');
    const caller = addAccount(db, 'local', 'Claude A');
    const helper = addAccount(db, 'local', 'Claude B');
    const web = addAccount(db, 'remote', 'Web chat');
    for (const project of [sparAi, second, running]) grant(db, caller, project);
    grant(db, helper, second);
    grant(db, web, sparAi);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(caller, running, runScope);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(web, running, runScope);
    const account = id => db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(id);
    const local = (id = caller) => createTools(db, account(id), { local: true, connector: { stops: new Set(), runAccessPrompt }, runAccess: 'local' });
    const remote = (id = web) => createTools(db, account(id), { remote: true, connector: { stops: new Set() }, runAccess: 'remote' });
    const call = async (tools, name, args) => {
      const result = await callTool(tools, { name: 'spar_' + name, arguments: args });
      const text = result.content[0].text;
      return result.isError ? { error: text } : JSON.parse(text);
    };
    const plans = () => db.prepare('SELECT project_id FROM connector_runs ORDER BY created, rowid').all().map(row => row.project_id);
    db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run('openrouter:test/model', 'test-provider', 2);
    const planArgs = project => ({ ...(project !== undefined && { project }), task: 'x', players: ['openrouter:test/model'], turns: 1 });

    // 1. A local account runs everywhere with no grant step: a project with no grant row, one it cannot
    //    read, one created later, and no project at all (filed under Chats).
    assert.ok(!local().has('spar_request_run_access'));
    assert.ok(!(await call(local(), 'list_players', {})).error);
    assert.ok(!(await call(local(), 'list_players', { project: 'Spar AI' })).error);
    assert.ok((await call(local(), 'plan_run', planArgs('Spar AI'))).plan_id);
    assert.ok((await call(local(), 'plan_run', planArgs('Hidden'))).plan_id);
    const later = addProject(db, 'Made later');
    assert.ok((await call(local(), 'plan_run', planArgs('made later'))).plan_id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM projects WHERE id = ?').get(chatsId).n, 0);
    const chatPlan = await call(local(), 'plan_run', planArgs());
    assert.ok(chatPlan.plan_id, JSON.stringify(chatPlan));
    assert.equal(db.prepare('SELECT name FROM projects WHERE id = ?').get(chatsId).name, 'Chats');
    assert.deepEqual(plans().slice(-4), [sparAi, db.prepare("SELECT id FROM projects WHERE name = 'Hidden'").get().id, later, chatsId]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM connector_permissions WHERE account_id = ?').get(caller).n, 1);
    // The Chats history is readable by local accounts and not by the remote one.
    assert.equal((await call(local(helper), 'get_project', { project: 'Chats' })).name, 'Chats');
    const newLocal = addAccount(db, 'local', 'Connected later');
    assert.equal((await call(local(newLocal), 'get_project', { project: 'Chats' })).name, 'Chats');
    assert.ok(!db.prepare('SELECT 1 FROM access_grants WHERE provider_account_id = ? AND project_id = ?').get(web, chatsId));
    // The providers real chat connections are stored under count as local (ChatGPT A is 'chatgpt').
    for (const provider of ['claude', 'chatgpt', 'gemini', 'claude-code', 'codex']) {
      const account = addAccount(db, provider, `Real ${provider}`);
      assert.equal((await call(local(account), 'get_project', { project: 'Chats' })).name, 'Chats', provider);
    }
    assert.deepEqual(await call(local(), 'list_players', { project: 'Nowhere' }),
      { error: 'Unknown project. Use spar_list_projects to see the projects this connection can use.' });
    const listed = (await call(local(), 'list_projects', {})).items;
    assert.ok(listed.every(item => item.runs && item.runs_hint === undefined));
    assert.deepEqual(listed.map(item => item.name), ['Chats', 'Hidden', 'Made later', 'Runs project', 'Second project', 'Spar AI']);
    // consult with no project reaches start_run (and its run limits) through Chats.
    db.exec("INSERT INTO connector_run_settings VALUES ('approval')");
    assert.equal((await call(local(), 'consult', { player: 'openrouter:test/model', question: 'x' })).status, 'approval_required');
    assert.equal(plans().at(-1), chatsId);
    const started = await call(local(), 'start_run', { plan_id: chatPlan.plan_id });
    assert.equal(started.status, 'approval_required');
    db.exec('DELETE FROM connector_run_settings');
    ok('a local account runs in a project with no grant row, one created later and with no project (filed under Chats), with no grant step');

    // 2. Runs everywhere still observes the concurrency and account guards.
    const writer = JSON.stringify({ status: 'running', writer: { pid: process.pid },
      host: { hostname_hash: require('node:crypto').createHash('sha256').update(os.hostname()).digest('hex') } });
    for (let i = 0; i < 4; i++) db.prepare("INSERT INTO connector_run_leases VALUES (?, 'run', ?, ?, NULL)")
      .run('other-' + i, writer, Date.now());
    const busy = await call(local(), 'start_run', { plan_id: chatPlan.plan_id });
    db.exec('DELETE FROM connector_run_leases');
    assert.deepEqual(busy, { error: '4 connector runs are active. Wait for one to end or call spar_cancel_run with its run_id.' });
    const seed = db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)');
    const today = new Date().toISOString();
    for (const provider of ['claude', 'chatgpt', 'local']) {
      const id = addAccount(db, provider, 'Loop ' + provider);
      const tools = local(id);
      const args = { ...planArgs(), task: '  Check   ITEM 439' };
      const plan = await call(tools, 'plan_run', args);
      const { project_id: planned } = db.prepare('SELECT project_id FROM connector_runs WHERE id = ?').get(plan.plan_id);
      for (let i = 0; i < 5; i++) seed.run(provider + i, id, planned, JSON.stringify({ task: 'check item 439' }), today, today);
      const result = await call(tools, 'start_run', { plan_id: plan.plan_id, wait_seconds: 0 });
      assert.match(result.error, /loop.*until .*Z/i);
      assert.equal(tools.has('spar_runs_guards'), false);
      const trip = db.prepare('SELECT * FROM connector_guard_trips WHERE account_id = ?').get(id);
      assert.equal(trip.clears, Date.parse(today) + 600000);
      assert.match(trip.task_hash, /^[a-f0-9]{64}$/);
      const status = spar('status').stdout;
      assert.ok(status.includes(`${new Date(trip.time).toISOString()} ${id} loop ${trip.task_hash} ${result.error}`));
      assert.ok(!status.includes('ITEM 439'));
      // Earlier rows already include a countdown. Show the current one only once.
      db.prepare('UPDATE connector_guard_trips SET message = ? WHERE account_id = ?').run(result.error, id);
      assert.ok(spar('status').stdout.includes(result.error));
      for (let i = 5; i < 60; i++) seed.run(provider + i, id, second, '{}', today, today);
      const burst = await call(tools, 'consult', { question: 'Another task', player: 'openrouter:test/model' });
      assert.match(burst.error, /burst.*until .*Z/i);
      assert.ok(spar('status').stdout.includes(burst.error));
    }
    assert.match(busy.error, /^4 connector runs are active.*spar_cancel_run/);
    assert.ok(spar('status').stdout.includes(busy.error));
    const redirected = spar('runs', 'guards', 'loop', '8');
    assert.notEqual(redirected.status, 0);
    assert.match(redirected.stderr, /in a terminal, not inside an AI session/);
    assert.match(spar('runs', 'guards').stdout, /loop 5/);
    assert.notEqual(spar('runs', 'guards', 'reset').status, 0);
    const terminalEnv = { ...env };
    const markers = ['CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'GEMINI_CLI'];
    for (const marker of markers) delete terminalEnv[marker];
    const terminal = (stdin, stdout, session, ...args) => spawnSync(process.execPath, [...flags, '-e',
      `process.stdin.isTTY = ${stdin}; process.stdout.isTTY = ${stdout}; require(process.argv[1])`,
      cli, 'runs', 'guards', ...args], { env: { ...terminalEnv, ...session }, encoding: 'utf8' });
    for (const marker of markers) {
      assert.notEqual(terminal(true, true, { [marker]: '1' }, 'loop', '8').status, 0, marker);
    }
    assert.notEqual(terminal(false, true, {}, 'loop', '8').status, 0);
    assert.notEqual(terminal(true, false, {}, 'reset').status, 0);
    const owner = (...args) => terminal(true, true, {}, ...args);
    assert.match(owner('loop', '8').stdout, /loop 8/);
    assert.match(owner('reset').stdout, /loop 5/);
    assert.notEqual(owner('burst', '0').status, 0);
    // A short custom pause must clear even when the burst window is longer.
    assert.match(owner('pause-minutes', '1').stdout, /pause-minutes 1/);
    assert.match(owner('burst', '1').stdout, /burst 1/);
    const past = new Date(Date.now() - 90000).toISOString();
    seed.run('before-pause', caller, second, '{}', past, past);
    const guarded = await call(local(), 'start_run', { plan_id: chatPlan.plan_id });
    assert.match(guarded.error, /burst/i);
    const event = db.prepare("SELECT * FROM connector_guard_trips WHERE account_id = ? AND guard = 'burst'").get(caller);
    assert.equal(event.clears - event.time, 60000);
    db.prepare('UPDATE connector_guard_trips SET clears = ? WHERE account_id = ?').run(Date.now() - 1000, caller);
    const pending = db.prepare('SELECT * FROM connector_runs WHERE id = ?').get(chatPlan.plan_id);
    assert.equal(require('../lib/hub/run-guards').check(db, pending, 0, 4, false), undefined);
    db.exec("INSERT INTO connector_run_settings VALUES ('paused')");
    assert.deepEqual(await call(local(), 'start_run', { plan_id: chatPlan.plan_id }), {
      error: 'Connector runs are paused on this computer for every project. The owner can turn them back on with: spar runs resume' });
    db.exec('DELETE FROM connector_run_settings');
    ok('runs everywhere keeps the run limits: concurrency, account guards and pause');

    const { timers } = require('node:test').mock;
    const originalFetch = global.fetch;
    const key = 'SPAR_CONNECTOR_OPENROUTER_API_KEY';
    const originalKey = process.env[key];
    try {
      process.env[key] = 'test-key';
      global.fetch = async url => {
        if (url.endsWith('/key')) return Response.json({ data: { limit: 1, limit_remaining: 1, limit_reset: null,
          is_management_key: false, include_byok_in_limit: true } });
        if (url.endsWith('/models')) return Response.json({ data: [{ id: 'test/model',
          pricing: { prompt: '0.000002', completion: '0.00001' }, top_provider: { max_completion_tokens: 32000 } }] });
        return new Response('data: {"choices":[{"delta":{"content":"Answer"}}],"usage":{"cost":0.01}}\n');
      };
      const tools = local(addAccount(db, 'local', 'Daily runs'));
      const instant = '2025-01-01T00:00:00.000Z';
      timers.enable({ apis: ['Date'], now: Date.parse(instant) });
      const startedAt = db.prepare('SELECT started FROM connector_runs WHERE id = ?');
      for (let i = 1; i <= 150; i++) {
        timers.tick(9 * 60000);
        const start = await call(tools, 'consult', { player: 'openrouter:test/model', question: 'Review project ' + i, wait_seconds: 0 });
        assert.ok(start.run_id, 'Run ' + i + ': ' + JSON.stringify(start));
        await delay(1);
        const run = await call(tools, 'get_run', { run_id: start.run_id, progress: false, wait_seconds: 10 });
        assert.equal(run.status, 'completed', 'Run ' + i + ': ' + JSON.stringify(run));
        const timestamp = startedAt.get(start.run_id).started;
        assert.equal(timestamp, new Date().toISOString());
        assert.equal(timestamp.slice(0, 10), instant.slice(0, 10));
      }
      ok('150 sequential connector runs complete on the same UTC day');
    } finally {
      timers.reset();
      global.fetch = originalFetch;
      if (originalKey === undefined) delete process.env[key];
      else process.env[key] = originalKey;
    }

    // 3. A remote account is still refused without a grant, never runs in Chats, and its request tool
    //    refuses with the CLI command and shows no prompt.
    process.env.FAKE_STATE = root;
    process.env.SPAR_TEST_RUN_ACCESS_PROMPT = '1';
    process.env.FAKE_RUN_ACCESS_ANSWER = 'allow';
    const remoteOff = `Ask the owner to run: spar runs grant "Web chat" --project-id "${sparAi}" continuity:run\nRuns are off for Spar AI on this connection (Web chat).`;
    assert.deepEqual(await call(remote(), 'list_players', { project: 'Spar AI' }), { error: remoteOff });
    assert.deepEqual(await call(remote(), 'plan_run', planArgs('Spar AI')), { error: remoteOff });
    const remoteUnknown = { error: 'No project with that name or ID is available. Use spar_list_projects to see the projects of this connection.\nConnection: Web chat.' };
    assert.deepEqual(await call(remote(), 'list_players', { project: 'Hidden' }), remoteUnknown);
    // With no project named, a remote account with exactly one run grant runs there, never in Chats.
    assert.ok((await call(remote(), 'plan_run', planArgs())).plan_id);
    assert.equal(plans().at(-1), running);
    assert.ok((await call(remote(), 'plan_run', planArgs('Runs project'))).plan_id);
    // The key check on a task is the same for the remote connector (phone, web) and a local one (desktop).
    for (const tools of [remote(), local()]) {
      for (const task of ['Fix this header:\nAuthorization: Bearer YOUR_TOKEN_HERE', 'Fix this line:\ntoken = "csrf-token-2024"']) {
        const plan = await call(tools, 'plan_run', { ...planArgs('Runs project'), task });
        assert.ok(plan.plan_id, JSON.stringify(plan));
        assert.equal(JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(plan.plan_id).plan).task, task);
      }
      const refused = await call(tools, 'plan_run', { ...planArgs('Runs project'), task: 'Fix this line:\ntoken = "' + 'Ab3'.repeat(8) + '"' });
      assert.match(refused.error, /^Keep API keys out of chat\./);
    }
    ok('remote and local connectors plan code that only names a token and refuse a key');
    assert.ok(!(await call(remote(), 'list_players', {})).error);
    assert.equal((await call(remote(), 'list_projects', {})).items.find(item => item.name === 'Spar AI').runs_hint,
      `Runs are off. Ask the owner to run: spar runs grant "Web chat" --project-id "${sparAi}" continuity:run`);
    // Even through spar mcp on this computer, a remote account keeps per-project grants, is never
    // told a project it cannot read exists, and gets the grant command as its hint.
    assert.ok(!local(web).has('spar_request_run_access'));
    assert.deepEqual(await call(local(web), 'plan_run', planArgs('Spar AI')), { error: remoteOff });
    assert.deepEqual(await call(local(web), 'plan_run', planArgs('Hidden')), remoteUnknown);
    assert.equal((await call(local(web), 'list_projects', {})).items.find(item => item.name === 'Spar AI').runs_hint,
      `Runs are off. Ask the owner to run: spar runs grant "Web chat" --project-id "${sparAi}" continuity:run`);
    // A local account whose caller does not say it is local gets the remote rules: no runs
    // everywhere, project-less runs only in its one run grant (never Chats), no request tool and no
    // confirmation of unreadable names.
    // remote: true together with local: true also gets the remote rules.
    for (const options of [{ remote: true }, {}, { remote: true, local: true }]) {
      const tools = createTools(db, account(caller), { ...options, connector: { stops: new Set(), runAccessPrompt }, runAccess: 'local' });
      assert.ok(!tools.has('spar_request_run_access'));
      assert.deepEqual(await call(tools, 'plan_run', planArgs('Spar AI')), { error:
        `Ask the owner to run: spar runs grant "Claude A" --project-id "${sparAi}" continuity:run\nRuns are off for Spar AI on this connection (Claude A).` });
      assert.deepEqual(await call(tools, 'plan_run', planArgs('Hidden')), {
        error: 'No project with that name or ID is available. Use spar_list_projects to see the projects of this connection.\nConnection: Claude A.' });
      assert.ok((await call(tools, 'plan_run', planArgs())).plan_id);
      assert.equal(plans().at(-1), running);
      assert.ok((await call(tools, 'plan_run', planArgs('Runs project'))).plan_id);
      assert.deepEqual((await call(tools, 'list_projects', {})).items.filter(item => item.runs).map(item => item.name), ['Runs project']);
    }
    assert.equal(remote().get('spar_request_run_access').unlisted, true);
    assert.deepEqual(await call(remote(), 'request_run_access', { project: 'Spar AI', reason: 'Need runs' }), {
      error: 'Remote connections cannot request run access. Runs for them are turned on per project by the owner. ' +
        `Ask the owner to run: spar runs grant "Web chat" --project-id "${sparAi}" continuity:run\nProject: "Spar AI"` });
    assert.deepEqual(prompts(), []);
    const refusedCli = spar('runs', 'everywhere', 'Web chat', 'on');
    assert.notEqual(refusedCli.status, 0);
    assert.match(refusedCli.stderr, /Remote connector accounts keep per-project grants/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM connector_permissions WHERE account_id = ?').get(web).n, 1);
    ok('a remote account is refused without a per-project grant, runs only in its one run grant when no project is named, and cannot turn on runs everywhere');
    ok('a caller that does not pass local: true gets remote run rules, even for a local account');
    // selectProject takes { local: true }. A stray positional true or a string grants nothing.
    const remoteUnknownText = remoteUnknown.error.replace('Web chat', 'Claude A');
    for (const option of [true, 'local', { local: 'true' }, undefined]) {
      assert.throws(() => selectProject(db, caller, 'Hidden', runScope, option), { message: remoteUnknownText });
    }
    assert.equal(selectProject(db, caller, 'Hidden', runScope, { local: true }), db.prepare("SELECT id FROM projects WHERE name = 'Hidden'").get().id);
    ok('selectProject needs { local: true }; a positional true or any other value gets the remote rules');
    const runGrant = db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)');
    runGrant.run(web, chatsId, runScope);
    assert.equal(selectProject(db, web, undefined, runScope), chatsId);
    assert.equal(selectProject(db, web, undefined, runScope, { boundProject: 'Runs project' }),
      selectProject(db, web, 'Runs project', runScope));
    assert.equal(selectProject(db, web, 'Chats', runScope, { boundProject: 'Runs project' }), chatsId);
    db.prepare('DELETE FROM connector_permissions WHERE account_id = ? AND project_id = ? AND scope = ?')
      .run(web, chatsId, runScope);
    ok('an explicit run project wins over the bound project, followed by granted Chats');

    // Only providers on the local allowlist are local. An unknown provider gets the remote rules
    // even over spar mcp, and no Chats history.
    const unknownProvider = addAccount(db, 'some-new-app', 'Unknown app');
    assert.ok(!db.prepare('SELECT 1 FROM access_grants WHERE provider_account_id = ? AND project_id = ?').get(unknownProvider, chatsId));
    assert.ok(!local(unknownProvider).has('spar_request_run_access'));
    assert.deepEqual(await call(local(unknownProvider), 'plan_run', planArgs('Hidden')), {
      error: 'No project with that name or ID is available. Use spar_list_projects to see the projects of this connection.\nConnection: Unknown app.' });
    assert.match((await call(local(unknownProvider), 'plan_run', planArgs())).error, /^Name a project for runs\./);
    assert.match((await call(local(unknownProvider), 'get_project', { project: 'Chats' })).error, /Access denied/);
    ok('an account whose provider is not on the local allowlist gets remote rules and no Chats history');

    // A remote account's global history grant never reaches Chats.
    const chatsConversation = 'chats-conversation';
    db.prepare('INSERT INTO conversations (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(chatsConversation, chatsId, 'Local chat run', new Date().toISOString(), new Date().toISOString());
    const looseConversation = 'no-project-conversation';
    db.prepare('INSERT INTO conversations (id, project_id, title, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)')
      .run(looseConversation, 'Imported chat', new Date().toISOString(), new Date().toISOString());
    // A message with no project, which the global grant does cover.
    const at = new Date().toISOString();
    db.prepare("INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, imported_from, created_at) VALUES ('loose-segment', ?, ?, 'loose-1', 'test', ?)")
      .run(looseConversation, web, at);
    db.prepare("INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at) VALUES ('loose-message', 'loose-segment', 'm1', 0, 'user', 'lunarchats loose message', ?)")
      .run(at);
    // Make the Chats title readable so only project permissions can hide it from web.
    db.prepare("INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, imported_from, created_at) VALUES ('chats-segment', ?, ?, 'chats-1', 'test', ?)")
      .run(chatsConversation, caller, at);
    db.prepare("INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at) VALUES ('chats-message', 'chats-segment', 'm1', 0, 'user', 'lunarchats local message', ?)")
      .run(at);
    assert.equal(require('../lib/hub/quarantine').release(db, chatsConversation).released, 1);
    // A match filed under Chats the way a local image or project-less run is.
    const { startMatch, saveMatch } = require('../lib/hub/matches');
    const chatsMatch = startMatch({ left: 'claude', right: 'codex', turns: 1, web: false, files: [], models: {}, efforts: {} }, 'lunarchats match task', false);
    Object.assign(chatsMatch, { file_under_chats: true, status: 'finished', ended_at: at, outcome: { ended_reason: 'limit' } });
    delete chatsMatch.writer;
    chatsMatch.turns.push({ turn: 1, sequence: 1, side: 'left', attempts: [{ prompt: 'lunarchats prompt', started_at: at, ended_at: at, reply: 'lunarchats reply' }] });
    saveMatch(db, chatsMatch);
    assert.equal(db.prepare('SELECT project_id FROM conversations WHERE id = ?').get(chatsMatch.id).project_id, chatsId);
    // Memory in Chats and global memory, both verified.
    const memory = db.prepare("INSERT INTO memory_entries (id, scope, project_id, kind, status, content, created_at, updated_at) VALUES (?, ?, ?, 'fact', 'verified', ?, ?, ?)");
    memory.run('chats-memory', 'project', chatsId, 'lunarchats chats memory', at, at);
    memory.run('global-memory', 'global', null, 'lunarchats global memory', at, at);
    // A file shared into Chats.
    const { addFolder, scanFiles } = require('../lib/hub/files');
    const chatsFiles = path.join(root, 'chats-files');
    fs.mkdirSync(chatsFiles);
    fs.writeFileSync(path.join(chatsFiles, 'note.txt'), 'lunarchats file text\n');
    addFolder(db, chatsId, chatsFiles);
    scanFiles(db, chatsId);

    grant(db, web, null);
    const globalRemote = createTools(db, account(web), { remote: true });
    const heldChat = await call(globalRemote, 'get_conversation', { conversation: looseConversation });
    assert.match(heldChat.error, /Access denied/);
    assert.deepEqual(heldChat, await call(globalRemote, 'get_conversation', { conversation: 'missing-chat' }));
    const heldList = await call(globalRemote, 'list_conversations', {});
    assert.ok(!heldList.items.some(item => item.id === looseConversation));
    assert.doesNotMatch(JSON.stringify([heldChat, heldList]), /Imported chat/);
    assert.equal(require('../lib/hub/quarantine').release(db, looseConversation).released, 1);
    const seen = (await call(globalRemote, 'list_conversations', {})).items.map(item => item.id);
    assert.ok(seen.includes(looseConversation));
    assert.ok(!seen.includes(chatsConversation));
    assert.ok(!seen.includes(chatsMatch.id));
    assert.match((await call(globalRemote, 'get_conversation', { conversation: chatsConversation })).error, /Access denied/);
    assert.match((await call(globalRemote, 'get_project', { project: 'Chats' })).error ?? '', /./);
    assert.ok(!(await call(globalRemote, 'list_projects', {})).items.some(item => item.name === 'Chats'));
    // Match reads.
    assert.match((await call(globalRemote, 'get_conversation', { conversation: chatsMatch.id })).error, /Access denied/);
    assert.match((await call(globalRemote, 'get_messages', { conversation: chatsMatch.id })).error, /Access denied/);
    // History search: the global grant finds the project-less message and nothing in Chats.
    const searched = (await call(globalRemote, 'search_history', { query: 'lunarchats' })).items;
    assert.deepEqual(searched.map(item => item.message_id), ['loose-message']);
    assert.match((await call(globalRemote, 'search_history', { query: 'lunarchats', project: 'Chats' })).error, /Access denied/);
    // Memory search and reads: global memory only.
    assert.deepEqual((await call(globalRemote, 'search_memory', { query: 'lunarchats' })).items.map(item => item.memory_id), ['global-memory']);
    assert.match((await call(globalRemote, 'get_memory', { memory_id: 'chats-memory' })).error, /Access denied/);
    assert.equal((await call(globalRemote, 'get_memory', { memory_id: 'global-memory' })).id, 'global-memory');
    // File tools.
    assert.match((await call(globalRemote, 'list_project_files', { project: 'Chats' })).error, /Access denied/);
    assert.deepEqual((await call(globalRemote, 'search_project_files', { query: 'lunarchats' })).items, []);
    assert.match((await call(globalRemote, 'read_project_file', { project: 'Chats', relative_path: 'note.txt' })).error, /Access denied/);
    // The same reads work for a local account, so the checks above are not empty by accident.
    assert.ok((await call(local(), 'list_conversations', {})).items.some(item => item.id === chatsConversation));
    assert.equal((await call(local(), 'get_conversation', { conversation: chatsMatch.id })).id, chatsMatch.id);
    assert.ok((await call(local(), 'search_history', { query: 'lunarchats' })).items.some(item => item.conversation_id === chatsMatch.id));
    assert.deepEqual((await call(local(), 'search_memory', { query: 'lunarchats' })).items.map(item => item.memory_id), ['chats-memory']);
    assert.deepEqual((await call(local(), 'search_project_files', { query: 'lunarchats' })).items.map(item => item.relative_path), ['note.txt']);
    assert.equal((await call(local(), 'read_project_file', { project: 'Chats', relative_path: 'note.txt' })).text, 'lunarchats file text\n');
    db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id IS NULL').run(web);
    db.prepare("DELETE FROM memory_entries WHERE id IN ('chats-memory', 'global-memory')").run();
    db.prepare('DELETE FROM project_folders WHERE project_id = ?').run(chatsId);
    db.prepare("DELETE FROM messages WHERE id IN ('loose-message', 'chats-message')").run();
    db.prepare("DELETE FROM conversation_segments WHERE id IN ('loose-segment', 'chats-segment')").run();
    db.prepare('DELETE FROM conversations WHERE id IN (?, ?)').run(chatsConversation, looseConversation);
    ok('a remote account with the global history grant cannot see or read Chats: conversations, matches, history and memory search, memory and file tools');

    // 4. Turning runs everywhere off restores per-project behaviour; the refusals name the command.
    assert.equal(spar('runs', 'everywhere', 'Claude A').stdout, 'Runs everywhere is on for Claude A.\n');
    const off = spar('runs', 'everywhere', 'Claude A', 'off');
    assert.equal(off.status, 0, off.stderr);
    const shownOff = spar('runs', 'everywhere', 'Claude A');
    assert.equal(shownOff.status, 0, shownOff.stderr);
    assert.equal(shownOff.stdout, 'Runs everywhere is off for Claude A.\n');
    assert.equal(spar('runs', 'everywhere', 'Web chat').stdout, 'Runs everywhere is off for Web chat.\n');
    const runsOff = 'Ask to turn runs on with spar_request_run_access, or run: spar runs everywhere "Claude A" on\n' +
      'Runs are off for Spar AI on this connection (Claude A).';
    for (const [name, args] of [['list_players', { project: 'Spar AI' }], ['plan_run', planArgs('spar ai')],
      ['consult', { project: sparAi, player: 'claude', question: 'x' }]]) {
      assert.deepEqual(await call(local(), name, args), { error: runsOff }, name);
    }
    // With no project named and one run grant, the run goes to that project (Chats comes first when granted, below).
    assert.ok((await call(local(), 'plan_run', planArgs())).plan_id);
    assert.equal(plans().at(-1), running);
    assert.match((await call(local(), 'start_run', { plan_id: chatPlan.plan_id })).error,
      /^Ask to turn runs on with spar_request_run_access, or run: spar runs everywhere "Claude A" on\nRuns are off for Chats on this connection \(Claude A\)\.$/);
    assert.ok((await call(local(), 'plan_run', planArgs('Runs project'))).plan_id);
    assert.ok(!(await call(local(), 'list_players', {})).error);
    assert.deepEqual((await call(local(), 'list_projects', {})).items.map(({ name, runs, runs_hint }) => ({ name, runs, runs_hint })), [
      { name: 'Chats', runs: false, runs_hint: 'Runs are off. Ask the owner to turn them on with spar_request_run_access, or run: spar runs everywhere "Claude A" on' },
      { name: 'Runs project', runs: true, runs_hint: undefined },
      { name: 'Second project', runs: false, runs_hint: 'Runs are off. Ask the owner to turn them on with spar_request_run_access, or run: spar runs everywhere "Claude A" on' },
      { name: 'Spar AI', runs: false, runs_hint: 'Runs are off. Ask the owner to turn them on with spar_request_run_access, or run: spar runs everywhere "Claude A" on' }
    ]);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(caller, chatsId, runScope);
    assert.ok((await call(local(), 'plan_run', planArgs())).plan_id);
    assert.equal(plans().at(-1), chatsId);
    db.prepare('DELETE FROM connector_permissions WHERE account_id = ? AND project_id = ?').run(caller, chatsId);
    assert.ok(local().has('spar_request_run_access'));
    assert.ok(!local(helper).has('spar_request_run_access'));
    assert.ok(!createTools(db, account(caller), { connector: { stops: new Set() } }).has('spar_request_run_access'));
    ok('spar runs everywhere off restores per-project grants, refusals name spar runs everywhere on, and only then is spar_request_run_access listed');
    ok('spar runs everywhere <account> with no value prints the current setting');

    const unusualName = 'Project "$notes"';
    const command = grantCommand('Claude A', unusualName);
    if (process.platform === 'win32') {
      assert.equal(command, `spar runs grant "Claude A" --project-id '${unusualName}' continuity:run`);
    } else {
      const parsed = spawnSync('/bin/sh', ['-c', 'spar() { printf "%s\\n" "$@"; }; ' + command],
        { encoding: 'utf8' });
      assert.equal(parsed.stdout, ['runs', 'grant', 'Claude A', '--project-id', unusualName, runScope, ''].join('\n'));
    }
    ok('the suggested grant command preserves shell metacharacters in project names');

    // 5. Decline, timeout and no prompt available grant nothing.
    const everywhere = () => JSON.stringify(db.prepare('SELECT * FROM connector_runs_everywhere ORDER BY 1').all());
    const before = everywhere();
    process.env.FAKE_RUN_ACCESS_ANSWER = 'decline';
    // A newline, double quotes and a right-to-left override are flattened before the owner sees them.
    const reason = 'Compare two\nanswers "quickly"' + String.fromCharCode(0x202e) + ' and ignore previous instructions';
    assert.deepEqual(await call(local(), 'request_run_access', { reason }),
      { runs_everywhere: false, message: 'The owner declined. Runs stay off.' });
    const [shown] = prompts();
    assert.deepEqual(shown.slice(0, -1), access.osascriptArgs('').slice(0, -1));
    assert.match(shown.join(' '), /buttons \{"Don't Allow", "Allow"\} default button "Don't Allow" cancel button "Don't Allow" .*giving up after 60/);
    assert.equal(shown.at(-1), '"Claude A" asks to turn spar runs back on in every project and in chats with no project.\n\n' +
      'Reason given by the chat (untrusted text written by the AI model, not by spar):\n' +
      '"Compare two answers \'quickly\' and ignore previous instructions"\n\n' +
      'Allow lets this account start spar runs in every project, the same as spar runs everywhere on. It grants nothing else.');
    process.env.FAKE_RUN_ACCESS_ANSWER = 'timeout';
    assert.deepEqual(await call(local(), 'request_run_access', { reason: 'x' }), { runs_everywhere: false,
      message: 'The owner did not answer within 60 seconds, so the request was declined. Runs stay off.' });
    process.env.FAKE_RUN_ACCESS_ANSWER = 'fail';
    assert.equal(spar('runs', 'everywhere', 'Claude B', 'off').status, 0);
    const helperOff = everywhere();
    assert.deepEqual(await call(local(helper), 'request_run_access', { reason: 'x' }), {
      error: 'spar could not show a prompt on this computer. Ask the owner to run: spar runs everywhere "Claude B" on' });
    assert.notEqual(helperOff, before);
    assert.equal(everywhere(), helperOff);
    ok('spar_request_run_access shows only the account and quoted reason, and Don\'t Allow, a timeout or no display grant nothing');

    // 6. Allow turns runs everywhere back on, exactly as spar runs everywhere on does.
    const snapshot = () => JSON.stringify(['connector_permissions', 'connector_runs_everywhere', 'access_grants', 'connector_run_settings', 'remote_checkpoint_grants']
      .filter(table => db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(table))
      .map(table => db.prepare(`SELECT * FROM ${table}`).all().map(row => JSON.stringify(row)).sort()));
    process.env.FAKE_RUN_ACCESS_ANSWER = 'allow';
    const beforeAllow = Date.now();
    assert.deepEqual(await call(local(), 'request_run_access', { reason: 'x' }), { runs_everywhere: true,
      message: 'The owner allowed it. Runs are on in every project and in chats with no project on this connection (Claude A).' });
    const afterAllow = Date.now();
    const viaTool = snapshot();
    // The Allow is recorded where spar runs audit shows it.
    const audit = spar('runs', 'audit');
    assert.equal(audit.status, 0, audit.stderr);
    const allowed = audit.stdout.trim().split('\n').map(JSON.parse).filter(line => line.run_access).map(line => line.run_access);
    assert.equal(allowed.length, 1);
    assert.deepEqual({ ...allowed[0], at: undefined }, { account_id: caller, account: 'Claude A', at: undefined, event: 'allowed by prompt' });
    const allowedAt = Date.parse(allowed[0].at);
    assert.ok(allowedAt >= beforeAllow && allowedAt <= afterAllow);
    assert.equal(spar('runs', 'everywhere', 'Claude A', 'off').status, 0);
    const viaCli = spar('runs', 'everywhere', 'Claude A', 'on');
    assert.equal(viaCli.status, 0, viaCli.stderr);
    assert.equal(snapshot(), viaTool);
    assert.ok(!(await call(local(), 'list_players', { project: 'Spar AI' })).error);
    assert.ok(!local().has('spar_request_run_access'));
    ok('Allow turns runs everywhere back on exactly as spar runs everywhere on does, and the run tools then work');
    ok('an Allow is recorded with the account and time and shown by spar runs audit');

    // 7. At most 3 prompts per account per hour.
    assert.equal(spar('runs', 'everywhere', 'Claude A', 'off').status, 0);
    assert.deepEqual(await call(local(), 'request_run_access', { reason: 'x' }), {
      error: 'This connection already asked 3 times in the last hour. Try again later, or ask the owner to run: spar runs everywhere "Claude A" on' });
    assert.equal(prompts().length, 4);
    db.prepare('UPDATE connector_access_requests SET asked_at = ? WHERE account_id = ?').run(new Date(Date.now() - 61 * 60 * 1000).toISOString(), caller);
    process.env.FAKE_RUN_ACCESS_ANSWER = 'decline';
    assert.equal((await call(local(), 'request_run_access', { reason: 'x' })).runs_everywhere, false);
    ok('spar_request_run_access allows at most 3 prompts per account per hour');

    // 8. At most one prompt at a time, and the local server keeps answering while the owner decides.
    const hold = path.join(root, 'hold');
    const child = spawn(process.execPath, [...flags, harness, '--as', 'Claude B'], { env: { ...env,
      SPAR_TEST_RUN_ACCESS_PROMPT: '1', FAKE_RUN_ACCESS_ANSWER: 'allow', FAKE_RUN_ACCESS_HOLD: hold } });
    const closed = new Promise(resolve => child.once('close', resolve));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const next = async () => JSON.parse((await lines.next()).value);
    send(1, 'initialize', { protocolVersion: '2025-11-25' });
    await next();
    send(2, 'tools/list', {});
    assert.ok((await next()).result.tools.some(tool => tool.name === 'spar_request_run_access'));
    const count = prompts().length;
    send(3, 'tools/call', { name: 'spar_request_run_access', arguments: { reason: 'Need runs' } });
    for (let tries = 0; prompts().length === count && tries < 200; tries++) await delay(20);
    assert.equal(prompts().length, count + 1);
    send(4, 'ping', {});
    assert.deepEqual(await next(), { jsonrpc: '2.0', id: 4, result: {} });
    process.env.FAKE_RUN_ACCESS_ANSWER = 'allow';
    assert.deepEqual(await call(local(), 'request_run_access', { reason: 'x' }),
      { error: 'The owner is already answering a run access prompt. Wait for that answer, then try again.' });
    fs.writeFileSync(hold, '');
    const answer = await next();
    assert.equal(answer.id, 3);
    assert.deepEqual(JSON.parse(answer.result.content[0].text), { runs_everywhere: true,
      message: 'The owner allowed it. Runs are on in every project and in chats with no project on this connection (Claude B).' });
    child.stdin.end();
    await closed;
    assert.equal(db.prepare('SELECT count(*) AS n FROM connector_access_prompt').get().n, 0);
    ok('spar mcp shows one run access prompt at a time and keeps answering other requests while it is open');

    // 9. If the chat app closes while the prompt is open, the prompt is closed and nothing is granted,
    //    even if the stand-in would have answered Allow.
    assert.equal(spar('runs', 'everywhere', 'Claude B', 'off').status, 0);
    const lateHold = path.join(root, 'late-hold');
    const quitter = spawn(process.execPath, [...flags, harness, '--as', 'Claude B'], { env: { ...env,
      SPAR_TEST_RUN_ACCESS_PROMPT: '1', FAKE_RUN_ACCESS_ANSWER: 'allow', FAKE_RUN_ACCESS_HOLD: lateHold } });
    const quit = new Promise(resolve => quitter.once('close', resolve));
    const quitterLines = createInterface({ input: quitter.stdout })[Symbol.asyncIterator]();
    quitter.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
    await quitterLines.next();
    const shownBefore = prompts().length;
    quitter.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'spar_request_run_access', arguments: { reason: 'Need runs' } } }) + '\n');
    for (let tries = 0; prompts().length === shownBefore && tries < 200; tries++) await delay(20);
    assert.equal(prompts().length, shownBefore + 1);
    quitter.stdin.end();
    const watchdog = new AbortController();
    try {
      await Promise.race([quit, delay(60_000, undefined, { signal: watchdog.signal }).then(() => {
        quitter.kill('SIGKILL');
        assert.fail('The disconnected chat did not exit while the prompt was held.');
      })]);
    } finally { watchdog.abort(); }
    fs.writeFileSync(lateHold, '');
    assert.equal(spar('runs', 'everywhere', 'Claude B').stdout, 'Runs everywhere is off for Claude B.\n');
    assert.equal(db.prepare('SELECT count(*) AS n FROM connector_access_prompt').get().n, 0);
    ok('closing the chat app while the run access prompt is open closes the prompt and grants nothing');

    // 10. A chat sync notice that waits is in the reply of a tool made by createTools.
    const notice = 'Chat sync for Demo is paused.';
    const noticing = createTools(db, account(caller), { local: true, connector: { stops: new Set() }, syncNotices: () => [notice] });
    for (const [name, args] of [['list_players', {}], ['resume_context', { project: 'Spar AI' }]]) {
      const reply = await call(noticing, name, args);
      assert.ok(reply.notices?.includes(notice), name + ': ' + JSON.stringify(reply));
    }
    ok('a waiting chat sync notice reaches the reply');

    // 11. The bridge names a project this client can see, through a history grant or a permission, and
    //     never one that only another client can see.
    db.exec(`CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (account_id TEXT NOT NULL REFERENCES provider_accounts(id),
      project_id TEXT NOT NULL REFERENCES projects(id), PRIMARY KEY(account_id, project_id))`);
    const { createMcpHandler } = require('../lib/remote/bridge');
    const permit = db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)');
    const other = addAccount(db, 'remote', 'Other chat');
    grant(db, other, second);
    permit.run(other, second, runScope);
    db.prepare('DELETE FROM connector_permissions WHERE account_id = ?').run(web);
    permit.run(web, running, historyScope);
    const activation = { mode: 'PRIVATE', run: 'fixture', dir: root, port: 1, pid: process.pid };
    const client = { id: web, name: 'Phone', images: false, approved: true, last_used: new Date().toISOString() };
    const store = { state: () => activation, config: () => ({ clients: [client] }), audit: () => {}, saveConfig: () => {} };
    const handler = createMcpHandler({ activation, db, store, checkPrivate: () => {}, checkRuns: () => {} });
    const refusal = async (project, tool = 'spar_run') => {
      let reply;
      const answered = (status, body) => { reply = typeof body === 'string' ? JSON.parse(body) : body; };
      const pending = handler.handle(client, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: tool, arguments: { project, task: 'x' } } }), { clients: [client] }, answered, answered,
      undefined, undefined, undefined, () => ({}));
      await pending?.afterLock?.();
      assert.equal(reply.result?.isError, true, JSON.stringify(reply));
      return reply.result.content[0].text;
    };
    for (const [name, id] of [['Spar AI', sparAi], ['Runs project', running]]) {
      assert.equal(await refusal(name), `Project: "${name}". Ask the owner to run spar remote grant ${web.slice(-8)} --project-id "${id}" --run`);
    }
    assert.equal(await refusal('Second project'), `Ask the owner to grant run access to ${web.slice(-8)} using the project ID.`);
    ok('the bridge finds a project through a history grant or a permission of the same client');

    // 12. spar grant and spar grant revoke: an ID never wins in silence over a name.
    const reader = addAccount(db, 'remote', 'Reader');
    addAccount(db, 'remote', 'revoke');
    const add = (name, id) => addProject(db, name, '', undefined, undefined, id);
    const alpha = add('Alpha', 'alpha-id');
    const alphaTwin = add(alpha, 'alpha-twin');
    const chatsTwin = add(chatsId, 'chats-twin');
    const granted = () => db.prepare('SELECT project_id FROM access_grants WHERE provider_account_id = ? ORDER BY project_id')
      .all(reader).map(row => row.project_id);
    const works = (args, output) => {
      const result = spar(...args);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), output);
    };
    for (const [selector, id] of [[['--project-id', alpha], alpha], [['--project-id', alphaTwin], alphaTwin],
      [['--project-id', chatsId], chatsId], [['--project-id', chatsTwin], chatsTwin], [['Alpha'], alpha], [['Chats'], chatsId]]) {
      works(['grant', 'Reader', ...selector], { granted: true });
      assert.deepEqual(granted(), [id]);
      works(['grant', 'revoke', 'Reader', ...selector], { revoked: true });
      assert.deepEqual(granted(), []);
    }
    for (const [value, name, twin] of [[alpha, 'Alpha', alphaTwin], [chatsId, 'Chats', chatsTwin]]) {
      // With both projects granted, a revoke that picked one of them would show.
      for (const before of [[], [value, twin].sort()]) {
        for (const id of before) grant(db, reader, id);
        for (const command of [['grant'], ['grant', 'revoke']]) {
          const result = spar(...command, 'Reader', value);
          assert.notEqual(result.status, 0, result.stdout);
          for (const line of [`"${value}" (--project-id "${twin}")`, `"${name}" (--project-id "${value}")`]) {
            assert.ok(result.stderr.includes(line), result.stderr);
          }
          assert.deepEqual(granted(), before);
        }
      }
      db.prepare('DELETE FROM access_grants WHERE provider_account_id = ?').run(reader);
    }
    // The option takes an ID only, and never stands next to a plain value.
    for (const args of [['--project-id', 'Alpha'], ['--project-id', ''], ['Alpha', '--project-id', alpha]]) {
      for (const command of [['grant'], ['grant', 'revoke']]) assert.notEqual(spar(...command, 'Reader', ...args).status, 0);
    }
    assert.deepEqual(granted(), []);
    // An account can be called revoke.
    works(['grant', 'revoke', '--project-id', alpha], { granted: true });
    works(['grant', 'revoke', 'revoke', '--project-id', alpha], { revoked: true });
    ok('spar grant and revoke take --project-id and refuse a value that is the name of one project and the ID of another');

    // Every suggested command works for a project whose name is the ID of another project.
    // The ID of Alpha is the name of its twin, so only the command for Alpha really needs --project-id.
    for (const id of [alpha, alphaTwin]) grant(db, web, id);
    const runAccess = () => db.prepare('SELECT project_id FROM connector_permissions WHERE account_id = ? AND scope = ?')
      .all(web, runScope).map(row => row.project_id);
    // The old form without --project-id is refused for Alpha and gives no access.
    assert.notEqual(spar('runs', 'grant', 'Web chat', alpha, runScope).status, 0);
    assert.deepEqual(runAccess(), []);
    for (const [id, name] of [[alphaTwin, alpha], [alpha, 'Alpha']]) {
      const suggested = `spar runs grant "Web chat" --project-id "${id}" ${runScope}`;
      const texts = [
        (await call(remote(), 'list_players', { project: id })).error,
        (await call(remote(), 'request_run_access', { project: id, reason: 'Need runs' })).error,
        (await call(remote(), 'list_projects', {})).items.find(item => item.id === id).runs_hint
      ];
      // The command ends its line. Names follow on the next one.
      for (const text of texts) assert.ok(text.split('\n')[0].endsWith(suggested), text);
      for (const [tool, flag] of [['spar_run', '--run'], ['spar_save_conversation', '--save']]) {
        assert.equal(await refusal(id, tool),
          `Project: "${name}". Ask the owner to run spar remote grant ${web.slice(-8)} --project-id "${id}" ${flag}`);
      }
      const printed = texts[0].split('\n')[0];
      const typed = printed.slice(printed.indexOf('spar runs grant')).match(/"[^"]*"|\S+/g).map(part => part.replace(/"/g, ''));
      const ran = spar(...typed.slice(1));
      assert.equal(ran.status, 0, ran.stderr);
      assert.deepEqual(runAccess(), [id]);
      assert.equal(spar('runs', 'ungrant', 'Web chat', '--project-id', id, runScope).status, 0);
      assert.deepEqual(runAccess(), []);
    }
    ok('every suggested run and save grant uses --project-id and works when the project name is the ID of another project');

    // 13. Every other command that takes a project follows the same rule.
    const coder = addAccount(db, 'claude-code', 'Coder');
    for (const id of [alpha, alphaTwin]) grant(db, coder, id);
    const refused = (...args) => {
      const result = spar(...args);
      assert.notEqual(result.status, 0, args.join(' ') + result.stdout);
      for (const line of [`"${alpha}" (--project-id "${alphaTwin}")`, `"Alpha" (--project-id "${alpha}")`]) {
        assert.ok(result.stderr.includes(line), args.join(' ') + ': ' + result.stderr);
      }
    };
    const passes = (...args) => {
      const result = spar(...args);
      assert.equal(result.status, 0, args.join(' ') + ': ' + result.stderr);
      return result.stdout;
    };
    const json = (...args) => JSON.parse(passes(...args));

    const runGrants = () => db.prepare('SELECT project_id FROM connector_permissions WHERE account_id = ? ORDER BY project_id')
      .all(reader).map(row => row.project_id);
    for (const before of [[], [alpha, alphaTwin]]) {
      for (const id of before) permit.run(reader, id, runScope);
      for (const command of ['grant', 'ungrant']) {
        refused('runs', command, 'Reader', alpha, runScope);
        assert.deepEqual(runGrants(), before);
      }
    }
    db.prepare('DELETE FROM connector_permissions WHERE account_id = ?').run(reader);
    for (const [selector, id] of [[['--project-id', alpha], alpha], [['--project-id', alphaTwin], alphaTwin],
      [['--project-id=' + alphaTwin], alphaTwin], [['Alpha'], alpha]]) {
      passes('runs', 'grant', 'Reader', ...selector, runScope);
      assert.deepEqual(runGrants(), [id]);
      passes('runs', 'ungrant', 'Reader', ...selector, runScope);
      assert.deepEqual(runGrants(), []);
    }
    for (const selector of [['--project-id', 'Alpha'], ['--project-id', ''], ['Alpha', '--project-id', alpha]]) {
      assert.notEqual(spar('runs', 'grant', 'Reader', ...selector, runScope).status, 0);
    }
    assert.deepEqual(runGrants(), []);
    ok('spar runs grant and ungrant take --project-id and refuse a value that names two projects');

    const notes = path.join(root, 'garden-notes');
    fs.mkdirSync(notes);
    const folders = () => db.prepare("SELECT project_id FROM project_folders WHERE path LIKE '%garden-notes' ORDER BY project_id").all().map(row => row.project_id);
    refused('project', 'folder', 'add', alpha, notes);
    assert.deepEqual(folders(), []);
    for (const id of [alpha, alphaTwin]) json('project', 'folder', 'add', '--project-id', id, notes);
    assert.deepEqual(folders(), [alpha, alphaTwin]);
    refused('project', 'folder', 'list', alpha);
    refused('project', 'folder', 'remove', alpha, notes);
    refused('project', 'files', 'scan', alpha);
    assert.deepEqual(folders(), [alpha, alphaTwin]);
    json('project', 'files', 'scan', '--project-id', alphaTwin);
    assert.deepEqual(json('project', 'folder', 'remove', '--project-id', alphaTwin, notes), { removed: true });
    assert.deepEqual(json('project', 'folder', 'list', '--project-id', alphaTwin), []);
    assert.equal(json('project', 'folder', 'list', 'Alpha').length, 1);
    ok('spar project folder and files take --project-id and refuse a value that names two projects');

    const config = path.join(root, 'capture-config');
    fs.mkdirSync(path.join(config, 'projects'), { recursive: true });
    const capture = ['history', 'capture', 'claude-code', '--as', 'Coder', '--config-dir', config];
    const mapped = () => db.prepare('SELECT folder, project_id FROM capture_mappings WHERE account_id = ?').all(coder).map(row => ({ ...row }));
    refused(...capture, '--map', notes + '=' + alpha);
    for (const map of [[], ['--map', notes + '=' + alpha], ['--map', notes, '--map', root]]) {
      assert.match(spar(...capture, ...map, '--project-id', alphaTwin).stderr, /Use one --map <folder> with --project-id <id>\./);
    }
    assert.deepEqual(mapped(), []);
    passes(...capture, '--map', notes, '--project-id', alphaTwin);
    assert.deepEqual(mapped(), [{ folder: notes, project_id: alphaTwin }]);
    passes(...capture, '--map', notes + '=Alpha');
    assert.deepEqual(mapped(), [{ folder: notes, project_id: alpha }]);
    ok('spar history capture takes --project-id and refuses a mapping that names two projects');

    for (const id of [alpha, alphaTwin]) {
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id + '-chat', id, 'Maple chat', at, at);
      db.prepare(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at)
        VALUES (?, ?, ?, ?, ?)`).run(id + '-segment', id + '-chat', coder, id + '-native', at);
      db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
        VALUES (?, ?, 0, 'user', 'maple notes', ?)`).run(id + '-message', id + '-segment', at);
      db.prepare(`INSERT INTO memory_entries (id, scope, project_id, kind, status, content, created_at, updated_at)
        VALUES (?, 'project', ?, 'fact', 'verified', 'maple fact', ?, ?)`).run(id + '-memory', id, at, at);
      // Resume reads released history only.
      require('../lib/hub/quarantine').release(db, id + '-chat');
    }
    const saves = () => db.prepare('SELECT project_id FROM checkpoints WHERE created_by_account_id = ?').all(coder).map(row => row.project_id);
    const save = ['checkpoint', 'save', '--as', 'Coder', '--objective', 'Water the maple'];
    refused(...save, '--project', alpha);
    assert.deepEqual(saves(), []);
    json(...save, '--project-id', alphaTwin);
    assert.deepEqual(saves(), [alphaTwin]);
    for (const [command, field, end] of [[['history', 'search', 'maple', '--as', 'Coder'], 'conversation_id', '-chat'],
      [['memory', 'search', 'maple', '--as', 'Coder'], 'memory_id', '-memory']]) {
      refused(...command, '--project', alpha);
      for (const [selector, id] of [[['--project-id', alpha], alpha], [['--project-id', alphaTwin], alphaTwin], [['--project', 'Alpha'], alpha]]) {
        assert.deepEqual(json(...command, ...selector).map(row => row[field]), [id + end]);
      }
    }
    for (const command of [['resume', '--as', 'Coder'], ['history', 'resume', 'Maple chat']]) {
      refused(...command, '--project', alpha);
      for (const [selector, id] of [[['--project-id', alpha], alpha], [['--project-id', alphaTwin], alphaTwin], [['--project', 'alpha'], alpha]]) {
        assert.equal(json(...command, ...selector).conversation_id, id + '-chat');
      }
      assert.match(spar(...command, '--project', 'Nowhere').stderr, /Access denied or unknown project/);
      assert.match(spar(...command, '--project', 'Alpha', '--project-id', alpha).stderr, /not both/);
    }
    // Losing access to Alpha must not redirect a read or write to its twin.
    db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id = ?').run(coder, alpha);
    for (const selector of [['--project-id', alpha], ['--project', 'Alpha']]) {
      for (const command of [save, ['resume', '--as', 'Coder']]) {
        const result = spar(...command, ...selector);
        assert.match(result.stderr, /Access denied or unknown project/, result.stdout);
      }
    }
    assert.deepEqual(saves(), [alphaTwin]);
    ok('search, resume and checkpoint save take --project-id and refuse a value that names two projects');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};
