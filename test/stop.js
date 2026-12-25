'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-stop-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, { HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub'),
  CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  TMPDIR: home, TMP: home, TEMP: home, SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
  FAKE_STATE: home, PATH: path.join(__dirname, 'fakes/bin') + path.delimiter + process.env.PATH });
const bin = path.resolve(__dirname, '../bin/spar.js');
const file = path.join(home, '.spar', 'STOP');
const cli = (...args) => spawnSync(process.execPath, [bin, ...args], { cwd: home, encoding: 'utf8', timeout: 8000 });
const line = /^spar is stopped \(since .+, maintenance\)\. Run spar stop --clear to resume\.$/;
fs.mkdirSync(path.dirname(file));
const set = () => fs.writeFileSync(file, JSON.stringify({ who: 'owner', when: new Date().toISOString(), reason: 'maintenance' }));
set();

for (const args of [['task'], ['--auto', 'task'], ['--code', 'task'], ['image', 'task'], ['history', 'capture', 'codex'], ['history', 'autocapture', 'tick'], ['demo', 'animations']]) {
  test('refuses ' + args.join(' '), () => {
    const result = cli(...args);
    assert.match(result.stderr.trim(), line);
    assert.equal(result.stdout, '');
    assert.equal(result.status, 1);
  });
}
test('connector refuses before dispatch', async () => {
  const { callTool } = require('../lib/hub/mcp');
  for (const name of ['spar_run', 'spar_consult', 'spar_start_run']) {
    const tools = new Map([[name, { inputSchema: { required: [], properties: {} }, run: () => assert.fail() }]]);
    const result = await callTool(tools, { name });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, 'SPAR_STOPPED');
    assert.match(result.content[0].text, line);
  }
});
test('a player launch with no signal or player id still refuses; only version, help and sign-in checks run', async () => {
  const { runCli } = require('../lib/run');
  const state = fs.mkdtempSync(path.join(home, 'launch-'));
  const env = { ...process.env, FAKE_STATE: state };
  await assert.rejects(runCli('claude', ['-p', 'task'], { cwd: home, env }), { code: 'SPAR_STOPPED' });
  assert.deepEqual(fs.readdirSync(state), [], 'the player never started');
  assert.equal((await runCli('claude', ['--version'], { cwd: home, env, info: true })).code, 0);
});
// The absolute folder and files lib/stop.js reads, spelled and resolved (the temp home is a link on macOS).
const stopPaths = () => {
  const dirs = [...new Set([path.join(home, '.spar'), path.join(fs.realpathSync(home), '.spar')])];
  return dirs.flatMap(dir => [dir, ...['STOP', 'STOP.lock', 'stop-audit.jsonl'].map(name => path.join(dir, name))]);
};
test('Claude code mode denies the stop folder and its files by absolute path', () => {
  const settings = JSON.parse(require('../lib/agents').claudeCodeSettings('/repo'));
  const { deny } = settings.permissions;
  const { denyWrite } = settings.sandbox.filesystem;
  for (const p of stopPaths()) {
    const rule = '//' + p.split(path.sep).join('/').replace(/^([a-z]):/i, (_, d) => d.toLowerCase()).replace(/^\/+/, '');
    assert.ok(denyWrite.includes(rule), rule);
    assert.ok(deny.includes(`Edit(${rule})`) && deny.includes(`Write(${rule})`), rule);
  }
  assert.ok(![...deny, ...denyWrite].some(rule => rule.includes('~/.spar/STOP')), 'no rule the child expands with its own HOME');
});
test('Gemini code mode denies writes to the whole stop folder, the folder entry included', () => {
  const { geminiCodeProfile, sbplString } = require('../lib/agents');
  const repo = fs.mkdtempSync(path.join(home, 'repo-'));
  // Windows has no Gemini code mode: no profile can be built there, so no Gemini code turn starts.
  if (process.platform === 'win32') return assert.throws(() => geminiCodeProfile(repo), /absolute paths/);
  const profile = geminiCodeProfile(repo).split('\n');
  const deny = profile.filter(line => /^\(deny file-read\* file-write\* /.test(line)).join('\n');
  for (const dir of new Set([path.join(home, '.spar'), path.join(fs.realpathSync(home), '.spar')])) {
    // A subpath rule covers the folder itself, so it can be neither renamed nor removed.
    assert.ok(deny.includes(`(subpath ${sbplString(dir)})`), dir);
  }
  // Nothing later re-allows writes under the home folder except agy's own state entries.
  const allows = profile.filter(line => line.startsWith('(allow file-write*')).join('\n');
  assert.ok(!allows.includes(sbplString(path.join(home, '.spar'))) && !allows.includes(sbplString(path.join(fs.realpathSync(home), '.spar'))));
});
test('clear refuses pipes', () => {
  const result = cli('stop', '--clear');
  assert.match(result.stderr, /interactive terminal/);
  assert.notEqual(result.status, 0);
  assert.ok(fs.existsSync(file));
});
test('stop records owner, time and reason and kills a running player within five seconds', async () => {
  fs.unlinkSync(file);
  const child = spawn(process.execPath, [bin, '--auto', '--left', 'claude', '--right', 'codex', 'task'],
    { cwd: home, env: { ...process.env, FAKE_HANG: 'claude' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let output = '';
  child.stderr.on('data', data => { output += data; });
  const pidFile = path.join(home, 'agent.pid');
  try {
    for (let i = 0; i < 200 && !fs.existsSync(pidFile) && child.exitCode === null; i++) await delay(50);
    assert.ok(fs.existsSync(pidFile), output);
    const pid = Number(fs.readFileSync(pidFile));
    const start = Date.now();
    const result = cli('stop', '--reason', 'maintenance');
    assert.equal(result.status, 0, result.stderr);
    const record = JSON.parse(fs.readFileSync(file));
    assert.ok(record.who && Date.parse(record.when) >= start);
    assert.equal(record.reason, 'maintenance');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    while (Date.now() - start < 4900 && child.exitCode === null) await delay(40);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(child.exitCode, 1, output);
    assert.ok(Date.now() - start < 5000);
    assert.ok(output.split(/\r?\n/).some(text => line.test(text.trim())), output);
    const store = require('../lib/hub/store');
    if (store.sqlite()) {
      const db = store.openHubReadOnly();
      try {
        const saved = db.prepare('SELECT raw_json FROM matches').get();
        assert.equal(JSON.parse(saved.raw_json).outcome.ended_reason, 'stopped');
      } finally { db.close(); }
    } else {
      const queue = path.join(home, '.spar', 'history-pending');
      assert.ok(fs.readdirSync(queue).some(name => fs.readFileSync(path.join(queue, name), 'utf8').includes('"ended_reason":"stopped"')));
    }
  } finally { if (child.exitCode === null) child.kill(); }
});
const gone = async (pids, until) => {
  const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
  while (Date.now() < until && pids.some(alive)) await delay(40);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `process ${pid} survived`);
};
// A helper in a session of its own ends with the turn on macOS and Linux only.
const apart = state => process.platform === 'win32' ? {} : { FAKE_APART: path.join(state, 'apart.pid') };
const endApart = state => { try { process.kill(Number(fs.readFileSync(path.join(state, 'apart.pid'), 'utf8')), 'SIGKILL'); } catch { /* gone */ } };
const hostilePids = async (state, live) => {
  const pidFile = path.join(state, 'agent.pid');
  for (let i = 0; i < 200 && !fs.existsSync(pidFile) && live(); i++) await delay(50);
  assert.ok(fs.existsSync(pidFile), 'the hostile player started');
  return [pidFile, path.join(state, 'helper.pid'), ...Object.values(apart(state))].map(name => Number(fs.readFileSync(name, 'utf8')));
};
test('a match player that ignores SIGTERM, and the helpers it left, are killed within five seconds', async () => {
  fs.rmSync(file, { force: true });
  for (const name of ['agent.pid', 'helper.pid']) fs.rmSync(path.join(home, name), { force: true });
  const child = spawn(process.execPath, [bin, '--auto', '--left', 'claude', '--right', 'codex', 'task'],
    { cwd: home, env: { ...process.env, ...apart(home), FAKE_HANG: 'claude', FAKE_IGNORE_TERM: '1' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let output = '';
  child.stderr.on('data', data => { output += data; });
  try {
    const pids = await hostilePids(home, () => child.exitCode === null);
    const start = Date.now();
    set();
    await gone(pids, start + 4900);
    while (Date.now() - start < 4900 && child.exitCode === null) await delay(40);
    assert.equal(child.exitCode, 1, output);
    assert.ok(Date.now() - start < 5000);
    assert.ok(output.split(/\r?\n/).some(text => line.test(text.trim())), output);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    endApart(home);
  }
});
test('the cancel path connector runs use kills a player that ignores SIGTERM within five seconds', async () => {
  // Connector runs abort the turn's signal from their running() poll (every 150 ms in lib/hub/runs.js);
  // this drives the same abort from the stop watch.
  const { runCli } = require('../lib/run');
  const stopSwitch = require('../lib/stop');
  const state = fs.mkdtempSync(path.join(home, 'hostile-'));
  fs.rmSync(file, { force: true });
  const controller = new AbortController();
  let settled = false, unwatch = () => {};
  const turn = runCli('claude', ['-p', 'task'], { cwd: home, signal: controller.signal,
    env: { ...process.env, ...apart(state), FAKE_STATE: state, FAKE_HANG: 'claude', FAKE_IGNORE_TERM: '1' } }).finally(() => { settled = true; });
  const ended = turn.catch(() => {});
  try {
    const pids = await hostilePids(state, () => !settled);
    unwatch = stopSwitch.watch(error => controller.abort(error));
    const start = Date.now();
    set();
    await gone(pids, start + 4900);
    await Promise.race([ended, delay(Math.max(0, 4900 - (Date.now() - start)))]);
    assert.ok(settled, 'the turn ended');
    assert.equal(controller.signal.reason?.code, 'SPAR_STOPPED');
    assert.ok(Date.now() - start < 5000);
  } finally {
    unwatch();
    if (!settled) controller.abort();
    endApart(state);
  }
});
test('scheduled capture refuses before provider setup', () => {
  assert.throws(() => require('../lib/hub/autocapture').captureTick(() => assert.fail()), { code: 'SPAR_STOPPED' });
});
test('an unreadable stop fails closed and a repeated stop preserves the original', () => {
  fs.writeFileSync(file, '{');
  assert.match(cli('--auto', 'task').stderr, /spar is stopped/);
  set();
  const saved = fs.readFileSync(file, 'utf8');
  assert.equal(cli('stop').status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
});
test('help is shown while stopped', () => {
  const result = cli('help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout + result.stderr, /Usage/);
});
test('doctor and player list show the stop state', () => {
  for (const args of [['doctor'], ['players', 'list']]) {
    const result = cli(...args);
    assert.match(result.stdout + result.stderr, /spar is stopped \(since .+, maintenance\)/);
  }
});
test('all capture providers refuse before touching the hub', () => {
  const capture = require('../lib/hub/capture');
  for (const run of [capture.captureClaudeCode, capture.captureCodex, capture.captureGemini]) {
    assert.throws(() => run(null, {}, {}), { code: 'SPAR_STOPPED' });
  }
});
test('a stopped match prints only the refusal even with a broken Gemini launcher', () => {
  const launcher = path.join(home, require('../lib/agents').GEMINI_AGENTAPI);
  fs.rmSync(launcher, { force: true });
  fs.mkdirSync(launcher, { recursive: true });
  assert.match(cli('--auto', 'task').stderr.trim(), line);
});
