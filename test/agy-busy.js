'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-busy-'));
Object.assign(process.env, { HOME: home, USERPROFILE: home, FAKE_STATE: home,
  PATH: path.join(__dirname, 'fakes/bin') + path.delimiter + process.env.PATH });
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const { probeStatus, recipes, probeFile, connectorRefusal } = require('../lib/connector-recipes');
const pass = { passed: true, provider: 'gemini', platform: process.platform, recipe: recipes.gemini.id, version: '1.5.23' };
const lock = path.join(home, '.gemini/antigravity-cli/agy-launcher.lock');
fs.mkdirSync(path.dirname(lock), { recursive: true });
const id = 'cf66acb7-9639-48f6-851f-57346ec721a9';
const hold = match_id => fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, estimated: true, start: 'live', match_id }));
const status = () => probeStatus('gemini', undefined, process.platform, [pass]);
hold(id);
assert.equal(status(), 'busy', 'Gemini launcher contention is busy');
const message = 'Gemini is busy in another match (' + id + '); it will be free when that ends.';
assert.equal(connectorRefusal('gemini'), message);
for (const value of [undefined, '/private/blue-lake', 'secret-token']) {
  hold(value);
  assert.equal(connectorRefusal('gemini'), 'Gemini is busy in another match; it will be free when that ends.');
}
fs.unlinkSync(lock);
{
  const { cliVersion } = require('../lib/run');
  const launches = path.join(home, 'env-launches');
  fs.writeFileSync(launches, '');
  const count = () => fs.readFileSync(launches, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const command = ['agy', '--version'];
  assert.equal(cliVersion('agy'), pass.version);
  assert.equal(cliVersion('agy'), pass.version);
  assert.deepEqual(count(), [command, command], 'two default reads launch agy twice');
  fs.writeFileSync(launches, '');
  const codePass = { ...pass, provider: 'gemini-code', platform: 'darwin', recipe: recipes['gemini-code'].id };
  process.env.FAKE_AGY_VERSION_WAIT = 'hang';
  const refusal = require('../lib/agents').geminiCodeRefusal(undefined, 'darwin', [codePass]);
  assert.equal(refusal, 'agy took too long to report its version.');
  assert.equal(cliVersion('agy', { cached: true }), null);
  assert.deepEqual(count(), [command, command], 'both timed out reads ran');
  fs.writeFileSync(launches, '');
  process.env.FAKE_AGY_VERSION_WAIT = 'slow';
  assert.equal(cliVersion('agy', { cached: true }), pass.version);
  delete process.env.FAKE_AGY_VERSION_WAIT;
  assert.equal(cliVersion('agy', { cached: true }), pass.version);
  assert.deepEqual(count(), [command], 'retry after timeout succeeds and two cached reads launch agy once');
}
{
  const original = process.env.PATH;
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  if (process.platform === 'win32') {
    fs.copyFileSync(path.join(__dirname, 'fakes/bin/agy.cmd'), path.join(bin, 'agy.cmd'));
    fs.writeFileSync(path.join(home, 'agy.js'), 'process.exit(1);');
  } else fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + original;
  assert.equal(status(), 'no_version');
  const windows = process.platform === 'win32';
  const file = windows ? path.join(home, 'agy.js') : path.join(bin, 'agy');
  const writeVersion = version => fs.writeFileSync(file, windows
    ? `console.log(process.env.FAKE_VERSION_OVERRIDE || '${version}');`
    : `#!/bin/sh\necho "\${FAKE_VERSION_OVERRIDE:-${version}}"\n`);
  writeVersion('2.0.0');
  const { cliVersion } = require('../lib/run');
  assert.equal(cliVersion('agy', { cached: true }), '2.0.0');
  process.env.FAKE_VERSION_OVERRIDE = '3.0.0';
  assert.equal(cliVersion('agy'), '3.0.0', 'a probe detects an update');
  assert.equal(cliVersion('agy', { cached: true }), '2.0.0');
  delete process.env.FAKE_VERSION_OVERRIDE;
  writeVersion('4.0.0');
  const changed = new Date(Date.now() - 60000);
  fs.utimesSync(file, changed, changed);
  assert.equal(cliVersion('agy', { cached: true }), '4.0.0', 'same path, replaced CLI');
  // Simulate a rewrite within one filesystem tick, including unchanged ctime.
  const real = fs.realpathSync(file);
  const before = fs.statSync(real, { bigint: true });
  const stat = fs.statSync;
  const old = { ...pass, version: '4.0.0' };
  const code = { ...old, provider: 'gemini-code', platform: 'darwin', recipe: recipes['gemini-code'].id };
  fs.statSync = (name, options) => name === real && options?.bigint ? before : stat(name, options);
  try {
    for (const version of ['5.0.0', '6.0.0']) {
      writeVersion(version);
      assert.equal(stat(file, { bigint: true }).size, before.size);
      assert.equal(cliVersion('agy', { cached: true }), old.version, 'metadata still matches');
      assert.equal(cliVersion('agy'), version, 'same size and timestamps, rewritten CLI');
      assert.equal(probeStatus('gemini', undefined, process.platform, [old]), 'stale');
      assert.ok(require('../lib/agents').geminiCodeRefusal(undefined, 'darwin', [code]).includes('agy ' + version));
    }
  } finally { fs.statSync = stat; }
  process.env.PATH = original;
}

async function checkRun() {
  const { openHub, addAccount, addProject } = require('../lib/hub/store');
  require('../lib/players').listedPlayerIds = require('../lib/players').playerIds = () => ['gemini', 'claude', 'codex'];
  require('../lib/agents').connectorRefusal = name => name === 'gemini' ? connectorRefusal(name) : null;
  const { addRunTools, runScope } = require('../lib/hub/runs');
  const { callTool } = require('../lib/hub/mcp');
  const db = openHub(path.join(home, 'hub'));
  try {
    const account = addAccount(db, 'local', 'Blue Lake');
    const project = addProject(db, 'Blue Lake Supply');
    fs.mkdirSync(path.dirname(probeFile()), { recursive: true });
    if (process.platform === 'win32') require('../lib/players').privateWindowsAcl(path.dirname(probeFile()), true);
    fs.writeFileSync(probeFile(), JSON.stringify([pass]), { mode: 0o600 });
    const tools = new Map();
    const notes = [];
    addRunTools(db, { id: account }, tools, { onProgress: note => notes.push(note),
      busyDelay: async () => fs.unlinkSync(lock) });
    const call = async (name, args) => {
      const result = await callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked');
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    hold(id);
    const item = (await call('list_players', { project })).items.find(entry => entry.id === 'gemini');
    assert.equal(item.busy, true);
    assert.equal(item.code, 'busy');
    assert.equal(item.match_id, id);
    assert.equal(item.reason, message);
    const args = { project, task: 'Check Blue Lake Supply', players: ['gemini'], web: true };
    db.exec("INSERT INTO connector_run_settings VALUES ('approval')");
    const auto = await call('run', { project, task: args.task });
    assert.deepEqual(auto.disclosures.map(entry => entry.player).sort(), ['claude', 'codex']);
    assert.ok(fs.existsSync(lock));
    db.exec("DELETE FROM connector_run_settings WHERE key = 'approval'");
    const refused = await callTool(tools, { name: 'spar_run', arguments: { ...args, wait_for_busy: false } }, 'masked');
    assert.equal(refused.isError, true);
    assert.ok(refused.content[0].text.includes(message));
    const preview = await call('plan_run', args);
    assert.ok(preview.notices.includes(message));
    hold(id);
    const result = await call('start_run', { plan_id: preview.plan_id, progress: false, wait_seconds: 0 });
    assert.equal(result.status, 'running');
    assert.deepEqual(notes, Array(2).fill('waiting for Gemini to finish another match (' + id + ')'));
    await call('cancel_run', { run_id: result.run_id });
  } finally { db.close(); }
}
if (require('../lib/hub/store').sqlite()) checkRun().catch(error => { console.error(error); process.exitCode = 1; });
