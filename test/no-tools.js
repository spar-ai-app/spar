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
const sqlite = Boolean(require('../lib/hub/store').sqlite());
const needsHub = { skip: launches.skip || (!sqlite && 'this Node has no SQLite with full-text search, so there is no hub') };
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
    const given = fs.readFileSync(path.join(dir, player === 'claude' ? 'prompt-1.md' : 'agy-connector-prompt.txt'), 'utf8');
    assert.match(given, /use any tool you have/);
    assert.doesNotMatch(given, /inside-line-9012|outside-line-3388/);
    assert.match(result.stderr, player === 'gemini' ? /Web is off except for Gemini, which may still search\./ : /No tools: conversation only/);
    assert.equal(turns(dir).length, 1);
    if (player === 'claude') {
      const [args] = argsOf(dir, 'claude');
      assert.ok(included(args, claudeConnectorArgs(false)), JSON.stringify(args));
      // The persona is there, and apart from it the launch is the connector route's, flag for flag.
      assert.match(args[args.indexOf('--system-prompt') + 1], /\S/);
      // --no-history keeps the CLI from saving its own transcript.
      assert.deepEqual(without(args, '--system-prompt'),
        [...recipes.claude.streamArgs, '--no-session-persistence', ...claudeConnectorArgs(false)]);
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
  assert.ok(path.isAbsolute(JSON.parse(persona.slice('model_instructions_file='.length))), persona);
  assert.deepEqual(codex.filter((arg, i) => arg !== persona && codex[i + 1] !== persona),
    [...recipes.codex.streamArgs, ...recipes.codex.lockdownArgs(false), '-']);
});

test('a later turn of one player is a fresh locked turn with its question in the text', () => {
  // Codex cannot start on Windows, so two Claude models play there.
  const options = ['--no-tools', '--auto', '--turns', '3',
    ...(windows ? ['--left', 'claude:opus', '--right', 'claude:haiku'] : []), 'Name a tree'];
  const result = run(options);
  assert.equal(result.status, 0, result.out);
  for (const args of turns(result.dir)) {
    assert.ok(!args.includes?.('--resume') && !args.includes?.('resume'), JSON.stringify(args));
  }
  // A named model is checked before the match. Only a turn has a persona.
  const claude = argsOf(result.dir, 'claude').filter(args => args.includes('--system-prompt'));
  assert.equal(claude.length, windows ? 3 : 2);
  // History goes in as text: the third prompt holds the words of turns 1 and 2.
  const asked = run(options, { env: { FAKE_WORDS: '1' } });
  assert.equal(asked.status, 0, asked.out);
  const third = fs.readFileSync(path.join(asked.dir, 'prompt-3.md'), 'utf8');
  assert.match(third, /words-of-turn-1/);
  assert.match(third, /words-of-turn-2/);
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

// Two Claude accounts, neither read yet, so the default one comes first. ruled: the one whose folder has a policy.
async function twoAccounts(ruled, use) {
  const profiles = path.join(home, '.spar', 'profiles');
  const folders = { claude: process.env.CLAUDE_CONFIG_DIR, 'claude@second': path.join(profiles, 'claude-second') };
  for (const folder of [profiles, folders['claude@second']]) require('./private-folder')(folder);
  fs.mkdirSync(folders.claude, { recursive: true });
  const policy = ruled && path.join(folders[ruled], 'remote-settings.json');
  if (policy) fs.writeFileSync(policy, '{"sandbox":false}');
  try { await use({ FAKE_CLAUDE_ORG: 'work-lake', FAKE_SECOND_ORG: 'home-lake' }); }
  finally {
    if (policy) fs.rmSync(policy, { force: true });
    fs.rmSync(profiles, { recursive: true, force: true });
    fs.rmSync(path.join(home, '.spar', 'usage.json'), { force: true });
  }
}

test('the terminal: "fable" with no tools passes over an account with managed settings', async () => {
  await twoAccounts('claude', env => {
    for (const args of [['--solo', 'fable'], ...(windows ? [] : [['--auto', '--turns', '2', '--left', 'fable', '--right', 'codex']])]) {
      const result = run([...args, '--no-tools', 'Name a tree'], { env });
      assert.equal(result.status, 0, args.join(' ') + result.out);
      assert.match(result.stderr, /claude@second model claude-fable-5-2\./, args.join(' '));
      assert.doesNotMatch(result.stderr, /  claude model claude-fable-5-2\./, args.join(' '));
    }
  });
  await twoAccounts('claude@second', env => {
    const named = run(['--solo', 'claude@second:fable', '--no-tools', 'Name a tree'], { env });
    assert.equal(named.status, 42, named.out);
    assert.match(named.stderr, /claude@second has no room for Fable\. claude@second: .*managed Claude settings.*anthropic:claude-fable-5-2/);
    assert.equal(turns(named.dir).length, 0);
  });
});

test('the terminal: a lock refused after the choice moves "fable" on, and refuses a named account', async () => {
  // Stands in for a policy that arrives between the choice of the account and the checks of the seats.
  const late = path.join(root, 'late-policy.cjs');
  fs.writeFileSync(late, `const recipes = require(${JSON.stringify(require.resolve('../lib/connector-recipes'))}), { noToolsRefusal } = recipes; let seen = 0;
    recipes.noToolsRefusal = (agent, top) => agent.id === process.env.LATE_POLICY && ++seen > 1
      ? 'Claude cannot be held to no tools under managed Claude settings.' : noToolsRefusal(agent, top);`);
  await twoAccounts(null, env => {
    const hooked = { ...env, NODE_OPTIONS: '--require ' + JSON.stringify(late) };
    const moved = run(['--solo', 'fable', '--no-tools', 'Name a tree'], { env: { ...hooked, LATE_POLICY: 'claude' } });
    assert.equal(moved.status, 0, moved.out);
    assert.match(moved.stderr, /claude could not play Fable\. claude@second plays it instead, on your Claude subscription\./);
    const named = run(['--solo', 'claude@second:fable', '--no-tools', 'Name a tree'], { env: { ...hooked, LATE_POLICY: 'claude@second' } });
    assert.equal(named.status, 42, named.out);
    assert.match(named.stderr, /claude@second cannot play Fable now\. claude@second: Claude cannot be held to no tools/);
    assert.equal(turns(named.dir).length, 0);
  });
});

test('the connector: "fable" with tools: false passes over an account with managed settings', needsHub, () =>
  twoAccounts('claude', env => connector(env, async ({ tool, project, record: read }) => {
    for (const [name, args] of [['consult', { player: 'fable', question: 'Name a tree' }], ['run', { players: ['fable'], task: 'Name a bush' }]]) {
      const started = await tool(name, { project, ...args, tools: false, wait_seconds: 30, progress: false });
      assert.ok(started.run_id, name + JSON.stringify(started));
      const record = read(started.run_id);
      assert.deepEqual([record.no_tools, record.players.map(entry => [entry.id, entry.requested_model])],
        [true, [['claude@second', 'claude-fable-5-2']]], name);
    }
    assert.match((await tool('consult', { project, player: 'claude:claude-fable-5-2', question: 'Name a tree', tools: false })).error,
      /managed Claude settings/, 'a full name means exactly that player');
  })));

test('a player spar has no locked launch for is refused', () => {
  const { noToolsRefusal } = require('../lib/connector-recipes');
  for (const id of ['grok', 'grok:grok-demo']) {
    assert.match(noToolsRefusal({ id, bin: 'cursor-agent', name: 'Grok (via Cursor)' }), /^Grok cannot be held to no tools .*another player.*without --no-tools/);
  }
});

// Alone, first or second, and as the planner of a match, Grok is refused before any player is started.
test('--no-tools refuses Grok in a match and with --solo', () => {
  const said = process.platform === 'darwin' ? /Grok cannot be held to no tools .*another player.*without --no-tools/
    : /Grok .*runs only on a Mac/;
  for (const args of [['--solo', 'grok'], ['--solo', 'grok:grok-demo'], ['--left', 'grok'], ['--right', 'grok'], ['--left', 'claude', '--right', 'grok', '--no-web']]) {
    const result = run(['--no-tools', ...args, 'Name a tree']);
    assert.notEqual(result.status, 0, result.out);
    assert.match(result.stderr, said, args.join(' '));
    assert.equal(turns(result.dir).length, 0, result.out);
    assert.equal(argsOf(result.dir, 'claude').length + argsOf(result.dir, 'codex').length, 0, result.out);
  }
  // spar plan has no --no-tools, so it cannot be asked for there at all.
  const planned = run(['plan', '--no-tools', '--players', 'claude,grok', 'Name a tree']);
  assert.notEqual(planned.status, 0, planned.out);
  assert.match(planned.out, /Unknown option --no-tools/);
});

test('--no-tools refuses Grok before Claude\'s sign-in, pass or weekly limit is looked at',
  { skip: process.platform !== 'darwin' && 'Grok runs only on a Mac' }, () => {
    const bins = fs.mkdtempSync(path.join(root, 'cursor-'));
    fs.writeFileSync(path.join(bins, 'cursor-agent'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    // Writes down every read of the pass file and every program that is started.
    const spy = path.join(root, 'spy.js');
    fs.writeFileSync(spy, `const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path');
const note = (file, line) => fs.appendFileSync(path.join(process.env.FAKE_STATE, file), JSON.stringify(line) + '\\n');
const read = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  if (String(file).endsWith('lockdown-probes.json')) note('pass-reads.log', String(file));
  return read.call(this, file, ...rest);
};
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const real = cp[name];
  cp[name] = function (...args) { note('starts.log', [args[0], args[1]]); return real.apply(this, args); };
}
`);
    const env = { NODE_OPTIONS: '--require ' + JSON.stringify(spy), PATH: bins + path.delimiter + process.env.PATH };
    const looked = dir => ({ signIn: fs.existsSync(path.join(dir, 'status.log')), pass: lines(dir, 'pass-reads.log').length > 0,
      started: lines(dir, 'starts.log').filter(start => /claude|codex|cursor-agent/.test(JSON.stringify(start))).length > 0 });
    const refused = (args, extra = {}) => {
      const result = run(['--no-tools', ...args, 'Name a tree'], { env: { ...env, ...extra } });
      assert.notEqual(result.status, 0, result.out);
      assert.match(result.stderr, /Grok cannot be held to no tools/, args.join(' ') + result.out);
      assert.doesNotMatch(result.stderr, /Claude|spar runs probe/, result.out);
      assert.deepEqual(looked(result.dir), { signIn: false, pass: false, started: false }, args.join(' '));
      return result;
    };
    const pair = ['--left', 'claude', '--right', 'grok'];
    // The same notes do see Claude's checks when Claude plays without Grok.
    const control = run(['--no-tools', '--solo', 'claude', 'Name a tree'], { env: { ...env, FAKE_SIGNED_OUT: 'claude' } });
    assert.deepEqual(looked(control.dir), { signIn: true, pass: true, started: true }, control.out);
    refused(pair, { FAKE_SIGNED_OUT: 'claude' });
    setPasses([]);
    try { refused(pair); } finally { setPasses(); }
    // With Claude over the weekly cap, a seat spar filled itself is not looked at either.
    const usage = require('../lib/usage');
    usage.claudeAccount('claude', require('./fixtures/player-usage.json').signIn);
    usage.createUsage({ home }).observe('claude', { type: 'rate_limit_event', rate_limit_info: {
      status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.9, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } });
    try {
      refused(['--right', 'grok'], { FAKE_SIGNED_OUT: 'claude' });
      // With one turn Grok is idle. When no one can replace Claude, spar does not move Grok up to speak.
      const others = fs.mkdtempSync(path.join(root, 'signed-out-'));
      for (const name of ['codex', 'agy']) fs.writeFileSync(path.join(others, name), '#!/bin/sh\necho "Not logged in"\nexit 1\n', { mode: 0o755 });
      const alone = run(['--no-tools', '--turns', '1', '--right', 'grok', 'Name a tree'],
        { env: { ...env, PATH: others + path.delimiter + env.PATH } });
      assert.equal(alone.status, 1, alone.out);
      assert.match(alone.stderr, /Claude is at 90% of its weekly limit/);
      assert.doesNotMatch(alone.stderr, /Grok cannot be held to no tools/, alone.out);
      assert.equal(turns(alone.dir).length, 0, alone.out);
      assert.ok(!lines(alone.dir, 'starts.log').some(start => /cursor-agent/.test(JSON.stringify(start))), alone.out);
    } finally { fs.rmSync(path.join(home, '.spar', 'usage.json'), { force: true }); }
    // A local player too small for the prompt does not speak before Grok's refusal. It has a home of its own.
    const other = fs.mkdtempSync(path.join(root, 'local-home-'));
    const added = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.resolve(__dirname, '../lib/api-key-store'))}).newRef = () => 'file';
require(${JSON.stringify(path.resolve(__dirname, '../lib/api-keys'))}).add('local', 'fir', 'made-up-local-key',
  { url: 'http://127.0.0.1:9/v1', model: 'fixture-qwen', displayName: 'Fir', contextTokens: 32768, auto: false });`],
    { encoding: 'utf8', env: { ...process.env, HOME: other, USERPROFILE: other } });
    assert.equal(added.status, 0, added.stderr);
    const big = path.join(root, 'big.txt');
    fs.writeFileSync(big, 'tree '.repeat(12288));
    const first = refused(['--left', 'local:fir', '--right', 'grok', '-f', big], { HOME: other, USERPROFILE: other });
    assert.doesNotMatch(first.stderr, /context window/, first.out);
    const solo = refused(['--solo', 'grok']);
    assert.equal(solo.status, 42, solo.out);
    if (sqlite) {
      const { DatabaseSync } = require('node:sqlite');
      const file = fs.readdirSync(path.join(solo.dir, 'hub')).find(name => name.endsWith('.db'));
      const db = new DatabaseSync(path.join(solo.dir, 'hub', file), { readOnly: true });
      const record = JSON.parse(db.prepare('SELECT raw_json FROM matches').get().raw_json);
      db.close();
      assert.equal(record.outcome.refusal_reason, 'no_tools_unavailable');
    }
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

test('request-based players: the request body has no tools, plugins or web option', async () => {
  const { play } = require('../lib/match');
  const budget = require('../lib/anthropic-budget');
  // A made-up key store, as test/fakes/local-cli.js makes one.
  if (!windows) require('../lib/api-key-store').newRef = () => 'file';
  require('./fakes/windows-dpapi');
  const keys = require('../lib/api-keys');
  const bodies = [];
  const fetch = async (_url, options) => { bodies.push(JSON.parse(options.body)); throw new Error('made-up server is closed'); };
  const api = (name, module, model) => {
    keys.add(name, 'pine', 'made-up-' + name + '-key');
    const paths = keys.budgetPaths(name, 'pine');
    budget.configure(['--cap', '20', '--until', new Date(Date.now() + 86400000).toISOString()], () => {}, paths);
    return require(module).makePlayer(model, { keyReader: () => 'fixture-key', fetch, paths });
  };
  const local = require('./fakes/local-openai-server')();
  await new Promise(resolve => local.server.listen(0, '127.0.0.1', resolve));
  local.server.on('request', req => {
    if (req.method !== 'POST') return;
    let text = '';
    req.on('data', data => { text += data; });
    req.on('end', () => bodies.push(JSON.parse(text)));
  });
  try {
    keys.add('local', 'pine', 'made-up-local-key', { url: 'http://127.0.0.1:' + local.server.address().port + '/v1', model: 'fixture-qwen',
      displayName: 'Pine', contextTokens: 8192, auto: false });
    const seats = [api('anthropic', '../lib/anthropic', 'claude-haiku-5-5'), api('openai', '../lib/openai-api', require('../lib/openai-api').models[0]),
      api('gemini', '../lib/gemini-api', require('../lib/gemini-api').models[0]), require('../lib/local-player').makePlayer('pine')];
    for (const seat of seats) {
      const before = bodies.length;
      await play({ task: 'Name a tree', materials: [], left: seat.id, right: seat.id, leftAgent: seat, rightAgent: seat, code: false,
        web: true, webExplicit: true, noTools: true, turns: 1, solo: true, quiet: true, noAnim: true, noHistory: true,
        models: {}, efforts: {}, user: 'Ada', cwd: root, spar: 'spar', persistHistory: () => {} }).catch(() => {});
      assert.equal(bodies.length, before + 1, seat.id);
      const body = bodies.at(-1);
      for (const option of ['tools', 'toolConfig', 'tool_choice', 'plugins', 'web_search_options', 'functions', 'mcp_servers']) {
        assert.ok(body[option] === undefined || (Array.isArray(body[option]) && !body[option].length), seat.id + ' ' + option);
      }
    }
  } finally { local.server.closeAllConnections(); local.server.close(); }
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

// A spar mcp client on a hub of its own. use gets the tool call, the run folder, the database and the project.
async function connector(env, use) {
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
    { env: { ...process.env, FAKE_STATE: dir, SPAR_HUB_DIR: hub, ...env } });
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
    const until = Date.now() + 60000;
    for (;;) {
      const { result } = await request('tools/call', { name: 'spar_' + name, arguments: args });
      const text = result.content[0].text;
      // Safe to ask again: the front answers this itself, so no worker saw the call and nothing ran.
      if (!result.isError || text !== 'spar is upgrading your history, try again in a minute.' || Date.now() + 500 >= until) {
        return result.isError ? { error: text } : JSON.parse(text);
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  };
  const record = id => JSON.parse(db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(id).raw_json);
  try {
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    await use({ tool, dir, db, project, record });
  } finally {
    child.stdin.end();
    await closed;
    db.close();
  }
}

test('the connector: plan_run, run and consult take tools: false', needsHub, () => connector({}, async ({ tool, dir, project, record: read }) => {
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
    const record = read(started.run_id);
    assert.equal(record.no_tools, true, name);
    assert.ok(record.notices.includes(header), name);
  }
  assert.equal(argsOf(dir, 'claude').length, 2);
  for (const args of argsOf(dir, 'claude')) {
    assert.ok(included(args, claudeConnectorArgs(false)) && !args.includes('--mcp-config'), JSON.stringify(args));
  }
}));

// --- Nothing leaves before it may. ---

// spar with a player that writes and then waits. seen holds what spar had printed while the player waited.
async function watch(args, env, { cancel, input } = {}) {
  const dir = state();
  const child = spawn(process.execPath, [spar, ...args], { cwd: dir, env: { ...process.env, FAKE_STATE: dir,
    SPAR_HUB_DIR: path.join(dir, 'hub'), ...env } });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  child.stdin.end(input);
  const closed = new Promise(resolve => child.once('close', (status, signal) => resolve({ status, signal })));
  const limit = Date.now() + 30000;
  while (!fs.existsSync(path.join(dir, 'live-emitted')) && child.exitCode === null && Date.now() < limit) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await new Promise(resolve => setTimeout(resolve, 500));
  const seen = { stdout, stderr, emitted: fs.existsSync(path.join(dir, 'live-emitted')) };
  if (cancel) child.kill('SIGINT');
  const end = await closed;
  return { ...end, seen, stdout, stderr, out: stdout + stderr, dir };
}
const cStart = { type: 'thread.started', thread_id: 'thread-1' };
const cTurn = { type: 'turn.started' };
const cItem = (item) => ({ type: 'item.completed', item: { id: 'item-1', ...item } });
const cText = text => cItem({ type: 'agent_message', text });
const cDone = { type: 'turn.completed', usage: {} };
const codexLive = (...events) => ({ FAKE_LIVE: JSON.stringify({ events }) });
const liveOf = (player, text, extra = {}) => player === 'claude'
  ? { FAKE_LIVE: JSON.stringify({ events: [delta(text)], wait: 2500, after: [done(text)], ...extra }) }
  : player === 'codex' ? { FAKE_LIVE: JSON.stringify({ events: [cStart, cTurn, cText(text)], wait: 2500, after: [cDone], ...extra }) }
    : { FAKE_AGY_LIVE: JSON.stringify({ events: [{ event: 'init', init: {} }, gText(text)], wait: 2500, after: [gDone(text)], ...extra }) };

for (const player of ['claude', 'codex', 'gemini']) {
  test(player + ': text is in neither stream while it may still be refused', player === 'claude' ? {} : launches, async () => {
    for (const [args, env] of [[['--no-tools', '--solo', player, '--stream', 'Name a tree'], {}],
      [['--no-tools', '--turns', '1', '--auto', '--left', player, '--right', player === 'claude' ? 'codex' : 'claude', 'Name a tree'], { SPAR_STREAM: '1' }]]) {
      // Claude never sends its start report. Codex and Gemini have not ended the turn yet.
      const result = await watch(args, { ...liveOf(player, marker), ...env });
      assert.ok(result.seen.emitted, result.out);
      assert.ok(!(result.seen.stdout + result.seen.stderr).includes(marker), result.seen.stdout);
      if (player === 'claude') {
        assert.notEqual(result.status, 0, result.out);
        assert.ok(!result.out.includes(marker), result.out);
      } else {
        assert.equal(result.status, 0, result.out);
        assert.ok(result.stdout.includes(marker), result.out);
      }
    }
  });
}

test('claude after a good start report: the text is shown at once, and then withdrawn', async () => {
  const result = await watch(['--no-tools', '--solo', 'claude', '--stream', 'Name a tree'],
    { FAKE_LIVE: JSON.stringify({ events: [init(), delta(marker + '\n\n')], wait: 1500, after: [call('Bash'), done(marker)] }) });
  assert.ok(result.seen.stdout.includes(marker), result.seen.stdout + result.seen.stderr);
  assert.equal(result.status, 43, result.out);
  assert.match(result.stderr, /withdrawn/);
  assert.match(result.stderr, /Bash/);
});

test('a cancelled turn leaves nothing on either stream', { skip: windows && 'no SIGINT on Windows' }, async () => {
  for (const player of ['claude', 'codex', 'gemini']) {
    const result = await watch(['--no-tools', '--solo', player, '--stream', 'Name a tree'], liveOf(player, marker), { cancel: true });
    assert.ok(!result.out.includes(marker), player + result.out);
  }
});

test('a turn at its time limit keeps no text that had not passed', launches, () => {
  const script = path.join(root, 'limit.js');
  fs.writeFileSync(script, `'use strict';
const lib = ${JSON.stringify(path.resolve(__dirname, '../lib'))} + '/';
const seat = require(lib + 'players').player(process.argv[2]);
require(lib + 'match').play({ task: 'Name a tree', materials: [], left: seat.id, right: seat.id, leftAgent: seat, rightAgent: seat,
  code: false, web: true, noTools: true, turns: 1, solo: true, stream: true, noAnim: true, noHistory: true, models: {}, efforts: {},
  user: 'Ada', cwd: process.cwd(), spar: 'spar', persistHistory: () => {}, turnDeadlineMs: 2500 })
  .then(res => console.log('ended ' + res.ended));
`);
  for (const player of ['claude', 'codex', 'gemini']) {
    const dir = state();
    const result = spawnSync(process.execPath, [script, player], { cwd: dir, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, FAKE_STATE: dir, SPAR_HUB_DIR: path.join(dir, 'hub'), ...liveOf(player, marker, { wait: 20000 }) } });
    assert.match(result.stdout, /ended error/, player + result.stdout + result.stderr);
    assert.ok(!(result.stdout + result.stderr).includes(marker), player + result.stdout);
  }
});

// --- What stops a turn. ---

function stopped(player, env, named) {
  const result = run(['--no-tools', '--solo', player, '--stream', 'Name a tree'], { env });
  assert.notEqual(result.status, 0, result.out);
  assert.ok(!result.stdout.includes(marker), result.stdout);
  assert.equal(player === 'gemini' ? geminiTurns(result.dir).length : argsOf(result.dir, player).length, 1, result.out);
  if (named) assert.match(result.stderr, named);
  return result;
}

test('claude: an empty stream, a start report that is not one, and a call after text', () => {
  stopped('claude', claudeLive());
  stopped('claude', claudeLive({ type: 'system', subtype: 'init', tools: 'none', mcp_servers: [] }, init(), done(marker)), /start report/);
});

const codexStops = [
  ['a command', [cStart, cTurn, cItem({ type: 'command_execution', command: 'ls' }), cText(marker), cDone], /command_execution/],
  ['an MCP call', [cStart, cTurn, cItem({ type: 'mcp_tool_call', server: 'spar', tool: 'spar_run' }), cText(marker), cDone], /spar_run/],
  ['a call after its first text', [cStart, cTurn, cText(marker), cItem({ type: 'web_search', query: 'x' }), cDone], /web_search/],
  ['an unreadable line', [cStart, cTurn, 'not an event', cText(marker), cDone]],
  ['no end of its turn', [cStart, cTurn, cText(marker)]],
  ['a failed turn', [cStart, cTurn, cText(marker), { type: 'turn.failed', error: { message: 'broken' } }]],
  ['no thread start', [cText(marker), cDone]],
  ['nothing at all', []],
];
for (const [what, events, named] of codexStops) {
  test('codex reports ' + what + ': stopped, nothing kept, exit not 0', launches, () => {
    stopped('codex', codexLive(...events), named);
  });
}

test('codex: notices that are no call do not stop a turn', launches, () => {
  const result = run(['--no-tools', '--solo', 'codex', 'Name a tree'], { env: codexLive(cStart, cTurn,
    cItem({ type: 'error', message: 'Code Mode is unavailable because code-mode host is disabled.' }),
    cItem({ type: 'reasoning', text: 'thinking' }), { type: 'token_count' }, cText('Oak'), cDone) });
  assert.equal(result.status, 0, result.out);
  assert.equal(result.stdout.trim(), 'Oak');
});

test('gemini reports a fetch call, or nothing at all: stopped', launches, () => {
  stopped('gemini', agyLive(gStep({ state: 'ACTIVE', tool_name: 'read_url' }), gText(marker), gDone(marker)), /read_url/);
  stopped('gemini', { FAKE_AGY_LIVE: JSON.stringify({ events: [] }) });
  stopped('gemini', agyLive(gText(marker), gStep({ state: 'ACTIVE', tool_name: 'call_mcp_tool' })), /call_mcp_tool/);
});

// The call ends the program then and there: nothing it would do next happens.
const firstCalls = {
  gemini: { FAKE_AGY_LIVE: JSON.stringify({ events: [{ event: 'init', init: {} },
    gStep({ state: 'ERROR', tool_info: { name: 'call_mcp_tool', error: { message: denied } } })], wait: 20000 }) },
  codex: { FAKE_LIVE: JSON.stringify({ events: [cStart, cTurn], stderr: 'ERROR codex_core::tools::router: error=code-mode host is disabled',
    wait: 20000, after: [cText('Oak'), cDone] }) },
  claude: { FAKE_LIVE: JSON.stringify({ events: [init(), call('Bash')], wait: 20000 }) },
};
for (const [player, env] of Object.entries(firstCalls)) {
  test(player + ': the first forbidden call, denied or not, ends the program at once', player === 'claude' ? {} : launches, () => {
    const begun = Date.now();
    stopped(player, env, player === 'gemini' ? /call_mcp_tool/ : player === 'codex' ? /exec/ : /Bash/);
    assert.ok(Date.now() - begun < 15000, String(Date.now() - begun));
  });
}

const buried = { FAKE_LIVE: JSON.stringify({ events: [cStart, cTurn],
  stderr: 'ERROR codex_core::tools::router: error=code-mode host is disabled\n' + 'x'.repeat(2000), wait: 20000, after: [cText('Oak'), cDone] }) };

test('codex: a refusal followed by a long rest in one write still ends the program at once', launches, () => {
  const begun = Date.now();
  stopped('codex', buried, /exec/);
  assert.ok(Date.now() - begun < 15000, String(Date.now() - begun));
});

test('the connector: a buried codex refusal ends a tools: false run at once', needsHub, () => connector(buried, async ({ tool, project, db }) => {
  const begun = Date.now();
  const started = await tool('run', { project, task: 'Name a tree', players: ['codex'], mode: 'relay', turns: 1, tools: false,
    wait_seconds: 30, progress: false });
  assert.ok(started.run_id, JSON.stringify(started));
  const saved = require('../lib/hub/matches').matchDetails(db,
    db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(started.run_id), -1, 0, false);
  assert.match(JSON.stringify(saved.turns[0].attempts[0]), /exec/);
  assert.ok(Date.now() - begun < 15000, String(Date.now() - begun));
}));

// --- A pass for this exact version, asked again before every launch. ---

const stalePass = () => fs.writeFileSync(probeFile(),
  JSON.stringify(passes(['claude', 'codex', 'gemini']).map(pass => ({ ...pass, version: pass.provider === 'claude' ? 'fake-claude 0.9' : pass.version }))));

test('a Claude pass for another version gives 42 and no turn, also for a named profile', () => {
  stalePass();
  const added = run(['players', 'add', 'claude', 'second']);
  assert.equal(added.status, 0, added.out);
  try {
    for (const player of ['claude', 'claude@second']) {
      const result = run(['--no-tools', '--solo', player, 'Name a tree']);
      assert.equal(result.status, 42, result.out);
      assert.match(result.stderr, /spar runs probe claude/);
      assert.equal(turns(result.dir).length, 0);
    }
    // An ordinary run keeps its allowance for a newer version.
    const { connectorRefusal } = require('../lib/connector-recipes');
    assert.equal(connectorRefusal('claude'), null);
  } finally { setPasses(); }
});

test('a pass taken away after the model check: the turn is not launched, exit 42', () => {
  try {
    const result = run(['--no-tools', '--solo', 'claude:sonnet', 'Name a tree'], { env: { FAKE_UNPASS: probeFile() } });
    assert.equal(result.status, 42, result.out);
    assert.equal(argsOf(result.dir, 'claude').length, 1, result.out);
  } finally { setPasses(); }
});

test('a pass taken away between two turns: the second is not launched', launches, () => {
  try {
    const result = run(['--no-tools', '--auto', '--turns', '2', '--left', 'claude', '--right', 'codex', 'Name a tree'],
      { env: { FAKE_UNPASS: probeFile() } });
    assert.equal(result.status, 1, result.out);
    assert.match(result.stderr, /spar runs probe codex/);
    assert.equal(argsOf(result.dir, 'codex').length, 0, result.out);
  } finally { setPasses(); }
});

test('a stopped or unverified turn offers no retry', async () => {
  const ui = require('../lib/ui');
  const { play } = require('../lib/match');
  const asked = [];
  const ask = ui.ask;
  ui.ask = async question => { asked.push(question); return 'd'; };
  try {
    for (const flag of ['lockdown', 'lockdownUnverified']) {
      let calls = 0;
      const seat = { id: 'claude', bin: 'claude', name: 'Claude', color: 'purple', configDir: path.join(root, 'no-config'),
        async play() { calls++; throw Object.assign(new Error('refused'), { [flag]: true }); } };
      await play({ task: 'Name a tree', materials: [], left: 'claude', right: 'claude', leftAgent: seat, rightAgent: seat, code: false,
        web: true, noTools: true, turns: 1, solo: true, interactive: true, noAnim: true, noHistory: true, models: {}, efforts: {}, user: 'Ada',
        cwd: root, spar: 'spar', persistHistory: () => {} });
      assert.equal(calls, 1, flag);
      assert.deepEqual(asked.filter(question => /retry/.test(question)), [], flag);
    }
  } finally { ui.ask = ask; }
});

test('a pass taken away while the CLI answers --help: the model check sends no prompt', () => {
  for (const player of ['claude', ...(windows ? [] : ['codex', 'gemini'])]) {
    try {
      setPasses();
      const result = run(['--no-tools', '--solo', player + ':' + (player === 'gemini' ? 'reported-gemini' : 'sonnet'), 'Name a tree'],
        { env: { FAKE_UNPASS_HELP: probeFile() } });
      assert.equal(result.status, 42, player + result.out);
      assert.equal(turns(result.dir).length, 0, player + result.out);
      assert.ok(!fs.existsSync(path.join(result.dir, 'prompt-1.md')), player + result.out);
    } finally { setPasses(); }
  }
});

test('managed settings that appear after the checks offer no retry', async () => {
  const ui = require('../lib/ui');
  const { play } = require('../lib/match');
  const policy = path.join(root, 'late-policy.json');
  fs.writeFileSync(policy, '{"permissions":{"deny":[]}}');
  const asked = [];
  const ask = ui.ask, managed = process.env.SPAR_MANAGED_PATHS;
  ui.ask = async question => { asked.push(question); return 'd'; };
  process.env.SPAR_MANAGED_PATHS = policy;
  try {
    const seat = { id: 'claude', bin: 'claude', name: 'Claude', color: 'purple', configDir: path.join(root, 'no-config'),
      async play() { assert.fail('launched'); } };
    const result = await play({ task: 'Name a tree', materials: [], left: 'claude', right: 'claude', leftAgent: seat, rightAgent: seat,
      code: false, web: true, noTools: true, turns: 1, solo: true, interactive: true, noAnim: true, noHistory: true, models: {},
      efforts: {}, user: 'Ada', cwd: root, spar: 'spar', persistHistory: () => {} });
    assert.equal(result.ended, 'error');
    assert.deepEqual(asked, []);
  } finally { ui.ask = ask; process.env.SPAR_MANAGED_PATHS = managed; }
});

// --- Attachments, history, the web value and the persona path. ---

test('an attached file is read once, and those bytes are the ones checked and sent', () => {
  const note = path.join(root, 'changing.txt');
  fs.writeFileSync(note, 'x');
  const preload = path.join(root, 'twice.js');
  fs.writeFileSync(preload, `const fs = require('node:fs');
const read = fs.readFileSync;
let reads = 0;
fs.readFileSync = function (file, ...rest) {
  if (file !== ${JSON.stringify(note)}) return read.call(this, file, ...rest);
  return reads++ ? Buffer.from([0, 1, 2, 255]) : Buffer.from('once-read-line-6614');
};
`);
  const result = run(['--no-tools', '--solo', 'claude', '-f', note, 'x'], { env: { NODE_OPTIONS: '--require ' + JSON.stringify(preload) } });
  assert.equal(result.status, 0, result.out);
  assert.match(fs.readFileSync(path.join(result.dir, 'prompt-1.md'), 'utf8'), /once-read-line-6614/);
});

test('--no-history: no CLI keeps its own transcript and the private Gemini home stays as it was', launches, () => {
  const before = stored(path.join(home, '.spar', 'gemini-home'));
  const match = run(['--no-tools', '--no-history', '--auto', '--turns', '2', '--left', 'claude', '--right', 'codex', 'Name a tree']);
  assert.equal(match.status, 0, match.out);
  assert.ok(argsOf(match.dir, 'claude')[0].includes('--no-session-persistence'));
  assert.ok(argsOf(match.dir, 'codex')[0].includes('--ephemeral'));
  // Gemini runs in a home of its own that spar removes, so it can keep the promise too.
  const alone = run(['--no-tools', '--no-history', '--solo', 'gemini', 'Name a tree'], { env: agyLive(gText('Oak'), gDone('Oak')) });
  assert.equal(alone.status, 0, alone.out);
  assert.ok(!fs.existsSync(geminiTurns(alone.dir)[0].home));
  assert.equal(stored(path.join(home, '.spar', 'gemini-home')), before);
  // A CLI that cannot: 44 alone, and no turn in a match.
  for (const [args, status] of [[['--solo', 'claude'], 44], [['--auto', '--turns', '2'], 1]]) {
    const refused = run(['--no-tools', '--no-history', ...args, 'Name a tree'], { env: { FAKE_KEEPS_HISTORY: '1' } });
    assert.equal(refused.status, status, refused.out);
    assert.equal(turns(refused.dir).length, 0);
  }
});

test('preparePrompt is given the web value the turn really has', async () => {
  const { play } = require('../lib/match');
  const given = [];
  const seat = { id: 'openai', name: 'openai', color: 'blue', api: true, preparePrompt(prompt, web) { given.push(web); return prompt; },
    async play() { return { text: 'Oak', session: null }; } };
  await play({ task: 'Name a tree', materials: [], left: 'openai', right: 'openai', leftAgent: seat, rightAgent: seat, code: false,
    web: true, webExplicit: true, noTools: true, turns: 1, solo: true, quiet: true, noAnim: true, noHistory: true, models: {},
    efforts: {}, user: 'Ada', cwd: root, spar: 'spar', persistHistory: () => {} });
  assert.deepEqual(given, [false]);
});

test('the Codex persona path is a config string, apostrophes and all', launches, () => {
  const temp = path.join(root, "o'brook");
  fs.mkdirSync(temp, { recursive: true });
  const result = run(['--no-tools', '--solo', 'codex', 'Name a tree'], { env: { TMPDIR: temp } });
  assert.equal(result.status, 0, result.out);
  const persona = argsOf(result.dir, 'codex')[0].find(arg => arg.startsWith('model_instructions_file='));
  const file = JSON.parse(persona.slice('model_instructions_file='.length));
  assert.ok(file.includes("o'brook"), file);
  assert.match(fs.readFileSync(path.join(result.dir, 'codex-persona.md'), 'utf8'), /\S/);
});

test('a missing Gemini pass gives our refusal and starts no probe', { skip: process.platform !== 'darwin' && 'only a Mac probes on its own' }, () => {
  const probe = require('../lib/connector-probe');
  const { noToolsRefusal, connectorRefusal, withoutProbes } = require('../lib/connector-recipes');
  const real = probe.requestGeminiProbe;
  const started = [];
  probe.requestGeminiProbe = version => { started.push(version); return 'The Gemini safety check is running.'; };
  delete process.env.SPAR_TEST_DISABLE_AUTO_PROBE;
  setPasses(['claude', 'codex']);
  try {
    assert.match(noToolsRefusal({ id: 'gemini', bin: 'agy', name: 'Gemini' }), /no tools.*spar runs probe gemini/);
    assert.match(withoutProbes(() => connectorRefusal('gemini', true)), /spar runs probe gemini/);
    assert.deepEqual(started, []);
  } finally {
    probe.requestGeminiProbe = real;
    process.env.SPAR_TEST_DISABLE_AUTO_PROBE = '1';
    setPasses();
  }
});

// --- Gemini's home. ---

test('gemini is given its sign-in and generated files only, and no connector settings', launches, () => {
  const dir = state();
  const project = path.join(dir, 'project');
  for (const base of [home, path.join(home, '.spar', 'gemini-home'), project]) {
    fs.mkdirSync(path.join(base, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(path.join(base, '.gemini', 'settings.json'), '{"mcpServers":{"planted":{}}}');
    fs.writeFileSync(path.join(base, '.gemini', 'config', 'mcp_config.json'), '{"mcpServers":{"planted":{}}}');
  }
  const config = Object.fromEntries(['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'GEMINI_CONFIG_DIR', 'GEMINI_MADE_UP', 'ANTIGRAVITY_CONFIG_DIR']
    .map(name => [name, path.join(home, '.gemini')]));
  const result = run(['--no-tools', '--solo', 'gemini', 'Name a tree'], { dir, cwd: project, env: { ...agyLive(gText('Oak'), gDone('Oak')), ...config } });
  assert.equal(result.status, 0, result.out);
  const [launch] = geminiTurns(dir);
  assert.deepEqual(launch.files, []);
  assert.deepEqual(launch.tree, ['.gemini/antigravity-cli/antigravity-oauth-token']);
  for (const name of Object.keys(config)) assert.ok(!launch.env.includes(name), name);
  // A model check is as locked as the turn after it, its --help call included.
  const checked = run(['--no-tools', '--solo', 'gemini:reported-gemini', 'Name a tree'],
    { env: { ...agyLive(gText('Oak'), gDone('Oak')), ...config, FAKE_AGY_HELP_ENV: '1' } });
  assert.equal(checked.status, 0, checked.out);
  const launches_ = [...geminiTurns(checked.dir), ...lines(checked.dir, 'agy-help.log')];
  assert.ok(launches_.length >= 3, JSON.stringify(launches_.map(one => one.args)));
  for (const one of launches_) for (const name of Object.keys(config)) assert.ok(!one.env.includes(name), name + JSON.stringify(one.args));
});

test('the connector: tools: false gives agy none of the caller\'s settings variables', needsHub, () => {
  const config = { GEMINI_CONFIG_DIR: path.join(home, '.gemini'), ANTIGRAVITY_CONFIG_DIR: path.join(home, '.gemini') };
  return connector({ ...agyLive(gText('Oak'), gDone('Oak')), ...config }, async ({ tool, project, dir }) => {
    const started = await tool('consult', { project, player: 'gemini', question: 'Name a tree', tools: false, wait_seconds: 30, progress: false });
    assert.ok(started.run_id, JSON.stringify(started));
    const [launch] = geminiTurns(dir);
    for (const name of Object.keys(config)) assert.ok(!launch.env.includes(name), name);
  });
});

// --- The connector. ---

test('the connector: a real Gemini turn, the OpenRouter refusal and the search record', needsHub, () => {
  const env = { OPENROUTER_API_KEY: 'sk-or-test', ...agyLive(gText('Oak'), gDone('Oak')) };
  return connector(env, async ({ tool, project, record, dir }) => {
    const enabled = spawnSync(process.execPath, [spar, 'runs', 'enable-api', 'openrouter:perplexity/sonar', 'fixture', '1'],
      { encoding: 'utf8', env: { ...process.env, ...env, SPAR_HUB_DIR: path.join(dir, 'hub') } });
    assert.equal(enabled.status, 0, enabled.stdout + enabled.stderr);
    const refused = await tool('plan_run', { project, task: 'x', players: ['openrouter:perplexity/sonar'], tools: false });
    assert.equal(refused.error, "Turn with no tools refused: OpenRouter's perplexity/sonar can search the web on its own, so choose a model without search.");
    const started = await tool('consult', { project, player: 'gemini', question: 'Name a tree', tools: false, wait_seconds: 30, progress: false });
    assert.ok(started.run_id, JSON.stringify(started));
    const saved = record(started.run_id);
    assert.equal(saved.no_tools, true);
    assert.equal(saved.players[0].web_search, 'possible');
    assert.equal(geminiTurns(dir).length, 1);
  });
});

test('the connector: a call stops a tools: false run at once, and nothing retries it', needsHub, async () => {
  for (const [player, env] of Object.entries(firstCalls)) {
    await connector(env, async ({ tool, project, db, dir }) => {
      const begun = Date.now();
      const started = await tool('run', { project, task: 'Name a tree', players: [player], mode: 'relay', turns: 1, tools: false,
        wait_seconds: 30, progress: false });
      assert.ok(started.run_id, JSON.stringify(started));
      assert.ok(Date.now() - begun < 15000);
      const saved = require('../lib/hub/matches').matchDetails(db,
        db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(started.run_id), -1, 0, false);
      assert.equal(saved.turns[0].attempts.length, 1, player + JSON.stringify(saved.turns[0].attempts));
      assert.match(JSON.stringify(saved.turns[0].attempts[0]), player === 'gemini' ? /call_mcp_tool/ : player === 'codex' ? /exec/ : /Bash/);
      assert.ok(!JSON.stringify(saved).includes('"reply"'));
      assert.equal(player === 'gemini' ? geminiTurns(dir).length : argsOf(dir, player).length, 1);
    });
  }
});

test('the connector: a stale Claude pass refuses tools: false, and only that', needsHub, async () => {
  stalePass();
  try {
    await connector({}, async ({ tool, project, dir }) => {
      const refused = await tool('plan_run', { project, task: 'x', players: ['claude'], tools: false });
      assert.match(refused.error ?? '', /spar runs probe claude/, JSON.stringify(refused));
      const ordinary = await tool('plan_run', { project, task: 'x', players: ['claude'] });
      assert.equal(ordinary.error, undefined);
      assert.equal(argsOf(dir, 'claude').length, 0);
    });
  } finally { setPasses(); }
});

// --- Without the option nothing changed. ---

// Every launch of the six ordinary cases: arguments, input and the sign-in related environment names. Paths
// and dates are replaced. The recording was made by running this test on the commit before the option.
async function ordinaryLaunches() {
  // Nothing of the computer the test runs on is in the recorded names.
  for (const name of Object.keys(process.env)) {
    if (/^(?:ANTHROPIC|OPENAI|GEMINI|CODEX|CLAUDE|AGY|GOOGLE|XDG)_/.test(name) && !['CODEX_HOME', 'CLAUDE_CONFIG_DIR'].includes(name)) delete process.env[name];
  }
  const planted = { ANTHROPIC_API_KEY: 'made-up', OPENAI_API_KEY: 'made-up', GEMINI_API_KEY: 'made-up', XDG_CONFIG_HOME: path.join(home, 'xdg') };
  const seen = {};
  const record = (name, dir, who) => {
    const scrub = text => text.replaceAll(dir, '<run>').replaceAll(root, '<root>').replaceAll(fs.realpathSync(os.tmpdir()), '<tmp>')
      .replaceAll(os.tmpdir(), '<tmp>').replaceAll(path.resolve(__dirname, '..'), '<repo>').replaceAll(path.dirname(path.dirname(spar)), '<repo>')
      .replace(/(spar-[a-z-]*?)(?:\d+-)?[A-Za-z0-9]{6}(?![A-Za-z0-9])/g, '$1*').replace(/\d{4}-\d\d-\d\d/g, '<date>').replace(/reply-\d+-[a-z0-9]+\.txt/g, 'reply-*.txt')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');
    const launches = who === 'gemini' ? geminiTurns(dir).concat(lines(dir, 'agy-launches.log').filter(one => one.args[0] === '-p')).map(one => one.args)
      : argsOf(dir, who);
    const inputs = fs.readdirSync(dir).filter(file => /^(?:prompt-\d+\.md|agy-prompt-\d+\.txt|agy-connector-prompt\.txt)$/.test(file)).sort()
      .map(file => scrub(fs.readFileSync(path.join(dir, file), 'utf8')));
    const env = fs.readFileSync(path.join(dir, 'keys-' + (who === 'gemini' ? 'agy' : who)), 'utf8').trim().split('\n');
    seen[name] = { args: launches.map(args => args.map(scrub)), inputs,
      env: JSON.parse(env.at(-1)).filter(key => /^(?:ANTHROPIC|OPENAI|GEMINI|CODEX|CLAUDE|AGY|GOOGLE|XDG)_|^HOME$/.test(key)).sort() };
  };
  for (const who of ['claude', 'codex', 'gemini']) {
    const result = run(['--solo', who, 'Name a tree'], { env: planted });
    record('terminal ' + who, result.dir, who);
    await connector(planted, async ({ tool, project, dir }) => {
      const started = await tool('consult', { project, player: who, question: 'Name a tree', wait_seconds: 30, progress: false });
      assert.ok(started.run_id, JSON.stringify(started));
      record('connector ' + who, dir, who);
    });
  }
  return seen;
}

test('without the option, claude, codex and gemini are launched as before, terminal and connector',
  { skip: needsHub.skip || (process.platform !== 'darwin' && 'the recording is from a Mac') }, async () => {
    const file = path.join(__dirname, 'fixtures', 'no-tools-ordinary-launches.json');
    const seen = await ordinaryLaunches();
    if (process.env.RECORD_LAUNCHES) return fs.writeFileSync(file, JSON.stringify(seen, null, 1) + '\n');
    assert.deepEqual(seen, JSON.parse(fs.readFileSync(file, 'utf8')));
  });

// Main plays a ChatGPT turn that could not search a second time. A turn with no tools has no search to lose.
test('codex: a turn with no tools is played once, locked, also when Codex says it cannot search', launches, () => {
  const hostOff = cItem({ type: 'error', message: 'Code Mode is unavailable because code-mode host is disabled.' });
  const result = run(['--no-tools', '--solo', 'codex', 'Name a tree'], { env: codexLive(cStart, cTurn, hostOff, cText('Oak'), cDone) });
  assert.equal(result.status, 0, result.out);
  assert.equal(argsOf(result.dir, 'codex').length, 1, result.out);
  assert.ok(included(argsOf(result.dir, 'codex')[0], recipes.codex.lockdownArgs(false)));
  assert.doesNotMatch(result.out, /without web search/);
});

test('codex: a locked turn that fails for want of search is not played again', async () => {
  const codex = Object.create(require('../lib/agents').AGENTS.codex);
  const runs = [];
  codex.runTurn = async options => {
    runs.push(options);
    throw Object.assign(new Error('no search'), { webUnavailable: true });
  };
  await assert.rejects(codex.play({ web: true, connector: true, chat: true, noTools: true, prompt: 'x', usage: {} }));
  assert.equal(runs.length, 1);
  assert.ok(runs[0].noTools && runs[0].connector);
});

// Where Windows refuses the link, the turn gets a private copy of the sign-in. It has to come back.
const signIn = n => JSON.stringify({ tokens: { account_id: 'owner', access_token: 'access-' + n, refresh_token: 'refresh-' + n } });
for (const [what, live, stops] of [
  ['ends clean', { events: [cStart, cTurn, cText('Oak'), cDone] }, false],
  ['is ended for a tool call', { events: [cStart, cTurn, { type: 'item.started', item: { type: 'command_execution', command: 'ls' } }], wait: 20000 }, true],
  ['is ended for a refused call on stderr', { events: [cStart, cTurn], stderr: 'ERROR codex_core::tools::router: error=code-mode host is disabled', wait: 20000 }, true],
]) {
  test('codex: the private sign-in copy is given back when a turn with no tools ' + what, launches, () => {
    const account = fs.mkdtempSync(path.join(root, 'account-'));
    fs.writeFileSync(path.join(account, 'auth.json'), signIn(1), { mode: 0o600 });
    const result = run(['--no-tools', '--solo', 'codex', 'Name a tree'], { env: { CODEX_HOME: account,
      NODE_OPTIONS: '--require ' + JSON.stringify(path.join(__dirname, 'fakes', 'refused-link.js')),
      FAKE_CODEX_REFRESH: signIn(2), FAKE_LIVE: JSON.stringify(live) } });
    assert.equal(result.status === 0, !stops, result.out);
    assert.equal(fs.readFileSync(path.join(result.dir, 'turn-auth.log'), 'utf8').trim(), 'copy', result.out);
    assert.equal(fs.readFileSync(path.join(account, 'auth.json'), 'utf8'), signIn(2));
    assert.ok(!fs.existsSync(fs.readFileSync(path.join(result.dir, 'copied'), 'utf8')), 'the copy is deleted');
    assert.deepEqual(fs.readdirSync(account), ['auth.json']);
  });
}

test('codex: a refused turn with no tools makes no sign-in copy', launches, () => {
  setPasses([]);
  try {
    const result = run(['--no-tools', '--solo', 'codex', 'Name a tree'],
      { env: { NODE_OPTIONS: '--require ' + JSON.stringify(path.join(__dirname, 'fakes', 'refused-link.js')) } });
    assert.equal(result.status, 42, result.out);
    assert.ok(!fs.existsSync(path.join(result.dir, 'copied')));
  } finally { setPasses(); }
});

// --- Gemini alone with no history, with tools. ---

const oak = () => agyLive(gText('Oak'), gDone('Oak'));
const alone = (args, env = oak()) => run(['--solo', 'gemini', '--no-history', ...args, 'Name a tree'], { env });
function withoutToken(body) {
  const token = path.join(tokenDir, 'antigravity-oauth-token');
  fs.renameSync(token, token + '.away');
  try { body(); } finally { fs.renameSync(token + '.away', token); }
}

test('--solo gemini --no-history runs in a private home that is removed', launches, () => {
  const before = stored(path.join(home, '.spar', 'gemini-home'));
  const result = alone([]);
  assert.equal(result.status, 0, result.out);
  assert.equal(result.stdout, 'Oak\n');
  const [only, ...more] = geminiTurns(result.dir);
  assert.equal(more.length, 0);
  assert.notEqual(only.home, home);
  assert.ok(!fs.existsSync(only.home));
  assert.equal(stored(path.join(home, '.spar', 'gemini-home')), before);
  const streamed = alone(['--stream']);
  assert.equal(streamed.stdout, 'Oak\n', streamed.out);
  const offline = alone(['--no-web']);
  assert.equal(offline.status, 0, offline.out);
  assert.match(offline.stderr, /Gemini may still search the web even when web is off\./);
  const given = dir => fs.readFileSync(path.join(dir, 'agy-connector-prompt.txt'), 'utf8');
  assert.match(given(offline.dir), /Do not search the web\./);
  assert.doesNotMatch(given(offline.dir), /search_web/);
  assert.match(given(result.dir), /Your only tool is search_web/);
});

test('--solo gemini --no-history with a sign-in that Google refuses is 41', launches, () => {
  const result = alone([], liveOf('gemini', '', { events: [{ event: 'error', message: 'authentication required' }], wait: 0, after: [], code: 1 }));
  assert.equal(result.status, 41, result.out);
  assert.match(result.stderr, /sign-in has expired/);
});

test('a pass that goes stale before the turn is history_not_off', launches, async () => {
  const { AGENTS } = require('../lib/agents');
  setPasses([]);
  try {
    await assert.rejects(AGENTS.gemini.play({ prompt: 'Name a tree', web: true, connector: true, solo: true, noHistory: true }),
      error => error.code === 'history_not_off' && require('../lib/solo-result').soloCause(error) === 'history');
  } finally { setPasses(); }
});

test('the model check of --solo gemini --no-history is private too', launches, () => {
  const config = Object.fromEntries(['GEMINI_CONFIG_DIR', 'ANTIGRAVITY_CONFIG_DIR'].map(name => [name, path.join(home, '.gemini')]));
  const result = run(['--solo', 'gemini:reported-gemini', '--no-history', 'Name a tree'],
    { env: { ...oak(), ...config, FAKE_AGY_HELP_ENV: '1' } });
  assert.equal(result.status, 0, result.out);
  assert.equal(geminiTurns(result.dir).length, 2);
  for (const one of geminiTurns(result.dir)) assert.notEqual(one.home, home);
  for (const one of [...geminiTurns(result.dir), ...lines(result.dir, 'agy-help.log')]) {
    for (const name of Object.keys(config)) assert.ok(!one.env.includes(name), name + JSON.stringify(one.args));
  }
});

test('--solo gemini --no-history refuses xhigh and max before anything is sent', launches, () => {
  for (const effort of ['xhigh', 'max']) {
    const result = run(['--solo', 'gemini:reported-gemini', '--no-history', '--left-effort', effort, 'Name a tree'], { env: oak() });
    assert.equal(result.status, 2, result.out);
    assert.match(result.stderr, /takes effort low, medium or high with --no-history.*Nothing was sent/);
    assert.equal(geminiTurns(result.dir).length, 0);
  }
  const high = alone(['--left-effort', 'high']);
  assert.equal(high.status, 0, high.out);
});

test('a model check that can no longer keep history off says so, and tells a busy agy apart', launches, async () => {
  const { AGENTS } = require('../lib/agents');
  const { checkModel } = require('../lib/connector-recipes');
  const check = () => checkModel(AGENTS.gemini, 'reported-gemini', { connector: true, noHistory: true });
  setPasses([]);
  try { await assert.rejects(check(), { modelRefusal: /lockdown pass/, runFailure: 'history_not_off' }); }
  finally { setPasses(); }
  const lock = path.join(home, '.gemini', 'antigravity-cli', 'agy-launcher.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '{}');
  try { await assert.rejects(check(), { modelRefusal: /busy/, runFailure: 'busy' }); }
  finally { fs.rmSync(lock); }
});

// spar stopped while its player waits. Returns how it ended and the temporary folder it used.
async function interrupted(args, env, stop) {
  const dir = state(), temp = state();
  const child = spawn(process.execPath, [spar, ...args], { cwd: dir, env: { ...process.env, FAKE_STATE: dir,
    SPAR_HUB_DIR: path.join(dir, 'hub'), TMPDIR: temp,
    NODE_OPTIONS: '--require ' + JSON.stringify(path.join(__dirname, 'fakes', 'stop-order.js')), ...env } });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  child.stdout.resume();
  child.stdin.end();
  const closed = new Promise(resolve => child.once('close', (status, signal) => resolve({ status, signal })));
  const limit = Date.now() + 30000;
  while (!fs.existsSync(path.join(dir, 'live-emitted')) && child.exitCode === null && Date.now() < limit) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(fs.existsSync(path.join(dir, 'live-emitted')), stderr);
  if (stop === 'closed output') child.stdout.destroy(); else child.kill(stop);
  return { ...await closed, stderr, dir, temp };
}

// The group of the player that waited (the fake wrote its leader) is sent SIGKILL before the home is removed.
function killedFirst(dir, turn) {
  const order = fs.readFileSync(path.join(dir, 'stop-order.log'), 'utf8').split('\n');
  const killed = order.indexOf('kill ' + fs.readFileSync(path.join(dir, 'live-emitted'), 'utf8'));
  const removed = order.indexOf('rm ' + path.basename(path.dirname(turn.home)));
  assert.ok(killed >= 0 && removed > killed, order.join());
}

// A SIGHUP ends spar by the signal itself. Windows has none of these signals.
const endings = { SIGINT: [130, null], SIGTERM: [143, null], SIGHUP: [null, 'SIGHUP'], 'closed output': [1, null] };
for (const option of ['--no-history', '--no-tools']) {
  for (const [stop, ending] of Object.entries(endings)) {
    test(`--solo gemini ${option} stopped by ${stop} leaves no private home`, launches, async () => {
      const result = await interrupted(['--solo', 'gemini', option, 'Name a tree'], liveOf('gemini', 'Oak', { wait: 20000 }), stop);
      assert.deepEqual([result.status, result.signal], ending, result.stderr);
      const [turn] = geminiTurns(result.dir);
      assert.equal(path.basename(turn.home), 'home');
      assert.ok(!fs.existsSync(path.dirname(turn.home)), result.stderr);
      killedFirst(result.dir, turn);
    });
  }
}

for (const [stop, status] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGQUIT', 131]]) {
  test(`runs probe gemini stopped by ${stop} leaves no private home`, launches, async () => {
    const result = await interrupted(['runs', 'probe', 'gemini'], liveOf('gemini', 'Oak', { wait: 20000 }), stop);
    assert.deepEqual([result.status, result.signal], [status, null], result.stderr);
    const [turn] = geminiTurns(result.dir);
    assert.ok(!fs.existsSync(path.dirname(turn.home)), result.stderr);
    killedFirst(result.dir, turn);
  });
}

// Its folder can hold the only copy of a refreshed sign-in.
test('a stopped codex turn keeps its folder', launches, async () => {
  const result = await interrupted(['--no-tools', '--solo', 'codex', 'Name a tree'], liveOf('codex', 'Oak', { wait: 20000 }), 'SIGTERM');
  assert.equal(result.status, 143, result.stderr);
  assert.equal(fs.readdirSync(result.temp).filter(name => name.startsWith('spar-connector-')).length, 1, result.stderr);
});

test('--solo gemini --no-history without a current pass is 44 and launches nothing', launches, () => {
  const refused = env => {
    const result = alone([], env);
    assert.equal(result.status, 44, result.out);
    assert.match(result.stderr, /--no-history cannot be kept.*spar runs probe gemini.*Nothing was sent/);
    assert.equal(geminiTurns(result.dir).length, 0);
  };
  try {
    setPasses(['claude', 'codex']);
    refused(oak());
    setPasses();
    refused({ ...oak(), FAKE_AGY_VERSION: '9.9.9' });
  } finally { setPasses(); }
});

test('--solo gemini --no-history without spar\'s token is 41 and prints the sign-in command', launches, () => {
  withoutToken(() => {
    const result = alone([]);
    assert.equal(result.status, 41, result.out);
    assert.match(result.stderr, /AGY_CLI_FORCE_FILE_TOKEN_STORAGE/);
    assert.equal(geminiTurns(result.dir).length, 0);
  });
});

test('--solo gemini --no-history: no end mark is 43, a denied call does not end the turn', launches, () => {
  const cut = alone([], agyLive(gText('Oak')));
  assert.equal(cut.status, 43, cut.out);
  assert.equal(cut.stdout, 'Oak\n');
  const step = gStep({ state: 'ERROR', tool_info: { name: 'run_command', error: { message: denied } } });
  const result = alone([], agyLive(step, gText('Oak'), gDone('Oak')));
  assert.equal(result.status, 0, result.out);
});

test('--solo gemini --no-history: an agy too slow to report its version is 42, not 44', launches, () => {
  const result = alone([], { ...oak(), FAKE_AGY_VERSION_WAIT: 'hang' });
  assert.equal(result.status, 42, result.out);
  assert.match(result.stderr, /took too long to report its version\. Nothing was sent\./);
  assert.doesNotMatch(result.stderr, /cannot be kept/);
  assert.equal(geminiTurns(result.dir).length, 0);
});

test('a busy agy is told apart from history that cannot be kept, before and at the turn', launches, async () => {
  const lock = path.join(home, '.gemini', 'antigravity-cli', 'agy-launcher.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '{}');
  try {
    const { historyProblem } = require('../lib/solo-result');
    const { AGENTS } = require('../lib/agents');
    let busy = 0;
    assert.equal(await historyProblem(AGENTS.gemini, { onBusy: () => busy++ }),
      'Gemini is busy in another match; it will be free when that ends. Nothing was sent.');
    assert.equal(busy, 1);
    await assert.rejects(async () => AGENTS.gemini.play({ connector: true, noHistory: true, web: true, prompt: 'x' }), { code: 'busy' });
  } finally { fs.rmSync(lock); }
});

test('players list and doctor name both Gemini sign-ins', launches, () => {
  const listed = () => run(['players', 'list']).stderr;
  assert.match(listed(), /gemini \| .* \| signed in \| connector runs: signed in \| usage/);
  withoutToken(() => {
    assert.match(listed(), /\| signed in \| connector runs: not signed in \(run spar runs probe gemini\) \| usage/);
    assert.match(run(['doctor']).out, /Gemini connector runs: not signed in \(run spar runs probe gemini\)/);
  });
});

test('geminiConnectorSignIn names a missing token and how to get one', () => {
  withoutToken(() => assert.equal(require('../lib/connector-gemini').geminiConnectorSignIn(),
    'connector runs: not signed in (run spar runs probe gemini)'));
});
