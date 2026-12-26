'use strict';
// `spar stop` during the model check of `spar plan` ends the check at once.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

if (process.platform === 'win32') {
  console.log('skipped: the stand-in claude is a script with a #! line, which Windows cannot start');
  process.exit(0);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-home-'));
const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = process.env.USERPROFILE = home;
process.on('exit', () => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const spar = path.join(__dirname, '..', '..', 'bin', 'spar.js');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A HOME and a PATH of their own, so only the stand-in claude can be found.
function setUp(name, hang) {
  const root = path.join(home, name);
  const bin = path.join(root, 'bin'), cwd = path.join(root, 'work');
  const marker = path.join(root, 'check.pid'), calls = path.join(root, 'calls');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(cwd);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'auth') console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
else if (args.includes('--help')) console.log('  --model <name>');
else if (args.includes('--version')) console.log('2.0.0 (Claude Code)');
else {
  let input = '';
  process.stdin.on('data', chunk => { input += chunk; }).on('end', () => {
    const check = input.trim() === 'Reply only with OK.';
    fs.appendFileSync(${JSON.stringify(calls)}, check ? 'check;' : 'turn;');
    if (check && ${hang}) {
      fs.writeFileSync(${JSON.stringify(marker + '.new')}, String(process.pid));
      fs.renameSync(${JSON.stringify(marker + '.new')}, ${JSON.stringify(marker)});
      setTimeout(() => {}, 60000);
      return;
    }
    console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-fixture', tools: [], mcp_servers: [] }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'OK', session_id: 's' }));
  });
}
`, { mode: 0o755 });
  const env = { HOME: root, USERPROFILE: root, PATH: [bin, '/usr/bin', '/bin'].join(path.delimiter),
    TMPDIR: os.tmpdir(), SPAR_TEST_DISABLE_API_KEYCHAIN: '1' };
  const args = [spar, 'plan', '--planner', 'claude', '--players', 'claude:opus', 'Write a note'];
  const read = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split(';').filter(Boolean) : []);
  return { env, cwd, args, marker, read };
}

function notStopped() {
  const { env, cwd, args, read } = setUp('go', false);
  const run = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.deepEqual(read().slice(0, 2), ['check', 'turn'], run.stdout + run.stderr);
}

async function stopped() {
  const { env, cwd, args, marker, read } = setUp('stop', true);
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', pid;
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const closed = new Promise(resolve => child.on('close', resolve));
  try {
    for (const end = Date.now() + 30000; !fs.existsSync(marker); await sleep(50)) {
      assert.ok(Date.now() < end && child.exitCode === null, 'the model check never started\n' + output);
    }
    pid = Number(fs.readFileSync(marker, 'utf8'));
    const stop = spawnSync(process.execPath, [spar, 'stop', '--reason', 'test'], { cwd, env, encoding: 'utf8' });
    assert.equal(stop.status, 0, stop.stderr);
    const code = await Promise.race([closed, sleep(10000).then(() => 'still running')]);
    assert.notEqual(code, 'still running', 'spar plan was still running 10 s after spar stop\n' + output);
    assert.notEqual(code, 0, output);
    assert.match(output, /spar is stopped/);
    for (const end = Date.now() + 3000; alive(pid) && Date.now() < end;) await sleep(50);
    assert.equal(alive(pid), false, 'the model check process is still running');
    assert.deepEqual(read(), ['check'], 'no planner turn may start');
  } finally {
    child.kill('SIGKILL');
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  }
}

(async () => {
  notStopped();
  await stopped();
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
