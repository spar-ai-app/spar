'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-grok-')));
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
const root = path.join(temp, 'user');
fs.mkdirSync(root, { mode: 0o700 });
process.env.HOME = process.env.USERPROFILE = root;
process.env.SPAR_HUB_DIR = path.join(root, 'hub');
const cli = (...args) => cp.spawnSync(process.execPath, [path.resolve(__dirname, '../bin/spar.js'), ...args],
  { encoding: 'utf8', timeout: 15000, cwd: root });
const code = cli('--code', '--right', 'grok', 'example');
assert.notEqual(code.status, 0);
assert.match(code.stdout + code.stderr, /Grok.*terminal chat/);
const connector = cli('runs', 'always-player', 'grok:grok-demo');
assert.notEqual(connector.status, 0);
assert.match(connector.stdout + connector.stderr, /Grok.*terminal chat/);
const codePair = cli('--code', '--auto', '--players', 'claude,grok:grok-demo', 'example');
assert.notEqual(codePair.status, 0);
assert.match(codePair.stdout + codePair.stderr, /Grok.*terminal chat/);
const spawn = cp.spawn;
let fixture;
cp.spawn = (cmd, args, options) => {
  if (cmd !== '/usr/bin/sandbox-exec' || !fixture || args[2] !== fixture) return spawn(cmd, args, options);
  assert.equal(args[0], '-p');
  assert.equal(options.detached, true);
  assert.equal(options.shell, false);
  return spawn(fixture, args.slice(3), options);
};
const players = require('../lib/players');
assert.deepEqual(players.subscriptionChoice('grok:grok-test'), { id: 'grok', model: 'grok-test' });
assert.match(require('../lib/connector-recipes').connectorRefusal('grok'), /terminal chat/);
if (process.platform !== 'darwin') {
  const unsupported = cli('--left', 'grok', 'example');
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stdout + unsupported.stderr, /Grok.*macOS/);
}
if (process.platform === 'win32') process.exit(0);

async function test() {
  const run = require('../lib/run');
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const grok = require('../lib/grok');
  const install = path.join(root, 'bin');
  fs.mkdirSync(install);
  const fake = path.join(install, 'cursor-agent');
  fs.writeFileSync(fake, `#!${process.execPath}
'use strict';
const fs = require('fs'), assert = require('assert');
const args = process.argv.slice(2);
if (args[0] === 'models') console.log('auto - Auto\\nother - Other\\ncursor-grok-test - Test\\n\\u200bgrok-4.7-medium - Medium');
else {
  const model = args.at(-1);
  assert.deepStrictEqual(args, ['-p','--mode','ask','--sandbox','enabled','--output-format','json','--model',model]);
  let result = fs.readFileSync(0, 'utf8');
  if (result.includes('fixture billing')) {
    console.error('Authorization: Custom dTpw\\r\\n folded quota secret');
    process.exitCode = 1;
  }
  if (result.includes('Version 1 by claude')) result = '<answer>Reviewed by ' + model + '</answer>';
  else assert.strictEqual(model, 'grok-4.7-medium');
  if (result === 'timeout') {
    require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").writeFileSync(process.argv[1], "leaked"), 600)', __filename + '.leak'], { stdio: 'ignore' });
    setInterval(() => {}, 1000);
  }
  console.log(JSON.stringify({type:'result', subtype:'success', is_error:false, session_id:'abc', result}));
}
`, { mode: 0o700 });
  process.env.PATH = install;
  process.env.CURSOR_API_KEY = process.env.OTHER_KEY = 'fake';
  await assert.rejects(grok.prepare(), /grok.com\/dashboard\/billing/);
  const file = path.join(root, '.spar', 'grok-limit');
  const confirm = /https:\/\/grok\.com\/dashboard\/billing.*spar players limit grok off.*spar players limit grok capped/;
  async function status() {
    const lines = [];
    await players.runPlayers(['limit', 'grok'], line => lines.push(line));
    return lines.join('');
  }
  assert.match(await status(), /no .*confirmation.*recorded/i);
  const now = Date.now();
  const month = 30 * 86400000;
  for (const record of ['off', 'capped', 'null', '{"value":"off"}',
    JSON.stringify({ value: 'off', recordedAt: String(now) })]) {
    fs.writeFileSync(file, record, { mode: 0o600 });
    await assert.rejects(grok.prepare(), confirm);
    assert.match(await status(), /no .*confirmation.*recorded/i);
  }
  const clock = Date.now;
  try {
    Date.now = () => now;
    await players.runPlayers(['limit', 'grok', 'off'], () => {});
    const saved = fs.readFileSync(file, 'utf8');
    assert.deepEqual(JSON.parse(saved), { value: 'off', recordedAt: now });
    for (const delta of [-300000, month - 1]) {
      Date.now = () => now + delta;
      const current = await status();
      assert.match(current, /off.*expires/i);
      assert.ok(current.includes(new Date(now + month).toISOString().slice(0, 10)));
      assert.equal(fs.readFileSync(file, 'utf8'), saved);
    }
    for (const delta of [-300001, month]) {
      Date.now = () => now + delta;
      await assert.rejects(grok.prepare(), confirm);
    }
    Date.now = () => now + month;
    const expired = await status();
    assert.match(expired, /off.*expired/i);
    assert.ok(expired.includes(new Date(now + month).toISOString()));
    assert.match(expired, confirm);
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
  } finally { Date.now = clock; }
  await players.runPlayers(['limit', 'grok', 'capped'], () => {});
  await assert.rejects(players.runPlayers(['limit', 'grok', 'on'], () => {}), /billing/);
  process.env.PATH = root;
  await assert.rejects(grok.prepare(), /Install cursor-agent/);
  process.env.PATH = install;
  const shell = path.join(root, 'cursor-agent');
  fs.writeFileSync(path.join(root, 'private'), 'private marker');
  fs.writeFileSync(path.join(temp, 'shared'), 'shared marker');
  const controlHome = path.join(root, '.spar', 'control', 'home');
  fs.mkdirSync(controlHome, { recursive: true });
  const mask = process.umask(0o177);
  try {
    fs.writeFileSync(shell, `#!/bin/sh
parent="$HOME/../../.."
blocked=1
/bin/cat "$parent/private" && blocked=0
/bin/cat "$parent/../shared" && blocked=0
[ "$blocked" = 1 ] || exit 1
/usr/bin/touch "$parent/changed" && exit 1
/usr/bin/touch "$HOME/inside" ./inside || exit 1
: > /dev/null || exit 1
echo "grok-probe - Probe"
`, { mode: 0o700 });
  } finally { process.umask(mask); }
  fs.chmodSync(shell, 0o700);
  fs.accessSync(shell, fs.constants.X_OK);
  if (platform === 'darwin') {
    // The unsandboxed control must reach the bait and fail the isolation check.
    const control = cp.spawnSync(shell, ['models'], { cwd: root, env: { HOME: controlHome }, encoding: 'utf8' });
    assert.equal(control.stdout, 'private markershared marker');
    assert.equal(control.status, 1);
    // A real Seatbelt when available, otherwise require the real refusal.
    const probe = cp.spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']);
    process.env.PATH = root;
    if (probe.status !== 0) await assert.rejects(grok.prepare(), /sandbox-exec/);
    else {
      assert.equal((await grok.prepare()).model, 'grok-probe');
      assert(!fs.existsSync(path.join(root, 'changed')));
    }
    process.env.PATH = install;
  }
  // Run the whole CLI with only the fixture launch substituted.
  const preload = path.join(root, 'fixture.cjs');
  fs.writeFileSync(preload, `
Object.defineProperty(process, 'platform', { value: 'darwin' });
const cp = require('node:child_process'), spawn = cp.spawn;
cp.spawn = (cmd, args, options) => cmd === '/usr/bin/sandbox-exec' && args[2] === ${JSON.stringify(fake)}
  ? spawn(args[2], args.slice(3), options) : spawn(cmd, args, options);
`);
  for (const [selector, model] of [['grok', 'grok-4.7-medium'], ['grok:cursor-grok-test', 'cursor-grok-test']]) {
    const state = fs.mkdtempSync(path.join(root, 'state-'));
    const match = cp.spawnSync(process.execPath, ['-r', preload, path.resolve(__dirname, '../bin/spar.js'),
      '--auto', '--turns', '2', '--players', 'claude,' + selector, 'fixture task'], {
      cwd: root, encoding: 'utf8', timeout: 15000, env: { ...process.env, FAKE_STATE: state, NO_COLOR: '1',
        PATH: [install, path.join(__dirname, 'fakes/bin'), path.dirname(process.execPath), '/usr/bin', '/bin'].join(':') },
    });
    const output = match.stdout + match.stderr;
    assert.equal(match.status, 0, output);
    assert.ok(output.includes('Reviewed by ' + model), output);
  }
  const failed = cp.spawnSync(process.execPath, ['-r', preload, path.resolve(__dirname, '../bin/spar.js'),
    '--auto', '--turns', '2', '--players', 'grok,claude', 'fixture billing'], {
    cwd: root, encoding: 'utf8', timeout: 15000, env: { ...process.env, NO_COLOR: '1',
      PATH: [install, path.join(__dirname, 'fakes/bin'), path.dirname(process.execPath), '/usr/bin', '/bin'].join(':') },
  });
  const terminal = failed.stdout + failed.stderr;
  assert.match(terminal, /grok.com\/dashboard\/billing.*grok-errors/);
  assert.doesNotMatch(terminal, /dTpw|folded|secret/);
  assert.ok(players.validPlayer('grok'));
  const dirs = new Set();
  const launchCli = run.runCli;
  fixture = fake;
  // Inspect the sandbox request, then run only the made-up fixture outside Seatbelt.
  run.runCli = async (bin, args, options) => {
    const { cwd, env, sandboxProfile, timeoutMs, launch } = options;
    assert.equal(launch.command, fake);
    assert.ok(timeoutMs > 0);
    assert.match(sandboxProfile, /deny file-read/);
    assert.match(sandboxProfile, /deny file-write/);
    const deny = sandboxProfile.split('\n').find(line => line.startsWith('(deny file-read'));
    for (const dir of ['/private/tmp', '/private/var/folders', '/Volumes', '/Users/Shared']) {
      assert.ok(deny.includes('(subpath "' + dir + '")'), deny);
    }
    assert.ok(sandboxProfile.includes('(allow file-write* (literal "/dev/null"))'));
    assert.equal(env.OTHER_KEY ?? env.CURSOR_API_KEY, undefined);
    assert.equal(fs.statSync(env.HOME).mode & 0o777, 0o700);
    assert.equal(fs.readlinkSync(path.join(env.HOME, 'Library/Keychains')), path.join(root, 'Library/Keychains'));
    assert.deepEqual(fs.readdirSync(cwd), []);
    assert(!dirs.has(cwd));
    dirs.add(cwd);
    return launchCli(bin, args, options);
  };
  const agent = await grok.prepare();
  assert.equal(agent.model, 'grok-4.7-medium');
  assert.equal((await grok.prepare('cursor-grok-test')).model, 'cursor-grok-test');
  for (const id of ['auto', 'other', 'grok-missing']) await assert.rejects(grok.prepare(id), { message: 'Choose a listed Grok model: cursor-grok-test, grok-4.7-medium.' });
  const prompt = '--force $(false) ' + 'a'.repeat(200000);
  const provenance = {};
  const result = await agent.play({ prompt, provenance });
  assert.equal(result.text, prompt);
  assert(!result.session);
  assert.equal(provenance.session_id, 'abc');
  assert.equal(provenance.usage, null);
  const attempt = { provider: provenance };
  require('../lib/hub/matches').attemptProvenance(attempt, { id: 'grok' });
  assert.equal(attempt.provenance.usage, 'unknown');
  assert.equal(attempt.provenance.model, 'spar_observed');
  assert.equal(provenance.model, agent.model);
  await assert.rejects(agent.play({ prompt: 'timeout', timeoutMs: 300 }), error => {
    assert.equal(error.timedOut, true);
    assert.match(error.message, /^cursor-agent timed out\. Details: /);
    assert.match(fs.readFileSync(error.message.split(' Details: ')[1], 'utf8'), /abc/);
    return true;
  });
  await new Promise(resolve => setTimeout(resolve, 800));
  assert(!fs.existsSync(fake + '.leak'));
  run.runCli = async () => ({ code: 0, stdout: 'other - Other\ngrok-first - First\ngrok-second - Second', stderr: '' });
  assert.equal((await grok.prepare()).model, 'grok-first');
  for (const dir of dirs) assert(!fs.existsSync(dir));
  for (const stdout of ['oops', '{}', '{"type":"result","is_error":false,"subtype":"success","result":" "}',
    '{"type":"result","is_error":true,"result":"oops"}']) {
    run.runCli = async () => ({ code: 0, stdout, stderr: '' });
    await assert.rejects(agent.play({ prompt }));
  }
  for (const [code, stdout, stderr] of [
    [0, '{"type":"result","is_error":true,"result":"sandbox-exec: example"}', ''],
    [1, 'sandbox-exec: example', ''],
    [0, '{}', 'sandbox-exec: example'],
    [1, '', 'note: sandbox-exec: example'],
  ]) {
    run.runCli = async () => ({ code, stdout, stderr });
    await assert.rejects(agent.play({ prompt }), { message: /^cursor-agent failed/ });
  }
  for (const [stderr, reason] of [['quota exceeded', /quota/i], ['Authentication required', /cursor-agent login/],
    ['Authentication required, quota exceeded, sandbox-exec: timeout', /cursor-agent login/],
    ['quota exceeded, sandbox_apply timeout', /^Grok stopped because of quota/],
    ['sandbox-exec: authentication failed', /^Cursor sandbox-exec failed/],
    ['sandbox-exec: billing failed', /^Cursor sandbox-exec failed/],
    ['note: sandbox-exec: authentication failed', /cursor-agent login/],
    ['sandbox-exec: timeout', /^Cursor sandbox-exec failed/], ['note\nsandbox-exec: failed', /^Cursor sandbox-exec failed/],
    ['sandbox_apply failed', /^cursor-agent failed/],
    ['sandbox failure', /^cursor-agent failed/], ['sandbox request timeout', /timed out/], ['failed', /^cursor-agent failed/]]) {
    run.runCli = async () => ({ code: 1, stdout: '', stderr });
    await assert.rejects(agent.play({ prompt }), { message: reason });
  }
  const missing = 'spawn /usr/bin/sandbox-exec ENOENT';
  run.runCli = async () => { throw Object.assign(new Error(missing), { code: 'ENOENT' }); };
  const stat = fs.statSync;
  try {
    fs.statSync = (file, ...args) => file === '/usr/bin/sandbox-exec' ? stat(fake) : stat(file, ...args);
    await assert.rejects(grok.prepare(), { message: /^cursor-agent failed/ });
    fs.statSync = (file, ...args) => file === '/usr/bin/sandbox-exec' ? stat(fake + '.missing', ...args) : stat(file, ...args);
    await assert.rejects(grok.prepare(), error => {
      assert.match(error.message, /^Cursor sandbox-exec failed\..* Details: /);
      assert.equal(fs.readFileSync(error.message.split(' Details: ')[1], 'utf8'), missing);
      return true;
    });
  } finally { fs.statSync = stat; }
  const folder = path.join(root, '.spar', 'grok-errors');
  const header = 'Authorization: Custom dTpw\r\n folded quota secret';
  const billing = 'Grok stopped because of quota or billing. Check https://grok.com/dashboard/billing.';
  const files = [];
  for (const [stderr, stdout] of [
    [header, 'private stdout'],
    ['quota', JSON.stringify({ is_error: true, result: 'Quota exhausted until Friday' })],
    ['quota', JSON.stringify({ error: { message: 'Quota resets tomorrow' } })],
    ['quota\nQuota exhausted until Monday', ''],
    ['', JSON.stringify({ is_error: true, result: 'Billing declined for user@example.com', session_id: 'private' })],
    ...['Authorization: Basic dTpw', 'Authorization: Custom x', 'Bearer y', 'Basic z', 'Token a',
      'api-key=b', 'Cookie: id=c'].map(value => ['Quota exceeded; ' + value, '']),
    ['Quota exhausted until Friday\x1b[31m for a+b@example.org Bearer abc123 sk-short ' + 'é'.repeat(40000), ''],
  ]) {
    let calls = 0;
    run.runCli = async () => {
      calls++;
      return { code: stderr ? 1 : 0, stdout, stderr };
    };
    await assert.rejects(agent.play({ prompt }), error => {
      assert.doesNotMatch(error.message, /Authorization|Custom|dTpw|folded|secret|private stdout/);
      const file = error.message.split(' Details: ')[1];
      assert.equal(error.message, billing + ' Details: ' + file);
      assert.equal(path.dirname(file), folder);
      assert.equal(fs.lstatSync(folder).mode & 0o777, 0o700);
      assert.equal(fs.lstatSync(file).mode & 0o777, 0o600);
      assert.deepEqual(fs.readFileSync(file), Buffer.from(stdout + stderr).subarray(0, 65536));
      files.push(file);
      return true;
    });
    assert.equal(calls, 1);
  }
  assert.deepEqual(fs.readdirSync(folder).sort(), files.slice(-5).map(file => path.basename(file)).sort());
  fs.renameSync(folder, folder + '-old');
  const target = path.join(root, 'target');
  fs.mkdirSync(target, { mode: 0o700 });
  fs.symlinkSync(target, folder);
  run.runCli = async () => ({ code: 1, stdout: header, stderr: '' });
  await assert.rejects(grok.prepare(), { message: billing + ' Details unavailable.' });
  assert.deepEqual(fs.readdirSync(target), []);
  Object.defineProperty(process, 'platform', { value: platform });
}
test().catch(error => { console.error(error); process.exitCode = 1; });
