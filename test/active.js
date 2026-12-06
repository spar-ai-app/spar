'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { signalWhenReady } = require('./fakes/signal-runner');
const { activeMatches, registerMatch, pidAlive } = require('../lib/active');

module.exports = function checkActive(ok, run) {
  const dir = path.join(os.homedir(), '.spar', 'active');
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const node = process.execPath;
  const registration = `require(${JSON.stringify(require.resolve('../lib/active'))}).registerMatch(['codex'])`;
  const child = (code, env) => spawnSync(node, ['-e', code], {
    encoding: 'utf8', timeout: 10_000, env: { ...process.env, ...env },
  });
  for (const [ending, status] of [['', 0], ["throw new Error('fixture error')", 1]]) {
    const result = child(`void ${registration}; ${ending}`);
    assert.equal(result.status, status, result.stderr);
    if (ending) assert.match(result.stderr, /fixture error/);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  const signalCode = `void ${registration}; console.log('registered'); setInterval(() => {}, 1000);`;
  if (process.platform === 'win32') {
    // child.kill(SIGINT) forcibly terminates on Windows. Simulate a console Ctrl-C instead.
    const result = child(`${signalCode} process.emit('SIGINT');`);
    assert.equal(result.status, 130, result.stderr);
  } else {
    const result = signalWhenReady([node, '-e', signalCode], {
      env: process.env, readyPattern: '^registered', signal: 'SIGINT',
    });
    assert.equal(result.code, 130, result.output);
    assert.equal(result.signalled, true);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
  ok('active match records are removed on exit, thrown errors and Ctrl-C');

  const once = child(`
    process.once('SIGINT', () => setImmediate(() => console.log('cleanup completed')));
    void ${registration};
    process.emit('SIGINT');
  `);
  assert.equal(once.status, 0, once.stderr);
  assert.equal(once.stdout.trim(), 'cleanup completed');
  assert.deepEqual(fs.readdirSync(dir), []);
  ok('active match cleanup lets pre-registered one-shot SIGINT handlers finish');

  const dead = Number(child('console.log(process.pid)').stdout);
  assert.ok(Number.isInteger(dead) && dead > 0);
  const stale = path.join(dir, `${dead}-${randomUUID()}.json`);
  fs.writeFileSync(stale, JSON.stringify({ pid: dead, players: ['codex'] }));
  assert.deepEqual(activeMatches(), []);
  assert.equal(fs.existsSync(stale), false);
  const windowsKill = expected => (pid, signal) => {
    assert.equal(pid, 42);
    assert.equal(signal, 0);
    if (expected) throw Object.assign(new Error(expected), { code: expected });
  };
  assert.equal(pidAlive(42, windowsKill()), true);
  assert.equal(pidAlive(42, windowsKill('EPERM')), true);
  assert.equal(pidAlive(42, windowsKill('ESRCH')), false);
  ok('active match readers remove stale PIDs and use a Windows-compatible signal-zero check');

  const one = registerMatch(['codex']);
  const two = registerMatch(['codex', 'gemini']);
  try {
    const records = activeMatches();
    assert.equal(records.length, 2);
    assert.ok(records.every(record => record.pid === process.pid && record.mode === 'chat' && Date.parse(record.started_at)));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      for (const file of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
    }
    const chat = run(['--auto', '--turns', '1', 'Check coordination'], { pass: 1 });
    assert.equal(chat.status, 0, chat.stderr);
    assert.match(chat.stderr, /^2 other matches are running and also use Codex\. They share Codex usage limits\.$/m);
    for (const args of [['doctor'], ['players', 'list']]) {
      const listing = run(args);
      assert.equal(listing.status, 0, listing.stderr);
      assert.match(listing.stderr, /Active matches: 2 \(Codex, Gemini\)/);
    }
    assert.equal(activeMatches().length, 2);
  } finally {
    two.release();
    one.release();
  }
  ok('chat continues after an overlap warning, and doctor and players list show active matches');

  const freshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-active-home-'));
  const home = os.homedir;
  let holder;
  try {
    try {
      os.homedir = () => freshHome;
      holder = registerMatch(['codex']);
    } finally { os.homedir = home; }
    const env = { HOME: freshHome, USERPROFILE: freshHome };
    const skipped = run(['--no-history', '--auto', '--turns', '1', 'Check coordination'], { history: true, env });
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stderr, /^1 other match is running and also uses Codex\. They share Codex usage limits\.$/m);
    assert.equal(fs.existsSync(path.join(freshHome, '.spar')), false);
    assert.deepEqual(activeMatches().map(record => record.players), [['codex']]);
  } finally {
    holder?.release();
    fs.rmSync(freshHome, { recursive: true, force: true });
  }
  ok('--no-history warns about a running match and leaves .spar absent');

  if (process.getuid) {
    const homePermissions = child(`
      process.umask(0o002);
      const fs = require('node:fs');
      const path = require('node:path');
      const base = path.join(require('node:os').homedir(), '.spar');
      fs.chmodSync(base, 0o775);
      const assert = require('node:assert/strict');
      const active = require(${JSON.stringify(require.resolve('../lib/active'))});
      try {
        assert.throws(() => active.activeMatches(), { code: 'ESPARPRIVATE' });
      } finally {
        fs.chmodSync(base, 0o700);
      }
      fs.rmdirSync(path.join(base, 'active'));
      const match = active.registerMatch(['codex']);
      assert.equal(fs.statSync(path.join(base, 'active')).mode & 0o777, 0o700);
      assert.deepEqual(active.activeMatches().map(record => record.players), [['codex']]);
      match.release();
    `, { TMPDIR: 'relative-temp-path' });
    assert.equal(homePermissions.status, 0, homePermissions.stderr);
    ok('umask 0002 keeps the home registry private and a relative temp path does not hide it');

    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-active-permissions-'));
    const registry = path.join(temp, 'spar-active-' + process.getuid());
    const attempt = () => child(`require(${JSON.stringify(require.resolve('../lib/active'))}).registerMatch(['codex'], undefined, { noHistory: true })`,
      { TMPDIR: temp });
    try {
      fs.symlinkSync(temp, registry);
      assert.match(attempt().stderr, /needs a private directory owned by the current user/);
      fs.unlinkSync(registry);
      fs.mkdirSync(registry);
      fs.chmodSync(registry, 0o755);
      assert.match(attempt().stderr, /needs a private directory owned by the current user/);
      assert.equal(fs.statSync(registry).mode & 0o777, 0o755);
      // A planted temp folder must not block matches that keep their registry in ~/.spar.
      const homeMatch = child(`require(${JSON.stringify(require.resolve('../lib/active'))}).registerMatch(['codex'])`, { TMPDIR: temp });
      assert.equal(homeMatch.status, 0, homeMatch.stderr);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
    ok('the temp registry refuses symlinks and directories accessible to other users, without blocking ~/.spar matches');
  }

  const repos = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-active-'));
  const first = path.join(repos, 'first');
  const second = path.join(repos, 'second');
  for (const repo of [first, second]) {
    const init = spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
  }
  const code = registerMatch(['codex'], first);
  try {
    const refusal = child(`require(${JSON.stringify(require.resolve('../lib/active'))}).registerMatch(['claude'], ${JSON.stringify(first)}, { noHistory: true })`);
    assert.equal(refusal.status, 1);
    const message = 'Another code match is already working in this folder. Wait for it or use a separate clone.';
    assert.ok(refusal.stderr.includes(message), refusal.stderr);
    if (process.platform === 'darwin') {
      const cli = run(['--code', '--auto', '--turns', '1', 'Check refusal'], { cwd: first });
      assert.equal(cli.status, 1);
      assert.ok(cli.stderr.includes(message), cli.stderr);
      assert.equal(cli.log, '');
    }
    const chat = run(['--auto', '--turns', '1', 'Chat in the active repo'], { cwd: first, pass: 1 });
    assert.equal(chat.status, 0, chat.stderr);
    assert.match(chat.stderr, /^1 other match is running and also uses Codex\. They share Codex usage limits\.$/m);
    ok('a chat match can run inside a repo with an active code match');

    const other = registerMatch(['claude'], second);
    try {
      assert.deepEqual(activeMatches().map(record => record.repo).sort(), [first, second].map(dir => fs.realpathSync(dir)).sort());
    } finally { other.release(); }
  } finally {
    code.release();
    fs.rmSync(repos, { recursive: true, force: true });
  }
  assert.deepEqual(activeMatches(), []);
  ok('code matches refuse another process in the same repo and allow a different folder');
};
