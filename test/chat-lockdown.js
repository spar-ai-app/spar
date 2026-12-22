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
  assert.equal(read(dir, 'count'), String(turnNumber), 'no next player may receive the rejected reply');
}
function cleanHistory(db, turnNumber = 1, rejected = marker) {
  const messages = db.prepare('SELECT * FROM messages').all();
  const row = db.prepare('SELECT * FROM matches').get();
  const transcript = require('../lib/hub/matches').matchDetails(db, row);
  const [attempt] = transcript.turns[turnNumber - 1].attempts;
  assert.ok(attempt.error || attempt.error_code);
  assert.equal(attempt.reply, undefined);
  assert.ok(!JSON.stringify([messages, row, transcript]).includes(rejected));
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
  const maker = JSON.parse(read(dir, 'image-cwd.json'));
  const expected = path.join(maker.cwd, 'image.png');
  assert.deepEqual(review.flatMap((arg, i) => arg === '--image' ? [review[i + 1]] : []), [expected]);
  assert.equal(read(dir, 'verified-image'), expected);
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
    const { settings } = JSON.parse(read(dir, 'agy.log').trim().split('\n')[0]);
    assert.equal(settings.toolPermission, 'strict');
    assert.deepEqual(settings.permissions.allow, []);
    assert.ok(settings.permissions.deny.includes('command(*)'));
  });
}

// The hub and its MCP tools require node:sqlite, like test/runs.js.
if (store.sqlite()) {
  const { initialize, runScope } = require('../lib/hub/runs');
  const { createTools } = require('../lib/hub/mcp-tools');
  const { callTool } = require('../lib/hub/mcp');
  const { createMcpHandler } = require('../lib/remote/bridge');
  const { addFolder, scanFiles } = require('../lib/hub/files');
  const { probeFile, recipes } = require('../lib/connector-recipes');
  fs.mkdirSync(path.dirname(probeFile()), { recursive: true });
  fs.writeFileSync(probeFile(), JSON.stringify(['codex', 'claude'].map(provider => ({
    provider, platform: process.platform, recipe: recipes[provider].id, version: 'fake-' + provider + ' 1.0',
    passed: true, web_off: true, web_on: true,
  }))));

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
      if (process.platform === 'win32') {
        // Fake CLI shims cannot run in Windows connector runs (they need a native .exe), so the player
        // never starts there. The terminal and image cases above cover the lockdown arguments on Windows.
        assert.equal(result.error_code, 'player_failed');
        assert.ok(!text.includes(marker));
        return;
      }
      assert.equal(result.error_code, 'tool_lockdown');
      locked(codexArgs(dir)[0], web, true);
      assert.match(read(dir, 'prompt-1.md'), /fern-content-793/);
      lateCommand(dir);
      cleanHistory(db);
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
