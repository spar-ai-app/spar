'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const key = 'fixture-gemini-key-never-print';
const model = 'gemini-2.5-flash-lite';
const selector = 'gemini:' + model;
const endpoint = 'SPAR_TEST_GEMINI_BASE_URL';
const data = event => 'data: ' + JSON.stringify(event) + '\r\n\r\n';
const content = { parts: [{ text: '回答😀' }] };
const textEvent = data({ candidates: [{ content, finishReason: 'STOP' }] });
const unfinishedEvent = data({ candidates: [{ content }] });
const usageEvent = (output = 10, thoughts = 2) =>
  data({ usageMetadata: { promptTokenCount: 20, candidatesTokenCount: output, thoughtsTokenCount: thoughts } });
const response = () => new Response(textEvent + usageEvent());

async function fixture() {
  const keys = require('../lib/api-keys');
  const budget = require('../lib/anthropic-budget');
  const gemini = require('../lib/gemini-api');
  const { SYSTEM } = require('../lib/openrouter');
  const { player } = require('../lib/players');
  const { agentEnv, geminiEnv } = require('../lib/run');
  const id = selector + '@lab';
  const expiry = new Date(Date.now() + 2 * 3600000).toISOString();
  const reservation = (1048576 * 100 + 65536 * 400) / 1e9;
  const actual = (20 * 100 + 12 * 400) / 1e9;
  assert.equal(player('gemini').bin, 'agy');
  assert.match(require('../lib/hub/run-players').budgetStatus(selector).reason, /No Gemini API key/);
  assert.equal(fs.existsSync(path.join(os.homedir(), '.spar', 'api-keys')), false);
  assert.deepEqual(agentEnv(true, null, {}, false, { source: { GeMINI_API_KEY: key, GOOGLE_API_KEY: key } }), {});
  const shellKeys = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GeMiNi_Api_Key', 'GoOgLe_Api_Key'];
  for (const name of shellKeys) {
    process.env[name] = key;
    for (const [connector, top] of [[false, null], [false, process.cwd()], [true, null]]) {
      assert.equal(Object.hasOwn(geminiEnv(connector, top), name), false, name);
    }
    delete process.env[name];
  }
  process.env.GEMINI_API_KEY = key;
  process.env.GOOGLE_API_KEY = key;
  global.fetch = async () => assert.fail('a missing key must never send');
  await assert.rejects(player(selector).play({ prompt: 'Question' }), /No Gemini API key/);
  keys.add('gemini', 'lab', key);
  const paths = keys.budgetPaths('gemini', 'lab');
  const configure = until => budget.configure(['--cap', '3', '--until', until], () => {}, paths);
  const ledger = () => JSON.parse(fs.readFileSync(paths.file, 'utf8'));
  const spent = () => Math.round(ledger().spent_usd * 1e9);
  const debit = Math.round(reservation * 1e9);
  configure(new Date(Date.now() + 5399000).toISOString());
  await assert.rejects(player(id).play({ prompt: 'Question' }), /less than 5400 seconds/);
  configure(expiry);

  global.fetch = async (url, options) => {
    assert.equal(ledger().spent_usd, reservation);
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:streamGenerateContent?alt=sse');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(options.headers, { 'x-goog-api-key': key, 'content-type': 'application/json' });
    assert.equal(options.body, '{"systemInstruction":{"parts":[{"text":' + JSON.stringify(SYSTEM) +
      '}]},"contents":[{"role":"user","parts":[{"text":"Question"}]}],"generationConfig":{"candidateCount":1,"maxOutputTokens":65536,"thinkingConfig":{"thinkingBudget":0}}}');
    const bytes = Buffer.from(textEvent + usageEvent());
    return new Response(new ReadableStream({ start(stream) {
      for (const byte of bytes) stream.enqueue(Uint8Array.of(byte));
      stream.close();
    } }));
  };
  assert.equal(gemini.adapter.catalog.priceRevision, '2026-12-13 ai.google.dev pricing');
  const first = await player(id).play({ prompt: 'Question', web: true, effort: 'max' });
  assert.equal(first.text, '回答😀');
  assert.equal(first.cost, actual);
  assert.equal(ledger().spent_usd, actual);

  process.env[endpoint] = 'http://localhost:1234';
  await assert.rejects(player(id).play({ prompt: 'Question' }), /injected key reader/);
  const injected = gemini.makePlayer(model, { keyReader: () => key, paths, fetch: async url => {
    assert.equal(url, 'http://localhost:1234/v1beta/models/gemini-2.5-flash-lite:streamGenerateContent?alt=sse');
    return new Response(textEvent + data({ usageMetadata: {
      promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30,
    } }));
  } });
  assert.equal((await injected.play({ prompt: 'Question' })).cost, 0.000006);
  process.env[endpoint] = 'http://localhost.example:1234';
  await assert.rejects(injected.play({ prompt: 'Question' }), /HTTP on localhost/);
  delete process.env[endpoint];

  for (const body of [
    textEvent,
    unfinishedEvent + usageEvent(5) + usageEvent(),
    textEvent + data({ usageMetadata: { promptTokenCount: 20 } }),
    textEvent + data({ usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 } }),
    textEvent + usageEvent().trimEnd(),
    textEvent + usageEvent() + data({ error: { message: key } }),
    textEvent + usageEvent() + data({ candidates: [] }),
  ]) {
    const before = spent();
    global.fetch = async () => new Response(body);
    const result = await player(id).play({ prompt: 'Question' });
    assert.match(result.warnings?.join(' ') ?? '', /reserved, final usage unavailable/);
    assert.equal(spent(), before + debit);
  }

  for (const code of [201, 302, 429, 503]) {
    let sends = 0;
    const before = spent();
    global.fetch = async () => {
      sends++;
      return new Response(key, { status: code });
    };
    await assert.rejects(player(id).play({ prompt: 'Question' }), error =>
      !error.message.includes(key) && /reserved, final usage unavailable/.test(error.message));
    assert.equal(spent(), before + debit);
    assert.equal(sends, 1);
  }

  for (const failure of ['disconnect', 'abort', 'timeout']) {
    const before = spent();
    const controller = new AbortController();
    const originalTimer = global.setTimeout;
    let expire;
    if (failure === 'timeout') global.setTimeout = (fn, ms, ...args) => {
      if (ms === budget.requestTimeout) expire = fn;
      return originalTimer(fn, ms, ...args);
    };
    let chunks = 0;
    let stream;
    global.fetch = async () => new Response(new ReadableStream({ start(body) {
      stream = body;
      body.enqueue(Buffer.from(textEvent + usageEvent()));
    } }));
    try {
      const pending = player(id).play({ prompt: 'Question', signal: controller.signal, onOutput: () => {
        if (++chunks !== 2) return;
        queueMicrotask(() => {
          if (failure === 'abort') controller.abort();
          if (failure === 'timeout') expire();
          stream.error(new Error('Fixture connection closed'));
        });
      } });
      if (failure === 'abort') await assert.rejects(pending, /reserved, final usage unavailable/);
      else assert.match((await pending).warnings.join(' '), /reserved, final usage unavailable/);
      assert.equal(spent(), before + debit);
    } finally { global.setTimeout = originalTimer; }
  }

  global.fetch = async () => new Response(unfinishedEvent);
  const dropped = await player(id).play({ prompt: 'Question' });
  assert.match(dropped.warnings.join(' '), /stopped before finishing/);

  // A timeout before the finish reason is reported, and the fragment is not returned.
  for (const [delay, reason] of [[budget.requestTimeout, /request timed out/], [120_000, /stopped sending data/]]) {
    const originalTimer = global.setTimeout;
    let expire, stream, chunks = 0;
    global.setTimeout = (fn, ms, ...args) => {
      if (ms === delay) expire = fn;
      return originalTimer(fn, ms, ...args);
    };
    global.fetch = async () => new Response(new ReadableStream({ start(body) {
      stream = body;
      body.enqueue(Buffer.from(unfinishedEvent));
    } }));
    try {
      await assert.rejects(player(id).play({ prompt: 'Question', onOutput: () => {
        if (++chunks === 2) queueMicrotask(() => { expire(); stream.error(new Error('Fixture connection closed')); });
      } }), error => reason.test(error.message) && !error.partialText);
    } finally { global.setTimeout = originalTimer; }
  }

  const before = spent();
  global.fetch = async () => new Response(textEvent + usageEvent(65536, 1));
  const overrun = await player(id).play({ prompt: 'Question' });
  assert.match(overrun.warnings.join(' '), /exceeded its reservation.*65537 billed output tokens, 65536 reserved/);
  assert.equal(spent(), before + 20 * 100 + 65537 * 400);
  await assert.rejects(player(id).play({ prompt: 'Question' }), /no budget set/);
  configure(expiry);
  console.log('Gemini API golden request, streamed usage, key isolation, expiry, ambiguous debit and output overrun');
  if (process.argv.includes('--connector')) await connector(keys, paths, id, actual);
  const previous = ledger();
  // Keep the current ledger's spend and give it room for exactly one further turn, the shortest there is.
  const shortest = gemini.reservationFor(model, 0, false, budget.minimumOutput) / budget.scale;
  budget.configure(['--cap', (previous.spent_usd + shortest).toFixed(9), '--until', expiry], () => {}, paths);
  const race = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--require', require.resolve('./fakes/api-keys-cli'), __filename, '--race'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('close', status => status === 0 ? resolve(output.trim()) : reject(new Error(output)));
  });
  assert.deepEqual((await Promise.all([race(), race()])).sort(), ['refused', 'sent']);
  assert.equal(ledger().calls, previous.calls + 1);
  assert.equal(spent(), Math.round((previous.spent_usd + actual) * 1e9));

  configure(expiry);
  const beforeRemoval = spent();
  global.fetch = async () => {
    const pinned = keys.resolve('gemini', 'lab');
    keys.edit('rename', 'gemini', 'lab', 'renamed');
    keys.edit('remove', 'gemini', 'renamed', undefined, pinned.id);
    return response();
  };
  assert.equal((await player(id).play({ prompt: 'Question' })).cost, actual);
  assert.equal(spent(), beforeRemoval + Math.round(actual * 1e9));
  assert.deepEqual(keys.inventory('gemini'), []);
  keys.add('gemini', 'lab', key);
  budget.configure(['--cap', '2', '--until', expiry], () => {}, keys.budgetPaths('gemini', 'lab'));
  console.log('Gemini API workers race the last debit, and settlement survives renaming and removing the key');
}

async function connector(keys, paths, id, actual) {
  const { openHub, addAccount, addProject, grant } = require('../lib/hub/store');
  const { initialize, runScope } = require('../lib/hub/runs');
  const { createTools } = require('../lib/hub/mcp-tools');
  const { callTool } = require('../lib/hub/mcp');
  const { recipes } = require('../lib/connector-recipes');
  const probes = ['codex', 'claude'].map(provider => ({ provider, platform: process.platform,
    recipe: recipes[provider].id, version: `fake-${provider} 1.0`, passed: true }));
  fs.writeFileSync(path.join(os.homedir(), '.spar', 'lockdown-probes.json'), JSON.stringify(probes), { mode: 0o600 });
  const db = openHub(process.env.SPAR_HUB_DIR);
  const project = addProject(db, 'Gemini fixture', '');
  const account = addAccount(db, 'test', 'Connector fixture');
  grant(db, account, project);
  initialize(db);
  db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
  let sends = 0, limited = false;
  global.fetch = async (_url, options) => {
    assert.equal(options.headers['x-goog-api-key'], key);
    sends++;
    return limited ? new Response(key, { status: 429 }) : response();
  };
  for (const remote of [false, true]) {
    const tools = createTools(db, { id: account }, { remote, runsOnly: remote, connector: { stops: new Set() } });
    const call = async (name, args) => {
      const result = await callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked');
      const text = result.content[0].text;
      assert(!text.includes(key));
      return result.isError ? { error: text } : JSON.parse(text);
    };
    const list = await call('list_players', { project, limit: 100 });
    assert.ok(list.items.some(item => item.id === selector && item.billing === 'api_budget'));
    assert.ok(list.items.some(item => item.id === 'gemini' && item.billing !== 'api_budget'));
    assert.deepEqual(Object.keys(list.key_inventory.gemini[0]).sort(),
      ['alias', 'auto', 'cap_usd', 'default', 'left_usd', 'spent_usd', 'until']);
    const task = 'Compare two short answers';
    const preview = () => call('plan_run', { project, task, players: [id, 'codex'], mode: 'fast' });
    const plan = await preview();
    assert.ok(plan.notices?.some(notice => notice.includes('billed to API key gemini@lab on ' + os.hostname())), JSON.stringify(plan));
    const stored = JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(plan.plan_id).plan);
    assert.equal(stored.key_bindings[0].id, keys.resolve('gemini', 'lab').id);
    for (const tool of ['run', 'plan_run', 'consult']) {
      const add = 'Add a gemini key called grove';
      const handoff = await call(tool, tool === 'consult' ? { project, question: add, player: id } : { project, task: add, players: [id, 'codex'] });
      assert.match(handoff.error, /spar keys add gemini grove/);
    }
    keys.edit('rename', 'gemini', 'lab', 'renamed');
    const stale = await call('start_run', { plan_id: plan.plan_id, wait_seconds: 0 });
    assert.match(stale.error, /planned API key changed.*new plan/i);
    keys.edit('rename', 'gemini', 'renamed', 'lab');
    keys.edit('auto', 'gemini', 'lab', 'off');
    assert.match((await call('plan_run', { project, task, players: [selector, 'codex'] })).error, /auto-pick off/);
    const always = 'always-player:' + id;
    db.prepare('INSERT INTO connector_run_settings VALUES (?)').run(always);
    const automatic = await call('plan_run', { project, task, players: ['codex', 'claude'] });
    assert.ok(automatic.plan_id, JSON.stringify(automatic));
    const saved = JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(automatic.plan_id).plan);
    assert.ok(!saved.players.includes(id));
    keys.edit('auto', 'gemini', 'lab', 'on');
    const enabled = await call('plan_run', { project, task, players: ['codex', 'claude'] });
    assert.ok(enabled.plan_id, JSON.stringify(enabled));
    const withAuto = JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(enabled.plan_id).plan);
    assert.equal(withAuto.auto_player, id);
    db.prepare('DELETE FROM connector_run_settings WHERE key = ?').run(always);

    for (const tool of ['run', 'consult']) {
      const before = sends;
      const beforeSpend = JSON.parse(fs.readFileSync(paths.file, 'utf8')).spent_usd;
      const args = tool === 'run' ? { task, players: [id, 'codex'], mode: 'fast' } : { question: task, player: id };
      const result = await call(tool, { project, ...args, wait_seconds: 20, progress: false });
      assert.ok(result.run_id && !result.error, JSON.stringify(result));
      // Fake CLI shims cannot run in Windows connector runs (they need a native .exe), so there the fast
      // run's codex opening fails and Gemini's opening is the result with no closing turn.
      const expectedCalls = tool === 'run' && process.platform !== 'win32' ? 2 : 1;
      if (sends !== before + expectedCalls) {
        const events = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(result.run_id)?.raw_json ?? 'no match row';
        assert.fail('Expected ' + expectedCalls + ' Gemini sends, got ' + (sends - before) + ': ' + JSON.stringify(result) + '');
      }
      assert.equal(Math.round((JSON.parse(fs.readFileSync(paths.file, 'utf8')).spent_usd - beforeSpend) * 1e9),
        Math.round(expectedCalls * actual * 1e9));
      for (let i = 0; i < 100 && db.prepare('SELECT 1 FROM connector_run_leases WHERE run_id = ?').get(result.run_id); i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    const before = sends;
    const beforeSpend = JSON.parse(fs.readFileSync(paths.file, 'utf8')).spent_usd;
    limited = true;
    const refused = await call('consult', { project, question: 'Check the refused provider reply', player: id, wait_seconds: 20, progress: false });
    limited = false;
    assert.equal(sends, before + 1);
    const status = await call('get_run', { run_id: refused.run_id });
    assert.match(JSON.stringify(status), /reserved, final usage unavailable/);
    const spent = JSON.parse(fs.readFileSync(paths.file, 'utf8')).spent_usd - beforeSpend;
    assert.equal(Math.round(spent * 1e9), 1048576 * 100 + 65536 * 400);
    for (let i = 0; i < 100 && db.prepare('SELECT 1 FROM connector_run_leases WHERE run_id = ?').get(refused.run_id); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  db.close();
  console.log('Gemini API local and remote connector inventory, disclosure, auto-pick, pinning, handoffs, run and consult');
}

async function keyCommands() {
  const { runPlayers } = require('../lib/players');
  for (const [args, pattern] of [
    [['keys', 'add', 'gemini', 'grove', '--stdin'], /Added gemini@grove/],
    [['keys', 'rename', 'gemini', 'grove', 'willow'], /Renamed gemini@grove to gemini@willow/],
    [['keys', 'default', 'gemini', 'willow'], /Default Gemini API key: willow/],
    [['keys', 'auto', 'gemini', 'willow', 'on'], /Auto-pick for gemini@willow: on/],
    [['budget', 'gemini@willow', '--amount', '1', '--expires', new Date(Date.now() + 7200000).toISOString()], /Gemini API budget/],
    [['keys', 'list', 'gemini'], /gemini@willow \(default\) \| auto on/],
    [['keys', 'remove', 'gemini', 'willow'], /Removed gemini@willow/],
  ]) {
    if (args[1] === 'remove') {
      Object.defineProperty(process.stdin, 'isTTY', { value: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true });
      require('../lib/hub/sync-pair').terminal = () => ({ ask: async () => 'yes', close() {} });
    }
    const output = [];
    assert.equal(await runPlayers(args, line => output.push(line)), 0);
    assert.match(output.join('\n'), pattern);
    assert(!output.join('\n').includes('fixture-second-gemini-key'));
  }
}

if (require.main === module) {
  require('./fakes/windows-dpapi');
  if (process.argv[2] === '--terminal') {
    global.fetch = async (_url, options) => {
      assert.equal(options.headers['x-goog-api-key'], key);
      return response();
    };
    process.argv.splice(1, 2, require.resolve('../bin/spar'));
    require('../bin/spar');
  } else if (process.argv[2] === '--keys') {
    keyCommands().catch(error => { console.error(error); process.exitCode = 1; });
  } else if (process.argv[2] === '--race') {
    global.fetch = async () => response();
    require('../lib/players').player(selector + '@lab').play({ prompt: 'Question' }).then(
      () => console.log('sent'),
      error => {
        if (error.budgetUnavailable && /exceed the remaining budget/.test(error.message)) console.log('refused');
        else { console.error(error); process.exitCode = 1; }
      });
  } else fixture().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = (ok, hasSqlite) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-gemini-api-'));
  const cwd = path.resolve(__dirname, '..');
  const env = { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub'),
    FAKE_STATE: home, CODEX_HOME: path.join(home, 'codex'), CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
    SPAR_TEST_DISABLE_API_KEYCHAIN: '1', NO_COLOR: '1',
    PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH };
  delete env[endpoint];
  const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
  const run = (args, input) => spawnSync(process.execPath, [...flags, '--require', require.resolve('./fakes/api-keys-cli'),
    '--require', require.resolve('./fakes/connector-notification'),
    __filename, ...args], { env, cwd, input, encoding: 'utf8', timeout: 120000 });
  try {
    const tested = run(hasSqlite ? ['--connector'] : []);
    assert.equal(tested.status, 0, tested.stderr || String(tested.error));
    for (const line of tested.stdout.trim().split(/\r?\n/)) ok(line);
    const keyCommands = run(['--keys'], 'fixture-second-gemini-key');
    assert.equal(keyCommands.status, 0, keyCommands.stderr || String(keyCommands.error));
    assert.ok(!(keyCommands.stdout + keyCommands.stderr).includes('fixture-second-gemini-key'), 'gemini key echoed by key commands');
    const listed = run(['--terminal', 'players', 'list']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout + listed.stderr, /gemini:gemini-2.5-flash-lite .*Gemini API budget player/);
    const doctor = run(['--terminal', 'doctor']);
    assert.match(doctor.stdout + doctor.stderr, /gemini@lab/);
    const matched = run(['--terminal', '--no-history', '--auto', '--no-web', '--turns', '2',
      '--left', selector + '@lab', '--right', 'codex', 'Compare two answers']);
    assert.equal(matched.status, 0, matched.stderr);
    assert.match(matched.stdout + matched.stderr, /Gemini API cost this match/);
    assert.match(matched.stdout + matched.stderr, /回答😀/);
    ok('Gemini API terminal listing, doctor and paid match work beside subscription players');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
};
