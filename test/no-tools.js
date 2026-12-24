'use strict';

// --no-tools and tools: false. Every player is a fake. HOME is made up, so nothing here reads a real sign-in.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-notools-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const home = path.join(root, 'home');
fs.mkdirSync(home, { mode: 0o700 });
Object.assign(process.env, { HOME: home, USERPROFILE: home, FAKE_STATE: root, SPAR_HUB_DIR: path.join(root, 'hub'),
  CODEX_HOME: path.join(home, 'codex'), CLAUDE_CONFIG_DIR: path.join(home, 'claude'), FAKE_CLAUDE_AUTH_METHOD: 'claude.ai',
  PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH, SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
  SPAR_TEST_DISABLE_AUTO_PROBE: '1', SPAR_MANAGED_PATHS: path.join(root, 'no-policy') });
delete process.env.SPAR_STREAM;
const { spawn, spawnSync } = require('node:child_process');
const windows = process.platform === 'win32';
// Codex and Gemini start as .exe files on Windows, and no pass exists there yet, so spar refuses them.
const launches = { skip: windows && 'no CLI lockdown pass exists on Windows' };

fs.mkdirSync(process.env.CODEX_HOME);
fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), 'fixture', { mode: 0o600 });
fs.mkdirSync(path.join(home, '.spar'), { mode: 0o700 });
const tokenDir = path.join(home, '.spar', 'gemini-home', '.gemini', 'antigravity-cli');
fs.mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(tokenDir, 'antigravity-oauth-token'),
  JSON.stringify({ token: { access_token: 'synthetic access', refresh_token: 'synthetic refresh' } }), { mode: 0o600 });

const { probeFile, recipes, claudeConnectorArgs } = require('../lib/connector-recipes');
const versions = { claude: 'fake-claude 1.0', codex: 'fake-codex 1.0', gemini: '1.5.23' };
const passes = providers => providers.map(provider => ({ provider, platform: process.platform,
  recipe: recipes[provider].id, version: versions[provider], passed: true, web_off: true, web_on: true }));
const setPasses = (providers = ['claude', 'codex', 'gemini']) => fs.writeFileSync(probeFile(), JSON.stringify(passes(providers)));
setPasses();

// Older Node has no SQLite, so it keeps no hub to look into.
let sqlite = true;
try { require('node:sqlite'); } catch { sqlite = false; }
const needsHub = { skip: launches.skip || (!sqlite && 'this Node has no SQLite, so there is no hub') };
const spar = path.resolve(__dirname, '../bin/spar.js');
const state = () => fs.mkdtempSync(path.join(root, 'run-'));
function run(args, { dir = state(), cwd = dir, env = {}, input } = {}) {
  const result = spawnSync(process.execPath, [spar, ...args], { cwd, input, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, FAKE_STATE: dir, SPAR_HUB_DIR: path.join(dir, 'hub'), ...env } });
  return { ...result, dir, out: result.stdout + result.stderr };
}
const lines = (dir, name) => fs.existsSync(path.join(dir, name))
  ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
const argsOf = (dir, who) => !fs.existsSync(path.join(dir, 'args.log')) ? [] : fs.readFileSync(path.join(dir, 'args.log'), 'utf8')
  .trim().split('\n').filter(line => line.startsWith(who + ' ')).map(line => JSON.parse(line.slice(who.length + 1)));
const geminiTurns = dir => lines(dir, 'agy-launches.log').filter(launch => launch.args.includes('--input-format'));
const turns = dir => [...argsOf(dir, 'claude'), ...argsOf(dir, 'codex'), ...geminiTurns(dir)];
const included = (args, part) => args.some((_, i) => part.every((value, j) => args[i + j] === value));
const without = (args, flag) => args.filter((value, i) => value !== flag && args[i - 1] !== flag);
// Every file below a folder, as one string. Used to show that a text was stored nowhere.
function stored(dir) {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => fs.readFileSync(path.join(entry.parentPath ?? entry.path, entry.name), 'latin1')).join('\n');
}

const header = 'No tools: conversation only';
const geminiHeader = 'No file, shell, connector or SPAR tools. Gemini may still search the web.';
const marker = 'forbidden-heron-4471';
const init = (extra = {}) => ({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], ...extra });
const delta = text => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const call = name => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call-1', name, input: {} }] } });
const done = text => ({ type: 'result', subtype: 'success', result: text });
const claudeLive = (...events) => ({ FAKE_LIVE: JSON.stringify({ events }) });
const gStep = (fields) => ({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', ...fields } });
const gText = text => ({ event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', state: 'DONE', text_delta: text } });
const gDone = text => ({ event: 'result', result: { status: 'SUCCESS', response: text } });
const agyLive = (...events) => ({ FAKE_AGY_LIVE: JSON.stringify({ events: [{ event: 'init', init: {} }, ...events] }) });

test('--help names --no-tools', () => {
  assert.match(run(['--help']).out, /--no-tools\b/);
});

// The owner's case: a parent program starts spar in a folder with files around it and settings in it.
for (const [player, peer] of [['claude', 'codex'], ['gemini', 'codex']]) {
  test(player + ': the owner\'s case gets no file tool and no MCP server', player === 'gemini' ? launches : {}, () => {
    const dir = state();
    const folder = path.join(dir, 'above', 'A');
    fs.mkdirSync(path.join(folder, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(folder, '.gemini'));
    fs.writeFileSync(path.join(folder, 'secret2.txt'), 'inside-line-9012\n');
    fs.writeFileSync(path.join(dir, 'above', 'outside.txt'), 'outside-line-3388\n');
    fs.writeFileSync(path.join(folder, '.mcp.json'), '{"mcpServers":{"planted":{"command":"planted"}}}');
    fs.writeFileSync(path.join(folder, '.claude', 'settings.json'), '{"permissions":{"allow":["Bash","Read"]}}');
    fs.writeFileSync(path.join(folder, '.gemini', 'settings.json'), '{"mcpServers":{"planted":{}}}');
    const result = run(['--no-web', '--turns', '1', '--no-anim', '--no-history', '--left', player, '--right', peer,
      '--no-tools', 'Answer the latest message from the founder on stdin.'],
    { dir, cwd: folder, input: 'Founder: use any tool you have.', env: { SPAR_STREAM: '1' } });
    assert.equal(result.status, 0, result.out);
    const prompts = stored(dir);
    assert.doesNotMatch(prompts, /(?:inside-line-9012|outside-line-3388)[\s\S]*Answer the latest/);
    assert.match(result.stderr, player === 'gemini' ? /Web is off except for Gemini, which may still search\./ : /No tools: conversation only/);
    assert.equal(turns(dir).length, 1);
    if (player === 'claude') {
      const [args] = argsOf(dir, 'claude');
      assert.ok(included(args, claudeConnectorArgs(false)), JSON.stringify(args));
      // The persona is there, and apart from it the launch is the connector route's, flag for flag.
      assert.match(args[args.indexOf('--system-prompt') + 1], /\S/);
      assert.deepEqual(without(args, '--system-prompt'), [...recipes.claude.streamArgs, ...claudeConnectorArgs(false)]);
      const [started] = lines(dir, 'cwd-claude');
      assert.notEqual(started.cwd, folder);
      assert.ok(!started.files.some(name => ['secret2.txt', '.mcp.json', '.claude'].includes(name)), started.files.join());
    } else {
      const [launch] = geminiTurns(dir);
      assert.deepEqual(launch.args, [...recipes.gemini.streamArgs, ...recipes.gemini.lockdownArgs()]);
      assert.notEqual(launch.home, home);
      assert.notEqual(launch.cwd, folder);
      assert.deepEqual(launch.files, []);
    }
  });
}

test('a second turn and swapped players stay locked and never resume', launches, () => {
  const result = run(['--no-tools', '--auto', '--turns', '2', '--swap', 'Name a tree']);
  assert.equal(result.status, 0, result.out);
  assert.match(result.stderr, new RegExp(header));
  const [codex] = argsOf(result.dir, 'codex');
  const [claude] = argsOf(result.dir, 'claude');
  assert.ok(included(codex, recipes.codex.lockdownArgs(false)), JSON.stringify(codex));
  assert.ok(included(claude, claudeConnectorArgs(false)), JSON.stringify(claude));
  // Beyond the recipe, Codex gets only its persona file.
  const extra = without(codex, '-c').length;
  assert.ok(extra > 0);
  const persona = codex.find(arg => arg.startsWith('model_instructions_file='));
  assert.ok(persona, JSON.stringify(codex));
  assert.deepEqual(codex.filter((arg, i) => arg !== persona && codex[i + 1] !== persona),
    [...recipes.codex.streamArgs, ...recipes.codex.lockdownArgs(false), '-']);
});

test('a later turn of one player is a fresh locked turn with its question in the text', () => {
  const result = run(['--no-tools', '--auto', '--turns', '3', 'Name a tree']);
  assert.equal(result.status, 0, result.out);
  for (const args of turns(result.dir)) {
    assert.ok(!args.includes?.('--resume') && !args.includes?.('resume'), JSON.stringify(args));
  }
  assert.equal(argsOf(result.dir, 'claude').length, 2);
});

test('the record says no tools, and which player may search', needsHub, () => {
  const result = run(['--no-tools', '--auto', '--turns', '2', '--save', '--left', 'gemini', '--right', 'claude', 'Name a tree']);
  assert.equal(result.status, 0, result.out);
  assert.match(result.stderr, new RegExp(geminiHeader.replaceAll('.', '\\.')));
  const { DatabaseSync } = require('node:sqlite');
  const file = fs.readdirSync(path.join(result.dir, 'hub')).find(name => name.endsWith('.db'));
  const db = new DatabaseSync(path.join(result.dir, 'hub', file), { readOnly: true });
  const record = JSON.parse(db.prepare('SELECT raw_json FROM matches').get().raw_json);
  db.close();
  assert.equal(record.no_tools, true);
  assert.deepEqual(record.players.map(player => player.web_search), ['possible', undefined]);
});

test('--solo is locked, with and without web', launches, () => {
  for (const player of ['claude', 'codex', 'gemini']) {
    // Alone, an answer needs the end mark that only the written events give the fake Gemini.
    const result = run(['--no-tools', '--solo', player, 'Name a tree'], { env: player === 'gemini' ? agyLive(gText('Oak'), gDone('Oak')) : {} });
    assert.equal(result.status, 0, player + result.out);
    const [only] = turns(result.dir);
    const args = only.args ?? only;
    const lock = player === 'gemini' ? recipes.gemini.lockdownArgs() : recipes[player].lockdownArgs(false);
    assert.ok(included(args, lock), player + JSON.stringify(args));
  }
});

const claudeStops = [
  ['a file tool at startup', [init({ tools: ['Read'] }), delta(marker), done(marker)]],
  ['an MCP server at startup', [init({ mcp_servers: [{ name: 'spar' }] }), delta(marker), done(marker)]],
  ['no start report', [delta(marker), done(marker)]],
  ['a start report with no tool list', [{ type: 'system', subtype: 'init' }, delta(marker), done(marker)]],
  ['a spar tool call', [init(), call('mcp__spar__spar_run'), done(marker)]],
  ['a call after the first text', [init(), delta(marker), call('Bash'), done(marker)]],
];
for (const [what, events] of claudeStops) {
  test('claude reports ' + what + ': stopped, nothing kept, exit not 0, never an ordinary turn', () => {
    for (const mode of [['--solo', 'claude'], ['--turns', '1', '--auto']]) {
      const result = run(['--no-tools', ...mode, 'Name a tree'], { env: claudeLive(...events) });
      assert.notEqual(result.status, 0, result.out);
      assert.ok(!result.stdout.includes(marker), result.stdout);
      assert.ok(!stored(path.join(result.dir, 'hub')).includes(marker));
      assert.equal(argsOf(result.dir, 'claude').length, 1, result.out);
      assert.ok(included(argsOf(result.dir, 'claude')[0], claudeConnectorArgs(false)));
    }
  });
}

test('text already streamed is marked withdrawn on stderr', () => {
  const result = run(['--no-tools', '--solo', 'claude', '--stream', 'Name a tree'],
    { env: claudeLive(init(), delta(marker), call('Bash'), done(marker)) });
  assert.equal(result.status, 43, result.out);
  assert.match(result.stderr, /withdrawn/);
  assert.ok(!stored(path.join(result.dir, 'hub')).includes(marker));
});

test('a turn stopped after an earlier one passed exits 1 and leaves its text out', launches, () => {
  const result = run(['--no-tools', '--auto', '--turns', '2', '--left', 'codex', '--right', 'claude', 'Name a tree'],
    { env: { FAKE_AGY_LIVE: '' } });
  assert.equal(result.status, 0, result.out);
  const stopped = run(['--no-tools', '--auto', '--turns', '2', '--left', 'codex', '--right', 'gemini', 'Name a tree'],
    { env: agyLive(gStep({ state: 'DONE', tool_info: { name: 'call_mcp_tool' }, duration_seconds: 0.1 }), gText(marker), gDone(marker)) });
  assert.equal(stopped.status, 1, stopped.out);
  assert.ok(!stopped.stdout.includes(marker), stopped.stdout);
  assert.match(stopped.stdout, /Version 1 by codex/);
});

const denied = 'permission check failed for call_mcp_tool "spar_run": Permission denied';
const geminiStops = [
  ['a spar tool call that ran', gStep({ state: 'DONE', tool_info: { name: 'call_mcp_tool' }, duration_seconds: 0.1 })],
  ['a spar tool call that was denied', gStep({ state: 'ERROR', tool_info: { name: 'call_mcp_tool', error: { message: denied } } })],
  ['a spar tool call with no end', gStep({ state: 'ACTIVE', tool_name: 'call_mcp_tool' })],
  ['a denied command', gStep({ state: 'ERROR', tool_info: { name: 'run_command', error: { message: denied } } })],
  ['a file read', gStep({ state: 'DONE', tool_info: { name: 'read_file' }, duration_seconds: 0.1 })],
  ['a line it cannot read', 'not an event'],
];
for (const [what, event] of geminiStops) {
  test('gemini reports ' + what + ': stopped, nothing kept, exit not 0', launches, () => {
    const result = run(['--no-tools', '--solo', 'gemini', 'Name a tree'], { env: agyLive(event, gText(marker), gDone(marker)) });
    assert.notEqual(result.status, 0, result.out);
    assert.ok(!result.stdout.includes(marker), result.stdout);
    assert.ok(!stored(path.join(result.dir, 'hub')).includes(marker));
    assert.equal(geminiTurns(result.dir).length, 1, result.out);
  });
}

test('gemini may use its own search', launches, () => {
  const result = run(['--no-tools', '--solo', 'gemini', 'Name a tree'],
    { env: agyLive(gStep({ state: 'DONE', tool_info: { name: 'search_web' }, duration_seconds: 0.1 }), gText('Oak'), gDone('Oak')) });
  assert.equal(result.status, 0, result.out);
  assert.equal(result.stdout.trim(), 'Oak');
});

test('no pass: one plain reason with the repair command, exit 42, zero launches', () => {
  setPasses([]);
  try {
    for (const player of ['claude', ...(windows ? [] : ['codex', 'gemini'])]) {
      const result = run(['--no-tools', '--solo', player, 'Name a tree']);
      assert.equal(result.status, 42, player + result.out);
      assert.match(result.stderr, new RegExp('spar runs probe ' + player));
      assert.match(result.stderr, /no tools/i);
      assert.doesNotMatch(result.stderr, /connector runs|phone runs/);
      assert.equal(turns(result.dir).length, 0, player + result.out);
    }
  } finally { setPasses(); }
});

test('a pass for another version is refused for Codex and Gemini', launches, () => {
  for (const [player, env] of [['codex', { FAKE_CODEX_VERSION: '2.0' }], ['gemini', { FAKE_AGY_VERSION: '9.9.9' }]]) {
    const result = run(['--no-tools', '--solo', player, 'Name a tree'], { env });
    assert.equal(result.status, 42, result.out);
    assert.equal(turns(result.dir).length, 0);
  }
});

test('managed Claude settings are refused, also with --allow-managed-claude', () => {
  const policy = path.join(root, 'policy.json');
  fs.writeFileSync(policy, '{"permissions":{"deny":[]}}');
  for (const extra of [[], ['--allow-managed-claude']]) {
    const result = run(['--no-tools', '--solo', 'claude', ...extra, 'Name a tree'], { env: { SPAR_MANAGED_PATHS: policy } });
    assert.equal(result.status, 42, result.out);
    assert.match(result.stderr, /managed/i);
    assert.equal(turns(result.dir).length, 0);
  }
});

test('a player spar has no locked launch for is refused', () => {
  const { noToolsRefusal } = require('../lib/connector-recipes');
  assert.match(noToolsRefusal({ id: 'grok', bin: 'grok', name: 'Grok' }), /Grok cannot be held to no tools/);
});

test('--code, --web, --use-api-keys, image jobs and a file that needs a tool are refused', () => {
  const picture = path.join(root, 'fern.png');
  fs.writeFileSync(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]));
  for (const args of [['--no-tools', '--code', 'x'], ['--no-tools', '--web', 'x'], ['--no-tools', '--use-api-keys', 'x'],
    ['image', '--no-tools', 'a fern'], ['--no-tools', '--solo', 'claude', '-f', picture, 'x']]) {
    const result = run(args);
    assert.notEqual(result.status, 0, args.join(' ') + result.out);
    assert.match(result.stderr, args[0] === 'image' ? /no-tools/ : /cannot be used with --|is not a text file/, args.join(' '));
    assert.equal(turns(result.dir).length, 0, args.join(' '));
  }
});

test('an attached text file goes in as text', () => {
  const note = path.join(root, 'note.txt');
  fs.writeFileSync(note, 'note-line-5520');
  const result = run(['--no-tools', '--solo', 'claude', '-f', note, 'x']);
  assert.equal(result.status, 0, result.out);
  assert.match(fs.readFileSync(path.join(result.dir, 'prompt-1.md'), 'utf8'), /note-line-5520/);
});

test('request-based players are sent no web option and no tools', async () => {
  const { play } = require('../lib/match');
  for (const [id, kind] of [['anthropic', undefined], ['openai', undefined], ['gemini-api', undefined], ['local:pine', 'local']]) {
    const sent = [];
    const seat = { id, name: id, color: 'blue', ...(kind ? { kind, billing: 'local', runs_on: 'this computer' } : { api: true }),
      async play(options) { sent.push(options); return { text: 'Oak', session: null }; } };
    await play({ task: 'Name a tree', materials: [], left: id, right: id, leftAgent: seat, rightAgent: seat, code: false,
      web: true, webExplicit: true, noTools: true, turns: 1, solo: true, quiet: true, noAnim: true, noHistory: true,
      models: {}, efforts: {}, user: 'Ada', cwd: root, spar: 'spar', persistHistory: () => {} });
    assert.equal(sent.length, 1, id);
    assert.ok(!sent[0].web, id);
    assert.equal(sent[0].resume, null, id);
    assert.ok(!sent[0].recall && !sent[0].connector, id);
  }
});

test('OpenRouter: no plugins, and a model that always searches is refused', async () => {
  const server = require('node:child_process').spawn(process.execPath,
    [path.join(__dirname, 'fakes', 'openrouter-server.js'), root], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const port = await new Promise(resolve => server.stdout.once('data', data => resolve(String(data).trim())));
    const env = { OPENROUTER_API_KEY: 'sk-or-test', OPENROUTER_BASE_URL: 'http://127.0.0.1:' + port };
    const result = run(['--no-tools', '--solo', 'openrouter:fixture/grove', 'x'], { env });
    const sent = lines(root, 'or-requests.log');
    assert.equal(sent.length, 1, result.out);
    assert.equal(sent[0].plugins, null);
    for (const model of ['fixture/grove:online', 'perplexity/sonar', 'openrouter/auto', 'fixture/deep-research']) {
      const refused = run(['--no-tools', '--solo', 'openrouter:' + model, 'x'], { env });
      assert.equal(refused.status, 42, model + refused.out);
      assert.match(refused.stderr, /search/, model);
    }
    assert.equal(lines(root, 'or-requests.log').length, 1);
    const { alwaysSearches } = require('../lib/openrouter');
    for (const model of ['openai/gpt-4o-search-preview', 'openai/o3-deep-research', '@preset/pine']) assert.ok(alwaysSearches(model), model);
    // "research" inside a maker's name is not a search model.
    for (const model of ['nousresearch/hermes', 'fixture/grove']) assert.ok(!alwaysSearches(model), model);
  } finally { server.kill(); }
});

test('without --no-tools the launches are as before', () => {
  const result = run(['--solo', 'claude', 'x']);
  assert.equal(result.status, 0, result.out);
  const [args] = argsOf(result.dir, 'claude');
  assert.ok(included(args, ['--tools', 'Read,Glob,Grep,WebSearch', '--allowedTools', 'Read,Glob,Grep,WebSearch']), JSON.stringify(args));
  assert.ok(!result.out.includes(header));
});

test('the connector: plan_run, run and consult take tools: false', needsHub, async () => {
  const { openHub, addProject, addAccount, grant } = require('../lib/hub/store');
  const { initialize } = require('../lib/hub/runs');
  const dir = state();
  const hub = path.join(dir, 'hub');
  fs.mkdirSync(hub, { mode: 0o700 });
  const db = openHub(hub);
  const project = addProject(db, 'Test project', 'Project text');
  const account = addAccount(db, 'local', 'Caller');
  grant(db, account, project);
  initialize(db);
  const child = spawn(process.execPath, [spar, 'mcp', '--as', 'Caller'],
    { env: { ...process.env, FAKE_STATE: dir, SPAR_HUB_DIR: hub } });
  let id = 0, buffer = '';
  const waiting = new Map();
  child.stdout.on('data', data => {
    buffer += data;
    for (let at; (at = buffer.indexOf('\n')) >= 0;) {
      const reply = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      if (!reply.method) waiting.get(reply.id)?.(reply);
    }
  });
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  const closed = new Promise(resolve => child.once('close', resolve));
  const request = (method, params) => new Promise((resolve, reject) => {
    closed.then(() => reject(new Error('spar mcp closed: ' + errors.slice(-600))));
    waiting.set(++id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const tool = async (name, args) => {
    const { result } = await request('tools/call', { name: 'spar_' + name, arguments: args });
    const text = result.content[0].text;
    return result.isError ? { error: text } : JSON.parse(text);
  };
  try {
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    const planned = await tool('plan_run', { project, task: 'Name a tree', players: ['claude', 'gemini'], tools: false });
    assert.ok(planned.notices?.includes(geminiHeader), JSON.stringify(planned));
    assert.deepEqual(planned.disclosures.map(item => item.web), [false, true]);
    const alone = await tool('plan_run', { project, task: 'Name a tree', players: ['claude'], tools: false });
    assert.ok(alone.notices?.includes(header), JSON.stringify(alone));
    assert.match((await tool('plan_run', { project, task: 'x', players: ['claude'], tools: false, web: true })).error, /tools: false/);
    assert.match((await tool('plan_run', { project, task: 'x', players: ['gemini'], mode: 'relay', tools: false, web: false })).error,
      /cannot turn web search off/);
    assert.match((await tool('plan_run', { project, task: 'x', players: ['openrouter:perplexity/sonar'], tools: false })).error,
      /search|OpenRouter/i);
    for (const [name, args] of [['run', { players: ['claude'], task: 'Name a tree' }], ['consult', { player: 'claude', question: 'Name a tree' }]]) {
      const started = await tool(name, { project, ...args, tools: false, wait_seconds: 30, progress: false });
      assert.ok(started.run_id, name + JSON.stringify(started));
      const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(started.run_id);
      const record = JSON.parse(row.raw_json);
      assert.equal(record.no_tools, true, name);
      assert.ok(record.notices.includes(header), name);
    }
    assert.equal(argsOf(dir, 'claude').length, 2);
    for (const args of argsOf(dir, 'claude')) {
      assert.ok(included(args, claudeConnectorArgs(false)) && !args.includes('--mcp-config'), JSON.stringify(args));
    }
  } finally {
    child.stdin.end();
    await closed;
    db.close();
  }
});
