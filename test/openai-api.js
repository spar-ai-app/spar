'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const key = 'fixture-openai-key-never-print';
const model = 'gpt-6-luna';
const selector = 'openai:' + model;
const endpoint = 'SPAR_TEST_OPENAI_BASE_URL';
const data = event => 'data: ' + JSON.stringify(event) + '\r\n\r\n';
const textEvent = data({ type: 'response.output_text.delta', delta: '回答😀' });
const usage = (input = 20, output = 12) => ({
  input_tokens: input, output_tokens: output, total_tokens: input + output,
  input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 2 },
});
const end = (counts = usage(), type = 'response.completed', service_tier = 'default') =>
  data({ type, response: { usage: counts, service_tier,
    ...(type === 'response.incomplete' && { incomplete_details: { reason: 'max_output_tokens' } }) } });
const response = () => new Response(textEvent + end());
const auth = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
const missing = 'No OpenAI API key is set up. Run spar keys add openai <alias>, then spar keys budget openai@<alias> --amount <usd> --expires <date>.';

async function fixture() {
  const keys = require('../lib/api-keys');
  const budget = require('../lib/anthropic-budget');
  const openai = require('../lib/openai-api');
  const { SYSTEM } = require('../lib/openrouter');
  const { player } = require('../lib/players');
  const { agentEnv } = require('../lib/run');
  const id = selector + '@lab';
  const expiry = new Date(Date.now() + 2 * 3600000).toISOString();
  const reservation = 0.3265;
  const actual = (20 * 125 + 12 * 500) / 1e9;
  assert.equal(openai.reservationFor(model), 326500000);
  const { budgetStatus } = require('../lib/hub/run-players');
  assert.equal(budgetStatus(selector).reason, missing);
  const source = { OPENAI_API_KEY: key, CODEX_API_KEY: key };
  assert.deepEqual(agentEnv(false, null, {}, false, { source }), {});
  assert.deepEqual(agentEnv(true, null, {}, false, { source }), source);
  Object.assign(process.env, source, { OPENAI_BASE_URL: 'http://localhost:1234' });
  let unexpectedSends = 0;
  global.fetch = async () => { unexpectedSends++; return response(); };
  for (const name of [selector, id]) {
    await assert.rejects(player(name).play({ prompt: 'Question' }), { message: missing });
  }
  assert.equal(unexpectedSends, 0);
  assert.equal(budgetStatus(id).reason, missing);
  if (process.argv.includes('--connector')) {
    await withConnector(async ({ calls, project }) => {
      for (const call of calls) {
        const task = 'Compare two short answers';
        const debate = { project, task, players: [id, 'openai'], mode: 'fast' };
        for (const [tool, args] of [
          ['plan_run', debate], ['run', debate], ['consult', { project, player: id, question: task }],
        ]) {
          assert.ok((await call(tool, args)).error?.includes(missing), tool);
        }
      }
    });
  }
  assert.equal(unexpectedSends, 0);
  await assert.rejects(player(id).play({ code: true }), { message: 'OpenAI API players can only play chat matches.' });
  keys.add('openai', 'lab', key);
  const paths = keys.budgetPaths('openai', 'lab');
  const configure = until => budget.configure(['--cap', '15', '--until', until], () => {}, paths);
  const ledger = () => JSON.parse(fs.readFileSync(paths.file, 'utf8'));
  const spent = () => Math.round(ledger().spent_usd * 1e9);
  const debit = Math.round(reservation * 1e9);
  configure(new Date(Date.now() + 5399000).toISOString());
  await assert.rejects(player(id).play({ prompt: 'Question' }), /less than 5400 seconds/);
  configure(expiry);

  global.fetch = async (url, options) => {
    assert.equal(ledger().spent_usd, reservation);
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(options.headers, auth);
    assert.equal(options.body, '{"model":"gpt-6-luna","instructions":' + JSON.stringify(SYSTEM) +
      ',"input":[{"role":"user","content":"Question"}],"stream":true,"store":false,"service_tier":"default",' +
      '"max_output_tokens":128000,"reasoning":{"effort":"none"}}');
    const bytes = Buffer.from(data({ type: 'response.created', response: { usage: usage(1, 2) } }) +
      textEvent + data({ type: 'response.output_text.done', text: 'duplicate' }) + end());
    return new Response(new ReadableStream({ start(stream) {
      for (const byte of bytes) stream.enqueue(Uint8Array.of(byte));
      stream.close();
    } }));
  };
  assert.equal(openai.adapter.catalog.priceRevision, '2026-12-13 developers.openai.com pricing');
  const agent = player(id);
  const first = await agent.play({ prompt: 'Question', web: true, effort: 'max' });
  assert.equal(first.text, '回答😀');
  assert.equal(first.cost, actual);
  assert.equal(ledger().spent_usd, actual);

  global.fetch = async (_url, { body }) => {
    assert.deepEqual(JSON.parse(body).input, [
      { role: 'user', content: 'Question' }, { role: 'assistant', content: '回答😀' }, { role: 'user', content: 'Next' },
    ]);
    return new Response(textEvent + end(usage(300000), 'response.incomplete'));
  };
  const partial = await agent.play({ prompt: 'Next', resume: first.session });
  assert.match(partial.warnings.join(' '), /stopped before finishing/);
  assert.equal(partial.incomplete, true);
  assert.equal(first.incomplete, undefined);
  assert.equal(partial.cost, (300000 * 250 + 12 * 750) / 1e9);
  global.fetch = async () => new Response(end(usage(), 'response.incomplete'));
  await assert.rejects(player(id).play({ prompt: 'Question' }), error =>
    /stopped before finishing/.test(error.message) && error.cost === actual);

  process.env[endpoint] = 'http://localhost:1234';
  await assert.rejects(player(id).play({ prompt: 'Question' }), /injected key reader/);
  const injected = openai.makePlayer(model, { keyReader: () => key, paths, fetch: async url => {
    assert.equal(url, 'http://localhost:1234/v1/responses');
    return response();
  } });
  assert.equal((await injected.play({ prompt: 'Question' })).cost, actual);
  process.env[endpoint] = 'http://localhost.example:1234';
  await assert.rejects(injected.play({ prompt: 'Question' }), /HTTP on localhost/);
  delete process.env[endpoint];

  const beforeTier = spent();
  global.fetch = async () => new Response(textEvent + end(usage(), 'response.completed', 'priority'));
  const tier = await player(id).play({ prompt: 'Question' });
  assert.ok(tier.warnings.includes('OpenAI API used an unexpected service tier; the full reservation was kept.'));
  assert.equal(spent(), beforeTier + debit);

  for (const body of [
    textEvent,
    textEvent + end({ input_tokens: 20 }),
    textEvent + end({ ...usage(), total_tokens: 33 }),
    textEvent + end({ ...usage(), output_tokens_details: { reasoning_tokens: 13 } }),
    textEvent + end({ ...usage(), input_tokens_details: { cached_tokens: -1 } }),
    textEvent + end({ ...usage(), output_tokens: 12.5 }),
    textEvent + end().trimEnd(),
    textEvent + end() + data({ type: 'error', message: key }),
    textEvent + end(usage(), 'response.failed'),
    textEvent + data({ type: 'response.completed', response: { usage: usage(), error: { message: key } } }),
    textEvent + end() + end(),
  ]) {
    const before = spent();
    global.fetch = async () => new Response(body);
    const result = await player(id).play({ prompt: 'Question' });
    assert.match(result.warnings?.join(' ') ?? '', /reserved, final usage unavailable/);
    assert.equal(spent(), before + debit);
    assert(!JSON.stringify(result).includes(key));
  }
  global.fetch = async () => new Response(data({ type: 'error', message: key }));
  await assert.rejects(player(id).play({ prompt: 'Question' }), error =>
    !error.message.includes(key) && /reserved, final usage unavailable/.test(error.message));

  for (const code of [201, 302, 401, 403, 429, 503]) {
    let sends = 0;
    const before = spent();
    global.fetch = async () => {
      sends++;
      return new Response(key, { status: code });
    };
    await assert.rejects(player(id).play({ prompt: 'Question' }), error =>
      !error.message.includes(key) && /reserved, final usage unavailable/.test(error.message) &&
      Boolean(error.budgetUnavailable) === [401, 403].includes(code) &&
      require('../lib/solo-result').soloCause(error) === ({ 401: 'sign_in', 403: 'sign_in', 429: 'limit' }[code] ?? 'other'));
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
      body.enqueue(Buffer.from(textEvent + end()));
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

  global.fetch = async () => new Response(textEvent);
  const dropped = await player(id).play({ prompt: 'Question' });
  assert.match(dropped.warnings.join(' '), /stopped before finishing/);

  // A timeout before the terminal event is reported, and the fragment is not returned.
  for (const [delay, reason] of [[budget.requestTimeout, /request timed out/], [120_000, /stopped sending data/]]) {
    const originalTimer = global.setTimeout;
    let expire, stream, chunks = 0;
    global.setTimeout = (fn, ms, ...args) => {
      if (ms === delay) expire = fn;
      return originalTimer(fn, ms, ...args);
    };
    global.fetch = async () => new Response(new ReadableStream({ start(body) {
      stream = body;
      body.enqueue(Buffer.from(textEvent));
    } }));
    try {
      await assert.rejects(player(id).play({ prompt: 'Question', onOutput: () => {
        if (++chunks === 2) queueMicrotask(() => { expire(); stream.error(new Error('Fixture connection closed')); });
      } }), error => reason.test(error.message) && !error.partialText);
    } finally { global.setTimeout = originalTimer; }
  }

  for (const [input, output, billed] of [[20, 128001, 20 * 125 + 128001 * 500],
    [922001, 12, 922001 * 250 + 12 * 750]]) {
    const before = spent();
    global.fetch = async () => new Response(textEvent + end(usage(input, output)));
    const overrun = await player(id).play({ prompt: 'Question' });
    assert.match(overrun.warnings.join(' '), new RegExp(`exceeded its reservation.*${input} input and ${output} output`));
    assert.equal(spent(), before + billed);
    await assert.rejects(player(id).play({ prompt: 'Question' }), /no budget set/);
    configure(expiry);
  }
  console.log('OpenAI API golden request, streamed usage, key isolation, expiry, ambiguous debit and output overrun');
  if (process.argv.includes('--connector')) await connector(keys, paths, id, actual);
  const secondKey = 'fixture-openai-secondary-key';
  keys.add('openai', 'spare', secondKey);
  const sparePaths = keys.budgetPaths('openai', 'spare');
  budget.configure(['--cap', '1', '--until', expiry], () => {}, sparePaths);
  const beforeSpare = spent();
  global.fetch = async (_url, { headers }) => {
    assert.equal(headers.authorization, 'Bearer ' + secondKey);
    return response();
  };
  assert.equal((await player(selector + '@spare').play({ prompt: 'Question' })).cost, actual);
  assert.equal(JSON.parse(fs.readFileSync(sparePaths.file, 'utf8')).spent_usd, actual);
  assert.equal(spent(), beforeSpare);
  keys.edit('remove', 'openai', 'spare', undefined, keys.resolve('openai', 'spare').id);

  const previous = ledger();
  // Keep the current ledger's spend and give it room for exactly one further turn, the shortest there is.
  const shortest = openai.reservationFor(model, 0, false, budget.minimumOutput) / budget.scale;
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
    const pinned = keys.resolve('openai', 'lab');
    keys.edit('rename', 'openai', 'lab', 'renamed');
    keys.edit('remove', 'openai', 'renamed', undefined, pinned.id);
    return response();
  };
  assert.equal((await player(id).play({ prompt: 'Question' })).cost, actual);
  assert.equal(spent(), beforeRemoval + Math.round(actual * 1e9));
  assert.deepEqual(keys.inventory('openai'), []);
  keys.add('openai', 'lab', key);
  budget.configure(['--cap', '2', '--until', expiry], () => {}, keys.budgetPaths('openai', 'lab'));
  console.log('OpenAI API workers race the last debit, and settlement survives renaming and removing the key');
}

async function withConnector(check) {
  const { openHub, addAccount, addProject, grant } = require('../lib/hub/store');
  const { initialize, runScope } = require('../lib/hub/runs');
  const { createTools } = require('../lib/hub/mcp-tools');
  const { callTool } = require('../lib/hub/mcp');
  const { recipes } = require('../lib/connector-recipes');
  const probes = ['codex', 'claude'].map(provider => ({ provider, platform: process.platform,
    recipe: recipes[provider].id, version: `fake-${provider} 1.0`, passed: true }));
  fs.writeFileSync(path.join(os.homedir(), '.spar', 'lockdown-probes.json'), JSON.stringify(probes), { mode: 0o600 });
  const db = openHub(fs.mkdtempSync(path.join(os.homedir(), 'connector-')));
  const project = addProject(db, 'OpenAI fixture', '');
  const account = addAccount(db, 'test', 'Connector fixture');
  grant(db, account, project);
  initialize(db);
  db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
  const calls = [false, true].map(remote => {
    const tools = createTools(db, { id: account }, { remote, runsOnly: remote, connector: { stops: new Set() } });
    return async (name, args) => {
      const result = await callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked');
      const text = result.content[0].text;
      assert(!text.includes(key));
      return result.isError ? { error: text } : JSON.parse(text);
    };
  });
  try { await check({ db, project, calls }); }
  finally { db.close(); }
}

async function connector(keys, paths, id, actual) {
  let sends = 0, limited = false;
  global.fetch = async (_url, options) => {
    assert.deepEqual(options.headers, auth);
    sends++;
    return limited ? new Response(key, { status: 429 }) : response();
  };
  await withConnector(async ({ db, project, calls }) => {
    for (const call of calls) {
      const list = await call('list_players', { project, limit: 100 });
      assert.ok(list.items.some(item => item.id === selector && item.billing === 'api_budget'));
      assert.ok(list.items.some(item => item.id === 'codex' && item.billing !== 'api_budget'));
      assert.deepEqual(Object.keys(list.key_inventory.openai[0]).sort(),
        ['alias', 'auto', 'cap_usd', 'default', 'left_usd', 'spent_usd', 'until']);
      const task = 'Compare two short answers';
      const preview = () => call('plan_run', { project, task, players: [id, 'codex'], mode: 'fast' });
      const plan = await preview();
      assert.ok(plan.notices?.some(notice => notice.includes('billed to API key openai@lab on ' + os.hostname())), JSON.stringify(plan));
      const stored = JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(plan.plan_id).plan);
      assert.equal(stored.key_bindings[0].id, keys.resolve('openai', 'lab').id);
      for (const tool of ['run', 'plan_run', 'consult']) {
        for (const add of ['Add an openai key called grove', 'Add a chatgpt API key called grove']) {
          const handoff = await call(tool, tool === 'consult' ? { project, question: add, player: id } : { project, task: add, players: [id, 'codex'] });
          assert.match(handoff.error, /spar keys add openai grove/);
        }
      }
      keys.edit('rename', 'openai', 'lab', 'renamed');
      const stale = await call('start_run', { plan_id: plan.plan_id, wait_seconds: 0 });
      assert.match(stale.error, /planned API key changed.*new plan/i);
      keys.edit('rename', 'openai', 'renamed', 'lab');
      keys.edit('auto', 'openai', 'lab', 'off');
      assert.match((await call('plan_run', { project, task, players: [selector, 'codex'] })).error, /auto-pick off/);
      const always = 'always-player:' + id;
      db.prepare('INSERT INTO connector_run_settings VALUES (?)').run(always);
      const automatic = await call('plan_run', { project, task, players: ['codex', 'claude'] });
      assert.ok(automatic.plan_id, JSON.stringify(automatic));
      const saved = JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(automatic.plan_id).plan);
      assert.ok(!saved.players.includes(id));
      keys.edit('auto', 'openai', 'lab', 'on');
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
        // run's codex opening fails and OpenAI's opening is the result with no closing turn.
        const expectedCalls = tool === 'run' && process.platform !== 'win32' ? 2 : 1;
        assert.equal(sends - before, expectedCalls, JSON.stringify(result));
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
      assert.equal(Math.round(spent * 1e9), 326500000);
      for (let i = 0; i < 100 && db.prepare('SELECT 1 FROM connector_run_leases WHERE run_id = ?').get(refused.run_id); i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
  });
  console.log('OpenAI API local and remote connector inventory, disclosure, auto-pick, pinning, handoffs, run and consult');
}

async function keyCommands() {
  const { runPlayers } = require('../lib/players');
  for (const [args, pattern] of [
    [['keys', 'add', 'openai', 'grove', '--stdin'], /Added openai@grove/],
    [['keys', 'rename', 'openai', 'grove', 'willow'], /Renamed openai@grove to openai@willow/],
    [['keys', 'default', 'openai', 'willow'], /Default OpenAI API key: willow/],
    [['keys', 'auto', 'openai', 'willow', 'on'], /Auto-pick for openai@willow: on/],
    [['budget', 'openai@willow', '--amount', '1', '--expires', new Date(Date.now() + 7200000).toISOString()], /OpenAI API budget/],
    [['keys', 'list', 'openai'], /openai@willow \(default\) \| auto on/],
    [['keys', 'remove', 'openai', 'willow'], /Removed openai@willow/],
  ]) {
    if (args[1] === 'remove') {
      Object.defineProperty(process.stdin, 'isTTY', { value: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true });
      require('../lib/hub/sync-pair').terminal = () => ({ ask: async () => 'yes', close() {} });
    }
    const output = [];
    assert.equal(await runPlayers(args, line => output.push(line)), 0);
    assert.match(output.join('\n'), pattern);
    assert(!output.join('\n').includes('fixture-second-openai-key'));
  }
}

if (require.main === module) {
  require('./fakes/windows-dpapi');
  if (process.argv[2] === '--terminal') {
    global.fetch = async (_url, options) => {
      assert.deepEqual(options.headers, auth);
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-openai-api-'));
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
    const noKey = run(['--terminal', '--auto', '--no-web', '--turns', '2',
      '--left', selector + '@lab', '--right', 'codex', 'Compare two answers']);
    assert.equal(noKey.status, 1, noKey.stderr);
    assert.ok((noKey.stdout + noKey.stderr).includes(missing), noKey.stdout + noKey.stderr);
    const code = run(['--terminal', '--code', '--auto', '--left', selector + '@lab', 'Compare two answers']);
    assert.equal(code.status, 1, code.stderr);
    assert.match(code.stdout + code.stderr, /OpenAI API players can only play chat matches/);
    const tested = run(hasSqlite ? ['--connector'] : []);
    assert.equal(tested.status, 0, tested.stderr || String(tested.error));
    for (const line of tested.stdout.trim().split(/\r?\n/)) ok(line);
    const keyCommands = run(['--keys'], 'fixture-second-openai-key');
    assert.equal(keyCommands.status, 0, keyCommands.stderr || String(keyCommands.error));
    assert.ok(!(keyCommands.stdout + keyCommands.stderr).includes('fixture-second-openai-key'), 'openai key echoed by key commands');
    const listed = run(['--terminal', 'players', 'list']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout + listed.stderr, /openai:gpt-6-luna .*OpenAI API budget player/);
    const doctor = run(['--terminal', 'doctor']);
    assert.match(doctor.stdout + doctor.stderr, /openai@lab/);
    const matched = run(['--terminal', '--no-history', '--auto', '--no-web', '--turns', '2',
      '--left', selector + '@lab', '--right', 'openai', 'Compare two answers']);
    assert.equal(matched.status, 0, matched.stderr);
    assert.match(matched.stdout + matched.stderr, /OpenAI API cost this match/);
    assert.match(matched.stdout + matched.stderr, /回答😀/);
    const planned = run(['--terminal', 'plan', '--json', '--no-web', '--players', selector + '@lab', 'Draft a note']);
    assert.equal(planned.status, 3, planned.stderr);
    const [only] = JSON.parse(planned.stdout).pieces;
    assert.deepEqual([only.player, only.billing], [selector + '@lab', 'paid'], planned.stderr);
    if (hasSqlite) {
      const signedHub = path.join(home, 'signed-hub');
      const signed = spawnSync(process.execPath, [...flags, '--require', require.resolve('./fakes/api-keys-cli'),
        __filename, '--terminal', '--auto', '--turns', '2', '--use-api-keys', '--right', 'chatgpt', 'Compare two answers'],
      { env: { ...env, SPAR_HUB_DIR: signedHub, OPENAI_API_KEY: key }, cwd, encoding: 'utf8', timeout: 20000 });
      assert.equal(signed.status, 0, signed.stderr || String(signed.error));
      const db = new (require('node:sqlite').DatabaseSync)(path.join(signedHub, 'spar.db'), { readOnly: true });
      try {
        const history = JSON.parse(db.prepare("SELECT raw_json FROM matches WHERE json_extract(raw_json, '$.players[1].id') = 'codex'").get().raw_json);
        assert.equal(history.players[1].sign_in, 'api_key');
      } finally { db.close(); }
    }
    ok('OpenAI API terminal listing, doctor and paid match work beside subscription players');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
};
