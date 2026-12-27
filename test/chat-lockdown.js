'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-chat-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, { HOME: home, USERPROFILE: home, FAKE_STATE: home, CODEX_HOME: path.join(home, 'codex'),
  PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH, SPAR_TEST_DISABLE_API_KEYCHAIN: '1' });
Object.assign(process.env, { SPAR_HUB_DIR: path.join(home, 'hub'), SPAR_TEST_DISABLE_AUTO_PROBE: '1',
  CLAUDE_CONFIG_DIR: path.join(home, 'claude'), FAKE_CLAUDE_AUTH_METHOD: 'claude.ai' });
const { spawnSync } = require('node:child_process');
const windows = process.platform === 'win32';
if (windows) {
  // Connector launches require an exe. Forward the original argument tail so Windows quoting,
  // including empty --tools values and JSON settings, reaches the same Node fixtures intact.
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const source = `
    $ErrorActionPreference = 'Stop'
    Add-Type -OutputType ConsoleApplication -OutputAssembly 'codex.exe' -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
public class Player {
  public static int Main() {
    string line = Environment.CommandLine;
    int end = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
    string player = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]);
    string script = Path.Combine(Environment.GetEnvironmentVariable("SPAR_FAKE_DIR"), player + "-cli.js");
    var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("SPAR_FAKE_NODE"));
    start.UseShellExecute = false;
    start.Arguments = (char)34 + script + (char)34 + (end < 0 ? "" : line.Substring(end));
    using (var child = Process.Start(start)) {
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
'@
  `;
  const build = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(source, 'utf16le').toString('base64')], { cwd: bin, encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr || build.error?.message);
  fs.copyFileSync(path.join(bin, 'codex.exe'), path.join(bin, 'claude.exe'));
  process.env.SPAR_FAKE_DIR = path.join(__dirname, 'fakes');
  process.env.SPAR_FAKE_NODE = process.execPath;
  process.env.PATH = bin + path.delimiter + process.env.PATH;
}
const store = require('../lib/hub/store');
const { AGENTS } = require('../lib/agents');
const attachment = path.join(home, 'fern.png');
fs.writeFileSync(attachment, 'fixture');
const turn = { cwd: home, prompt: 'You go first', attachment };
const folder = path.join(home, 'project');
fs.mkdirSync(folder);
const file = path.join(folder, 'fern.txt');
fs.writeFileSync(file, 'fern-content-793');
fs.mkdirSync(process.env.CODEX_HOME);
fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), 'fixture', { mode: 0o600 });
const state = () => fs.mkdtempSync(path.join(home, 'run-'));
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const included = 'The attached files are already included in full in this message';
const filesRule = included + ' and you cannot open their paths.';
const marker = 'discard-this-fern-7281';
function terminal(dir, args, env = {}) {
  return spawnSync(process.execPath, [path.resolve(__dirname, '../bin/spar.js'), ...args], {
    cwd: dir, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, FAKE_STATE: dir, SPAR_HUB_DIR: path.join(dir, 'hub'), ...env },
  });
}
function codexArgs(dir) {
  return read(dir, 'args.log').trim().split('\n').filter(line => line.startsWith('codex ')).map(line => JSON.parse(line.slice(6)));
}
function locked(args, web, connector = false) {
  const features = ['shell_tool', 'unified_exec', 'code_mode', 'code_mode_only', 'code_mode_host'];
  if (connector) features.push('unified_exec_tty', 'shell_snapshot');
  for (const name of features) assert.ok(args.some((arg, i) => arg === '--disable' && args[i + 1] === name), name);
  assert.ok(args.includes('skills.include_instructions=false'));
  if (connector) assert.ok(args.includes(web ? 'web_search="live"' : 'web_search="disabled"'));
  else {
    assert.ok(args.includes(web ? '--search' : 'web_search=disabled'));
    if (!web) assert.ok(args.includes('features.code_mode_host=false'));
  }
}
function lateCommand(dir, turnNumber = 1, rejected = marker) {
  const events = JSON.parse(read(dir, 'codex-events.json'));
  const answer = events.findIndex(e => e.item?.type === 'agent_message' && e.item.text?.includes(rejected));
  assert.ok(answer >= 0);
  assert.ok(events.findIndex(e => e.item?.type === 'command_execution') > answer);
  assert.equal(read(dir, 'count'), String(turnNumber + 1), 'no next player may receive the rejected reply');
}
function cleanHistory(db, turnNumber = 1, rejected = marker) {
  const messages = db.prepare('SELECT * FROM messages').all();
  const row = db.prepare('SELECT * FROM matches').get();
  const transcript = require('../lib/hub/matches').matchDetails(db, row, -1, 0, false);
  const attempts = transcript.turns[turnNumber - 1].attempts;
  assert.equal(attempts.length, 2);
  const [attempt] = attempts;
  assert.match(attempt.error, /command_execution/);
  assert.equal(attempt.error_code, 'tool_lockdown');
  if (attempts[1].reply === undefined) assert.equal(attempts[1].error_code, 'tool_lockdown');
  assert.equal(attempt.reply, undefined);
  assert.ok(!JSON.stringify([messages, row, transcript]).includes(rejected));
  return attempts;
}
test('terminal image review attaches the generated file and refuses web mode', () => {
  const dir = state();
  const args = ['image', 'A blue circle', '--out', 'circle.png'];
  const env = { FAKE_IMAGE: 'yes', FAKE_CHECK_IMAGE: '1', FAKE_SIGNED_OUT: 'claude' };
  const refused = terminal(dir, [...args, '--web'], env);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Unknown option.*--web/);
  const result = terminal(dir, args, env);
  assert.equal(result.status, 0, result.stderr);
  const review = codexArgs(dir).find(args => args.includes('--image'));
  assert.ok(review);
  const expected = read(dir, 'verified-image');
  assert.deepEqual(review.flatMap((arg, i) => arg === '--image' ? [review[i + 1]] : []), [expected]);
  locked(review, false);
  assert.match(result.stderr, /Version 2 by codex/);
});

test('terminal keeps the image but discards the review after a late command', () => {
  const dir = state();
  const result = terminal(dir, ['image', 'A blue circle', '--out', 'circle.png'], {
    FAKE_IMAGE: 'yes', FAKE_SIGNED_OUT: 'claude', FAKE_CODEX_ITEM: 'command_execution',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'circle.png')));
  const rejected = 'Version 2 by codex';
  lateCommand(dir, 2, rejected);
  assert.ok(!(result.stdout + result.stderr).includes(rejected));
  if (store.sqlite()) {
    const db = store.openHub(path.join(dir, 'hub'));
    try { cleanHistory(db, 2, rejected); } finally { db.close(); }
  }
});

for (const web of [false, true]) {
  const flag = web ? '--web' : '--no-web';
  test('terminal retries a late breach once with fresh instructions, web=' + web, () => {
    const dir = state();
    fs.writeFileSync(path.join(dir, 'first-reply-prefix'), marker);
    const result = terminal(dir, ['--auto', '--swap', '--turns', '2', flag, '--file', file, 'Inspect'],
      { FAKE_CODEX_FIRST_ITEM: 'command_execution' });
    assert.equal(result.status, 0, result.stderr);
    const output = result.stdout + result.stderr;
    assert.match(output, /command_execution.*retrying once/i);
    assert.ok(!output.includes(marker));
    assert.match(read(dir, 'prompt-3.md'), /Version 1 by codex/);
    if (store.sqlite()) {
      const db = store.openHub(path.join(dir, 'hub'));
      try {
        const [first, second] = cleanHistory(db);
        assert.notEqual(first.provider.thread_id, second.provider.thread_id);
        assert.match(second.reply, /Version 1 by codex/);
      } finally { db.close(); }
    }
    assert.equal(codexArgs(dir).length, 2);
    assert.ok(!codexArgs(dir)[1].includes('resume'));
    assert.match(read(dir, 'prompt-2.md'), /fern-content-793/);
    assert.ok(read(dir, 'codex-persona.md').endsWith("The attached files are already included in full in the user's message and you cannot open their paths."));
    assert.ok(read(dir, 'prompt-3.md').endsWith(included + '.'));
    assert.match(read(dir, 'codex-persona.md'), web ? /only tool is web_search/ : /no tools, cannot run commands and must answer from the given text/);
  });
  test('terminal chat rejects a late command after file input, web=' + web, () => {
    const dir = state();
    fs.writeFileSync(path.join(dir, 'first-reply-prefix'), marker);
    const result = terminal(dir, ['--auto', '--swap', '--turns', '2', flag, '--file', file, 'Inspect'],
      { FAKE_CODEX_ITEM: 'command_execution' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unlisted tool or item/);
    assert.match(read(dir, 'prompt-1.md'), /fern-content-793/);
    locked(codexArgs(dir)[0], web);
    assert.ok(!(result.stdout + result.stderr).includes(marker));
    lateCommand(dir);
    if (store.sqlite()) {
      const db = store.openHub(path.join(dir, 'hub'));
      try { cleanHistory(db); } finally { db.close(); }
    }
  });
  test('Codex image review keeps chat restrictions, web=' + web, async () => {
    const result = await AGENTS.codex.reviewImage({ ...turn, web });
    assert.ok(result.rawText);
    const args = codexArgs(home).at(-1);
    assert.equal(args[args.indexOf('--image') + 1], attachment);
    locked(args, web);
    const persona = read(home, 'codex-persona.md');
    assert.ok(persona.endsWith('The image is already attached via --image and you cannot open its path.'));
    assert.doesNotMatch(persona, /given text/);
    await AGENTS.codex.play({ cwd: home, prompt: 'Inspect', web });
    const plain = read(home, 'codex-persona.md');
    assert.doesNotMatch(plain, /attached/);
    assert.ok(plain.endsWith(web ? 'Your only tool is web_search and you cannot run commands.'
      : 'You have no tools, cannot run commands and must answer from the given text.'));
  });
  for (const [key, value] of [['FAKE_CODEX_ITEM', 'command_execution'], ['FAKE_CODEX_REFUSAL', 'both']]) {
    test('discard attached reply for ' + key + ', web=' + web, async () => {
      process.env[key] = value;
      const provenance = {};
      let streamed;
      try {
        const onText = text => { streamed = text; };
        await assert.rejects(AGENTS.codex.reviewImage({ ...turn, web, provenance, onText }), { lockdown: true, discardReply: true });
        if (key === 'FAKE_CODEX_ITEM') assert.match(streamed, /Version 1 by codex/);
        assert.equal(provenance.reply, undefined);
        assert.equal(provenance.assistant_messages, undefined);
      } finally { delete process.env[key]; }
    });
  }
  test('Gemini chat denies commands with attachment, web=' + web, () => {
    const dir = state();
    const result = terminal(dir, ['--left', 'gemini', '--right', 'claude', '--auto', '--turns', '2', flag, '--file', file, 'Inspect']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(read(dir, 'agy-prompt-1.txt'), /fern-content-793/);
    assert.ok(read(dir, 'agy-prompt-1.txt').endsWith(filesRule));
    if (store.sqlite()) {
      const db = store.openHub(path.join(dir, 'hub'));
      try {
        const match = require('../lib/hub/matches').matchDetails(db, db.prepare('SELECT * FROM matches').get(), -1, 0, false);
        assert.equal(match.turns[0].attempts[0].prompt, read(dir, 'agy-prompt-1.txt'));
      } finally { db.close(); }
    }
    const { settings } = JSON.parse(read(dir, 'agy.log').trim().split('\n')[0]);
    assert.equal(settings.toolPermission, 'strict');
    assert.deepEqual(settings.permissions.allow, []);
    assert.ok(settings.permissions.deny.includes('command(*)'));
  });
}

test('a custom exec call reports its kind without arguments and stops at two launches', () => {
  const dir = state();
  const event = { type: 'custom_tool_call', tool: 'exec', input: marker };
  const result = terminal(dir, ['--auto', '--swap', '--turns', '2', '--no-web', '--file', file, 'Inspect'],
    { FAKE_CODEX_WEB_EVENTS: JSON.stringify([event]) });
  assert.notEqual(result.status, 0);
  assert.equal(read(dir, 'count'), '2');
  assert.equal(result.stderr.match(/Retrying once/g)?.length, 1);
  assert.match(result.stderr, /\(exec\)/);
  assert.ok(!(result.stdout + result.stderr).includes(marker));
});

function weeklyEvent() {
  return { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
    unifiedWindows: { seven_day: { utilization: 0.91, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } };
}

// Only Claude has a weekly cap. Terminal Claude retries lost sessions, connector Claude retries breaches.
test('terminal weekly stop prevents a fresh launch after a lost Claude session', () => {
  const dir = state();
  const result = terminal(dir, ['--auto', '--turns', '3', '--no-web', '--file', file, 'Inspect'],
    { HOME: dir, USERPROFILE: dir, FAKE_LOSE: 'claude', FAKE_LOST_USAGE: JSON.stringify(weeklyEvent()) });
  assert.match(result.stdout + result.stderr, /91% of its weekly limit/);
  assert.equal(read(dir, 'count'), '3');
});

// On Windows child.kill('SIGINT') terminates the process without running its signal handler.
for (const method of windows ? ['spar stop'] : ['spar stop', 'Ctrl-C']) test(method + ' stops a fresh terminal retry', async t => {
  const dir = state();
  const child = require('node:child_process').spawn(process.execPath, [path.resolve(__dirname, '../bin/spar.js'),
    '--auto', '--swap', '--turns', '2', '--no-web', '--file', file, 'Inspect'], {
    cwd: dir, stdio: 'ignore', timeout: 15000, env: { ...process.env, FAKE_STATE: dir, SPAR_HUB_DIR: path.join(dir, 'hub'),
      FAKE_CODEX_FIRST_ITEM: 'custom_tool_call', FAKE_HOLD_RETRY: '1' }
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const closed = require('node:events').once(child, 'close');
  const until = Date.now() + 10000;
  while (!fs.existsSync(path.join(dir, 'prompt-2.md')) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(read(dir, 'count'), '2');
  if (method === 'spar stop') {
    t.after(() => fs.rmSync(path.join(home, '.spar', 'STOP'), { force: true }));
    assert.equal(terminal(dir, ['stop']).status, 0);
  } else child.kill('SIGINT');
  assert.equal((await closed)[0], method === 'spar stop' ? 1 : 130);
  assert.equal(read(dir, 'count'), '2');
});

const { probeFile, recipes } = require('../lib/connector-recipes');
fs.mkdirSync(path.dirname(probeFile()), { recursive: true });
fs.writeFileSync(probeFile(), JSON.stringify(['codex', 'claude'].map(provider => ({
  provider, platform: process.platform, recipe: recipes[provider].id, version: 'fake-' + provider + ' 1.0',
  passed: true, web_off: true, web_on: true,
}))));

for (const [player, search] of [['claude', 'WebSearch'], ['codex', 'web_search']]) {
  for (const web of [false, true]) test(player + ' inline review instructions, web=' + web, async t => {
    const dir = state();
    process.env.FAKE_STATE = dir;
    t.after(() => { process.env.FAKE_STATE = home; });
    const prompt = 'Read fern.txt below.\nfern-content-793';
    await AGENTS[player].play({ prompt, connector: true, reviewDir: state(), web });
    const rule = web ? 'Your only tool is ' + search + ' and you cannot run commands.'
      : 'You have no tools, cannot run commands and must answer from the given text.';
    const suffix = player === 'claude' && !web ? ' Answer in plain text. Do not write tool-call markup.' : '';
    assert.equal(read(dir, 'prompt-1.md'), prompt + '\n\n' + rule + suffix);
    await AGENTS[player].play({ prompt, connector: true, reviewDir: state(), web, hasFiles: true });
    assert.equal(read(dir, 'prompt-2.md'), prompt + '\n\n' + rule + ' ' + filesRule + suffix);
  });
}

test('Claude image review includes the image in the message', async t => {
  const dir = state();
  process.env.FAKE_STATE = dir;
  t.after(() => { process.env.FAKE_STATE = home; });
  await AGENTS.claude.reviewImage({ cwd: dir, prompt: 'Inspect', bytes: fs.readFileSync(attachment), mime: 'image/png' });
  const [text, image] = JSON.parse(read(dir, 'prompt-1.md')).message.content;
  assert.equal(image.source.type, 'base64');
  assert.ok(text.text.endsWith('The attached image is already included in full in this message and you cannot open its path.'));
});

test('Gemini connector refuses web off before sending a prompt', async () => {
  const { geminiWebRequired } = require('../lib/connector-recipes');
  for (const hasFiles of [false, true]) {
    await assert.rejects(recipes.gemini.play(AGENTS.gemini, { prompt: 'Inspect', web: false, hasFiles }),
      { message: geminiWebRequired });
  }
});

test('Gemini prompt formatter appends file instructions with either web setting', () => {
  const { recipePrompt } = require('../lib/connector-recipes');
  for (const web of [false, true]) {
    const plain = recipePrompt('gemini', 'Inspect', web);
    assert.equal(recipePrompt('gemini', 'Inspect', web, true), plain + ' ' + filesRule);
  }
});

test('Claude stream identifies the denied startup tool', async () => {
  const { runConnectorStream } = require('../lib/connector-recipes');
  const dir = state();
  const file = path.join(dir, 'breach');
  fs.writeFileSync(file, JSON.stringify({ init: { tools: ['WebSearch', 'Bash'] } }));
  const recipe = recipes.claude;
  const result = await runConnectorStream(recipe, [...recipe.streamArgs, ...recipe.lockdownArgs(true)],
    { cwd: dir, input: 'Inspect', env: { ...process.env, FAKE_STATE: dir, FAKE_CONNECTOR_BREACH_FILE: file } },
    recipe.checker(true, () => {}));
  assert.equal(result.kind, 'Bash');
});

// The hub and its MCP tools require node:sqlite, like test/runs.js.
if (store.sqlite()) {
  const { initialize, runScope } = require('../lib/hub/runs');
  const { createTools } = require('../lib/hub/mcp-tools');
  const { callTool } = require('../lib/hub/mcp');
  const { createMcpHandler } = require('../lib/remote/bridge');
  const { addFolder, scanFiles } = require('../lib/hub/files');

  function remoteCall(db, id, mode) {
    const activation = { mode };
    const client = { id, name: 'ChatGPT', approved: true, last_used: new Date().toISOString() };
    const config = { clients: [client] };
    const bridge = createMcpHandler({ db, activation, checkPrivate() {}, checkRuns() {},
      store: { state: () => activation, config: () => config, audit() {} } });
    return async params => {
      let response;
      const send = (status, body) => {
        assert.equal(status, 200);
        response = (typeof body === 'string' ? JSON.parse(body) : body).result;
      };
      const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params });
      const pending = bridge.handle(client, request, config, send, send, undefined, undefined, undefined, () => ({}));
      await pending?.afterLock?.();
      return response;
    };
  }

  for (const scenario of ['recover', 'fast', 'stop', 'weekly', 'weekly unsaved']) {
    test('MCP lockdown retry ' + scenario, async t => {
      const dir = state();
      const db = store.openHub(path.join(dir, 'hub'));
      initialize(db);
      const id = store.addAccount(db, 'local', 'Caller');
      const project = store.addProject(db, 'Retry', '');
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(id, project, runScope);
      store.grant(db, id, project);
      const tools = createTools(db, { id, provider: 'local' }, { local: true, connector: {} });
      const call = async (name, args) => JSON.parse((await callTool(tools, { name, arguments: args })).content[0].text);
      const fast = scenario === 'fast';
      const weekly = scenario.startsWith('weekly');
      const stop = scenario === 'stop';
      const env = { FAKE_STATE: dir, FAKE_CODEX_FIRST_ITEM: 'command_execution' };
      if (stop) env.FAKE_HOLD_RETRY = '1';
      if (weekly) {
        env.FAKE_CONNECTOR_BREACH_FILE = path.join(dir, 'breach');
        const usage = weeklyEvent();
        fs.writeFileSync(env.FAKE_CONNECTOR_BREACH_FILE, JSON.stringify({ tool: 'Bash', once: true, usage }));
        // An own home, so neither the saved reading nor one kept in memory reaches a later test.
        const spar = path.join(dir, 'home', '.spar');
        fs.mkdirSync(spar, { recursive: true, mode: 0o700 });
        fs.copyFileSync(probeFile(), path.join(spar, 'lockdown-probes.json'));
        if (scenario === 'weekly unsaved') fs.mkdirSync(path.join(spar, 'usage.json.lock'), { mode: 0o700 });
        process.env.HOME = process.env.USERPROFILE = path.join(dir, 'home');
      }
      Object.assign(process.env, env);
      t.after(() => {
        db.close();
        for (const key of Object.keys(env)) delete process.env[key];
        process.env.FAKE_STATE = home;
        process.env.HOME = process.env.USERPROFILE = home;
      });
      fs.writeFileSync(path.join(dir, 'first-reply-prefix'), marker);
      let result = await call('spar_run', { project, task: 'Inspect', players: fast ? ['codex'] : weekly ? ['claude', 'codex'] : ['codex', 'claude'],
        ...(fast ? { mode: 'fast' } : { turns: 2 }), web: true, wait_seconds: stop ? 0 : 10 });
      const until = Date.now() + 10000;
      if (stop) {
        while (!fs.existsSync(path.join(dir, 'prompt-2.md')) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal((await call('spar_cancel_run', { run_id: result.run_id })).cancellation_requested, true);
      }
      while (result.status === 'running' && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 50));
        result = await call('spar_get_run', { run_id: result.run_id });
      }
      if (stop) {
        assert.equal(result.status, 'cancelled');
        assert.equal(read(dir, 'count'), '2');
      } else if (weekly) {
        assert.equal(result.error_code, 'weekly_cap', JSON.stringify(result));
        assert.equal(read(dir, 'count'), '1');
      } else {
        assert.equal(result.status, 'completed', JSON.stringify(result));
        assert.ok(result.warnings.some(warning => /command_execution.*retrying once/i.test(warning)));
        assert.equal(read(dir, 'count'), fast ? '2' : '3');
        assert.match(read(dir, 'prompt-2.md'), /only tool is web_search/);
        if (!fast) assert.ok(!read(dir, 'prompt-3.md').includes(marker));
        cleanHistory(db);
      }
    });
  }

  for (const web of [false, true]) for (const mode of ['local', 'PRIVATE', 'RUNS']) {
    test(mode + ' MCP file run, web=' + web, async t => {
      const dir = state();
      const db = store.openHub(path.join(dir, 'hub'));
      const previous = process.env.FAKE_STATE;
      t.after(() => {
        db.close();
        process.env.FAKE_STATE = previous;
        delete process.env.FAKE_CODEX_ITEM;
      });
      process.env.FAKE_STATE = dir;
      process.env.FAKE_CODEX_ITEM = 'command_execution';
      fs.writeFileSync(path.join(dir, 'first-reply-prefix'), marker);
      initialize(db);
      const local = mode === 'local';
      const provider = local ? 'local' : 'remote';
      const id = store.addAccount(db, provider, 'Caller');
      const project = store.addProject(db, 'Ferns', '');
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(id, project, runScope);
      if (mode !== 'RUNS') store.grant(db, id, project);
      if (!local) db.exec('CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (account_id TEXT, project_id TEXT)');
      addFolder(db, project, folder);
      scanFiles(db, project);
      const tools = local && createTools(db, { id, provider }, { local, connector: {} });
      const call = local ? params => callTool(tools, params) : remoteCall(db, id, mode);
      const args = { project, task: 'Inspect', files: ['fern.txt'], players: ['codex', 'claude'], turns: 2, web, wait_seconds: 10 };
      const reply = await call({ name: 'spar_run', arguments: args });
      const text = reply.content[0].text;
      if (mode === 'RUNS') {
        assert.ok(reply.isError);
        assert.match(text, /attachments are unavailable/);
        assert.ok(!fs.existsSync(path.join(dir, 'args.log')));
        return;
      }
      assert.ok(!reply.isError, text);
      const result = JSON.parse(text);
      assert.equal(result.status, 'error', text);
      assert.equal(result.error_code, 'tool_lockdown');
      locked(codexArgs(dir)[0], web, true);
      assert.match(read(dir, 'prompt-1.md'), /fern-content-793/);
      assert.ok(read(dir, 'prompt-1.md').endsWith(filesRule));
      lateCommand(dir);
      for (const attempt of cleanHistory(db)) {
        assert.ok(attempt.prompt.endsWith(filesRule));
        assert.ok(!attempt.prompt.includes('fern-content-793'));
        assert.equal(attempt.project_files.length, 1);
      }
      assert.ok(!text.includes(marker));
      for (const name of ['spar_get_run_events', 'spar_get_run_result']) {
        const page = await call({ name, arguments: { run_id: result.run_id } });
        assert.ok(!page.isError, page.content[0].text);
        const payload = JSON.parse(page.content[0].text);
        assert.equal(payload.status, 'error');
        if (name === 'spar_get_run_events') assert.equal(payload.items[0].reply_chars, 0);
        assert.ok(!JSON.stringify(page).includes(marker));
      }
    });
  }
}

for (const partialText of ['Draft', '']) {
  test('Codex deadline retains warnings ' + (partialText ? 'with text' : 'without text'), async t => {
    const ui = require('../lib/ui'), say = ui.say, lines = [];
    ui.say = line => { lines.push(line); say(line); };
    t.after(() => { ui.say = say; });
    const warnings = ['Codex step warning', 'Codex step warning'], warningKeys = ['step-1', 'step-1'];
    const agent = { id: 'codex', bin: 'codex', name: 'Codex', play: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), { partialText, warnings, warningKeys })));
    }) };
    const history = { turns: [], players: [{}, {}] };
    await require('../lib/match').play({ task: 'Check', leftAgent: agent, rightAgent: agent, solo: true, turns: 1, quiet: true,
      cwd: home, models: {}, efforts: {}, turnDeadlineMs: 50, history, persistHistory: () => {}, noHistory: true });
    const [turn] = history.turns, [attempt] = turn.attempts;
    assert.deepEqual(attempt.warnings, warnings);
    assert.deepEqual(attempt.warningKeys, warningKeys);
    assert.equal(lines.filter(line => line.includes(warnings[0])).length, 1);
    assert.equal(lines.filter(line => line.includes('deadline')).length, 1);
    assert.match(partialText ? attempt.reply : attempt.error, partialText ? /Draft/ : /without returning text/);
  });
}
