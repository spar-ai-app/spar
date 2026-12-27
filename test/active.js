'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { signalWhenReady } = require('./fakes/signal-runner');
const { activeMatches, registerMatch, pidAlive } = require('../lib/active');

module.exports = function checkActive(ok, run, { sqlite }) {
  const dir = path.join(os.homedir(), '.spar', 'active');
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const node = process.execPath;
  const registration = `require(${JSON.stringify(require.resolve('../lib/active'))}).registerMatch(['codex'])`;
  const child = (code, env, timeout = 10_000) => spawnSync(node, ['-e', code], {
    encoding: 'utf8', timeout, env: { ...process.env, ...env },
  });
  const activeModule = require.resolve('../lib/active');
  const windowsOwners = child(`
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-active-owner-'));
    const registry = path.join(temp, 'spar-active-' + os.userInfo().username);
    fs.mkdirSync(registry);
    const systemRoot = process.env.SystemRoot;
    const tmpdir = os.tmpdir;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const getuid = process.getuid;
    const childProcess = require('node:child_process');
    const spawnSync = childProcess.spawnSync;
    const user = 'S-1-5-21-1-2-3-1001';
    const administrators = 'S-1-5-32-544';
    const rules = [user, 'S-1-5-18', administrators];
    let acl = { owner: administrators, user, administrator: true, elevated: true, rules };
    let status = 0;
    let spawns = 0;
    try {
      os.tmpdir = () => temp;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      delete process.getuid;
      process.env.SystemRoot = 'C:/Windows';
      // PowerShell 7 exports this; it must not reach Windows PowerShell 5.1.
      process.env.PSModulePath = 'C:/Program Files/PowerShell/7/Modules';
      childProcess.spawnSync = (_shell, args, options) => {
        spawns++;
        const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
        assert.doesNotMatch(script, /SetAccessControl/, 'checking the ACL must not rewrite the owner');
        assert.doesNotMatch(script, /Get-Acl|Get-Item|Test-Path|ConvertTo-Json|New-Object|Add-Type/i,
          'module cmdlets can fail to autoload in Windows PowerShell 5.1');
        assert.ok(!Object.keys(options.env).some(name => name.toLowerCase() === 'psmodulepath'));
        assert.equal(options.env.SPAR_ACTIVE_DIRECTORY, registry);
        assert.equal(options.env.SystemRoot, process.env.SystemRoot);
        assert.ok(Object.keys(options.env).every(name =>
          ['SystemRoot', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'SPAR_ACTIVE_DIRECTORY'].includes(name)));
        return { status, stdout: JSON.stringify(acl) };
      };
      const { registerMatch } = require(${JSON.stringify(activeModule)});
      const register = () => registerMatch(['codex'], undefined, { noHistory: true });
      const refuses = message => assert.throws(register, error => {
        assert.equal(error.code, 'ESPARPRIVATE');
        assert.match(error.cause?.message ?? '', message);
        return true;
      });
      register().release();
      assert.equal(spawns, 1, 'registration must check the temp registry ACL only once');
      const allowed = acl;
      for (const change of [
        { owner: 'S-1-5-21-1-2-3-1002' },
        { elevated: false },
        { administrator: false },
        ...['S-1-1-0', 'S-1-5-32-545', 'S-1-5-11'].map(sid => ({ rules: [...rules, sid] })),
      ]) {
        acl = { ...allowed, ...change };
        refuses(change.rules ? /untrusted ACL rule/i : /untrusted owner/i);
        assert.deepEqual(fs.readdirSync(registry), []);
      }
      acl = { ...allowed, owner: user, administrator: false, elevated: false };
      register().release();
      delete process.env.SystemRoot;
      refuses(/SystemRoot is missing/i);
      process.env.SystemRoot = 'C:/Windows';
      status = 7;
      refuses(/PowerShell exited with code 7/i);
    } finally {
      delete require.cache[${JSON.stringify(activeModule)}];
      childProcess.spawnSync = spawnSync;
      os.tmpdir = tmpdir;
      Object.defineProperty(process, 'platform', platform);
      if (getuid) process.getuid = getuid;
      if (systemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = systemRoot;
      delete process.env.PSModulePath;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  `);
  assert.equal(windowsOwners.status, 0, windowsOwners.stderr);
  ok('Windows temp registry requires a trusted owner, elevated administrator token for group ownership, and a private ACL');

  if (process.platform === 'win32') {
    // Exercise the same temp registry as run(), which adds --no-history by default.
    // An uncaught failure here prints the underlying ACL error in CI.
    // A fresh temp folder, so this run creates the registry rather than reusing an earlier one.
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-active-native-'));
    try {
      const result = child(`require(${JSON.stringify(activeModule)})
        .registerMatch(['codex'], undefined, { noHistory: true }).release();`, { TEMP: temp, TMP: temp }, 30_000);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      // Read the owner with the same minimal environment lib/active.js gives Windows PowerShell 5.1.
      const registry = path.join(temp, 'spar-active-' + os.userInfo().username);
      const script = `$ErrorActionPreference = 'Stop'
        $sidType = [System.Security.Principal.SecurityIdentifier]
        $owner = [System.IO.DirectoryInfo]::new($env:SPAR_ACTIVE_DIRECTORY).GetAccessControl().GetOwner($sidType).Value
        $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        [System.Console]::Out.Write($owner + ' ' + $user)`;
      const env = { SPAR_ACTIVE_DIRECTORY: registry };
      for (const name of ['SystemRoot', 'windir', 'TEMP', 'TMP', 'USERPROFILE']) {
        if (process.env[name] !== undefined) env[name] = process.env[name];
      }
      const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const owner = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 30_000, env });
      assert.ifError(owner.error);
      assert.equal(owner.status, 0, owner.stderr);
      const [ownerSid, userSid] = owner.stdout.trim().split(' ');
      assert.match(userSid, /^S-1-(5|12)-/);
      assert.notEqual(ownerSid, 'S-1-5-32-544', 'the registry must not be owned by Administrators');
      assert.equal(ownerSid, userSid, 'the registry must be owned by the current user');
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
    ok('a native Windows child can create and use the no-history registry, owned by the current user SID');
  }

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
    const closed = child(`void ${registration}; process.emit('SIGHUP');`);
    assert.deepEqual([closed.status, closed.signal], [null, 'SIGHUP'], closed.stderr);
    assert.deepEqual(fs.readdirSync(dir), []);
    const fallback = child(`void ${registration}; process.kill = () => false; process.emit('SIGHUP');`);
    assert.deepEqual([fallback.status, fallback.signal], [129, null], fallback.stderr);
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

  // Windows ends the process outright on process.kill, so real signals are sent elsewhere only.
  if (process.platform !== 'win32') {
    for (const order of ['alone', 'second']) {
      for (const [signal, expected] of [['SIGINT', [130, null]], ['SIGTERM', [143, null]], ['SIGQUIT', [131, null]],
        ['SIGHUP', [null, 'SIGHUP']]]) {
        const result = child(`
          const fs = require('node:fs');
          const { registerMatch } = require(${JSON.stringify(activeModule)});
          const signal = '${signal}', order = '${order}';
          const unlink = fs.unlinkSync;
          let armed = order === 'alone', sent = 0;
          fs.unlinkSync = file => {
            if (armed && String(file).endsWith('.json')) { sent++; process.kill(process.pid, signal); }
            return unlink(file);
          };
          process.on('exit', () => console.log('sent=' + sent));
          const first = registerMatch(['codex']);
          // Queued before the release, so it runs just ahead of the first removal.
          if (order === 'second') setImmediate(() => setImmediate(() => {
            const next = registerMatch(['codex']);
            armed = true;
            next.release();
          }));
          first.release();
          setTimeout(() => console.log('went on'), 300);
        `);
        const context = `${signal} ${order}: ${result.stdout}${result.stderr}`;
        assert.deepEqual([result.status, result.signal], expected, context);
        assert.match(result.stdout, /sent=1/, context);
        assert.doesNotMatch(result.stdout, /went on/, context);
        assert.deepEqual(fs.readdirSync(dir), []);
      }
    }
    ok('a signal during the release of a match record still ends spar');
  }

  const counted = child(`
    const assert = require('node:assert/strict');
    const { registerMatch } = require(${JSON.stringify(activeModule)});
    const counts = () => ['SIGINT', 'SIGTERM', 'SIGHUP', 'exit'].map(name => process.listenerCount(name));
    const none = counts();
    const first = registerMatch(['codex']);
    const held = counts();
    assert.deepEqual(held, none.map(count => count + 1));
    first.release();
    assert.deepEqual(counts(), held, 'kept right after the release');
    registerMatch(['codex']).release();
    assert.deepEqual(counts(), held, 'no second exit listener');
    setImmediate(() => setImmediate(() => { assert.deepEqual(counts(), none); console.log('counted'); }));
  `);
  assert.equal(counted.status, 0, counted.stderr);
  assert.equal(counted.stdout.trim(), 'counted');
  assert.deepEqual(fs.readdirSync(dir), []);
  ok('signal handlers stay for two turns of the event loop after the last release');

  if (process.platform !== 'win32') {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-release-signal-'));
    try {
      const preload = path.join(temp, 'preload.cjs');
      fs.writeFileSync(preload, `
        const fs = require('node:fs'), path = require('node:path');
        const unlink = fs.unlinkSync;
        fs.unlinkSync = file => {
          if (/^\\d+-[a-f0-9-]{36}\\.json$/.test(path.basename(String(file)))) process.kill(process.pid, 'SIGINT');
          return unlink(file);
        };
      `);
      // A recorded match has its own signal listeners too, so it is checked apart.
      for (const history of sqlite ? [false, true] : [false]) {
        const hub = path.join(temp, 'hub');
        const env = { NODE_OPTIONS: '--require ' + JSON.stringify(preload), SPAR_HUB_DIR: hub };
        const match = run(['--auto', '-t', '1', 'question'], { history, env });
        assert.equal(match.status, 130, `history ${history}: ${match.stderr}`);
        assert.ok(match.stdout);
        assert.equal(fs.existsSync(path.join(hub, 'spar.db')), history, match.stderr);
      }
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
    ok('Ctrl-C while a finished match is given back exits with 130');
  }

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
    const deniedUptime = child(`
      require('node:os').uptime = () => { throw new Error('uptime unavailable'); };
      console.log(require(${JSON.stringify(activeModule)}).activeMatches().length);
    `);
    assert.equal(deniedUptime.stdout.trim(), '2', deniedUptime.stderr);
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
    const asJson = run(['players', 'list', '--json']);
    assert.equal(asJson.status, 0);
    assert.ok(asJson.stdout.endsWith('\n'));
    assert.deepEqual(asJson.stdout.split('\n').slice(1), ['']);
    const list = JSON.parse(asJson.stdout);
    assert.equal(list.version, 1);
    assert.equal(list.stopped, false);
    assert.ok(Array.isArray(list.notices));
    assert.ok(!Number.isNaN(Date.parse(list.generated_at)));
    for (const player of list.players) {
      assert.deepEqual(Object.keys(player), ['id', 'provider', 'kind', 'machine', 'state', 'reason', 'signed_in', 'limits', 'read_at', 'stale', 'reachable', 'input_limit_tokens', 'limited_until', 'paid_overage', 'connector_signed_in', 'waiting', 'running']);
      assert.ok(['ready', 'signed_out', 'unavailable', 'unknown', 'limited'].includes(player.state));
      assert.ok(player.reason === null || !/[\r\n]/.test(player.reason));
    }
    assert.equal(new Set(list.players.map(player => player.id)).size, list.players.length);
    const byId = Object.fromEntries(list.players.map(player => [player.id, player]));
    assert.equal(byId.codex.running, 2);
    assert.equal(byId.gemini.running, 1);
    assert.equal(byId.claude.running, 0);
    const asText = run(['players', 'list']);
    assert.equal(asText.stdout, '');
    for (const player of list.players) {
      assert.ok(asText.stderr.split('\n').some(line => line.startsWith(player.id + ' | ')), player.id);
    }
    if (os.homedir() !== undefined) assert.ok(!asJson.stdout.includes(JSON.stringify(os.homedir()).slice(1, -1)));
    if (process.env.HOME !== undefined) assert.ok(!asJson.stdout.includes(JSON.stringify(process.env.HOME).slice(1, -1)));
    assert.notEqual(run(['players', 'list', '--json', 'x']).status, 0);
    assert.equal(activeMatches().length, 2);
  } finally {
    two.release();
    one.release();
  }
  ok('chat continues after an overlap warning, and doctor and players list show active matches');
  ok('players list --json prints one JSON object with every player and counts its running matches');

  const other = registerMatch(['codex']);
  const moving = registerMatch(['claude', 'codex@work']);
  try {
    assert.equal(moving.warning, '1 other match is running.');
    const mine = () => activeMatches().filter(match => match.players.includes('codex@work'));
    const [before] = mine();
    moving.update(['codex', 'codex@work']);
    assert.deepEqual(mine(), [{ ...before, players: ['codex', 'codex@work'] }]);
    assert.equal(moving.warning, '1 other match is running and also uses Codex. They share Codex usage limits.');
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 2, 'one file for each match and nothing left over');
    if (process.platform !== 'win32') for (const file of files) assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
    moving.release();
    moving.update(['claude', 'codex@work']);
    assert.equal(mine().length, 0, 'a match that ended is not listed again');
  } finally {
    moving.release();
    other.release();
  }
  ok('a match whose player changes at its start is listed, and warned about, with the player that plays');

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

  // After a suspend, a process's own uptime can be shorter than the age of its live record.
  const suspended = child(`
    require('node:os').uptime = () => 3600;
    process.uptime = () => 0;
    require('node:fs').writeFileSync(require('node:path').join(${JSON.stringify(dir)}, process.pid + '-${randomUUID()}.json'),
      JSON.stringify({ pid: process.pid, started_at: new Date(Date.now() - 60000).toISOString(), players: ['codex'] }));
    console.log(require(${JSON.stringify(activeModule)}).activeMatches().length);
  `);
  assert.equal(suspended.stdout.trim(), '1', suspended.stderr);
  assert.deepEqual(activeMatches(), []);

  // The clock jumps two hours ahead while the match runs.
  const clockJump = child(`
    const os = require('node:os');
    os.uptime = () => 100;
    const active = require(${JSON.stringify(activeModule)});
    active.registerMatch(['codex']);
    os.uptime = () => 130;
    const now = Date.now;
    Date.now = () => now() + 7200000;
    console.log(active.activeMatches().length, active.activeMatches().length);
  `);
  assert.equal(clockJump.stdout.trim(), '1 1', clockJump.stderr);
  assert.deepEqual(activeMatches(), []);
  ok('a live match survives a forward clock change');

  // Linux names each boot, so a reboot is seen even when the new uptime is longer.
  const bootIds = child(`
    const fs = require('node:fs');
    const os = require('node:os');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    let boot = 'boot-one';
    const readFileSync = fs.readFileSync;
    fs.readFileSync = (file, ...args) => file === '/proc/sys/kernel/random/boot_id' ? boot + '\\n' : readFileSync(file, ...args);
    os.uptime = () => 100;
    const active = require(${JSON.stringify(activeModule)});
    active.registerMatch(['codex']);
    os.uptime = () => 50;
    const same = active.activeMatches().length;
    boot = 'boot-two';
    os.uptime = () => 5000;
    console.log(same, active.activeMatches().length);
  `);
  assert.equal(bootIds.stdout.trim(), '1 0', bootIds.stderr);
  ok('a changed boot ID drops an old record, and an unchanged one keeps it');

  const reused = path.join(dir, `${process.pid}-${randomUUID()}.json`);
  const beforeBoot = JSON.stringify({ pid: process.pid, started_at: '2000-01-01T00:00:00.000Z', uptime: 100, players: ['codex'] });
  fs.writeFileSync(reused, beforeBoot);
  const rebooted = child(`
    require('node:os').uptime = () => 20;
    console.log(require(${JSON.stringify(activeModule)}).activeMatches().length);
  `);
  assert.equal(rebooted.stdout.trim(), '0', rebooted.stderr);
  assert.equal(fs.existsSync(reused), false);
  fs.writeFileSync(reused, beforeBoot);
  const originalUptime = os.uptime;
  try {
    os.uptime = () => 20;
    assert.deepEqual(activeMatches(), []);
  } finally { os.uptime = originalUptime; }
  assert.equal(fs.existsSync(reused), false);
  ok('a record from before the last boot is dropped even when its process id is live');

  // A stand-in for damaged permissions, so the check also runs on Windows and as root.
  const damaged = path.join(dir, `${process.pid}-${randomUUID()}.json`);
  fs.writeFileSync(damaged, JSON.stringify({ pid: process.pid, players: ['codex'] }));
  const { readFileSync, chmodSync } = fs;
  let denied = true;
  let repairable = true;
  try {
    fs.readFileSync = (file, ...args) => {
      if (file === damaged && denied) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return readFileSync(file, ...args);
    };
    fs.chmodSync = (file, mode) => {
      if (file === damaged && repairable) {
        assert.ok(mode & 0o400);
        denied = false;
      }
      return chmodSync(file, mode);
    };
    assert.deepEqual(activeMatches().map(record => record.players), [['codex']]);
    denied = true;
    repairable = false;
    assert.throws(() => activeMatches(), { code: 'EACCES' });
  } finally {
    Object.assign(fs, { readFileSync, chmodSync });
    fs.rmSync(damaged, { force: true });
  }
  ok('an unreadable record gets owner read permission back, and still refuses when it cannot');

  // Both children pause after publishing until the other has published too, or for two seconds.
  const race = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-active-race-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q', race]).status, 0);
    const racer = `
      const fs = require('node:fs');
      const path = require('node:path');
      const [repo, mine, theirs] = process.argv.slice(1);
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (!String(to).endsWith('.json')) return;
        fs.writeFileSync(path.join(repo, mine), '');
        const end = Date.now() + 2000;
        const sleep = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(path.join(repo, theirs)) && Date.now() < end) Atomics.wait(sleep, 0, 0, 10);
      };
      require(${JSON.stringify(activeModule)}).registerMatch(['codex'], repo);
      setTimeout(() => {}, 4000);
    `;
    const both = child(`
      const { spawn } = require('node:child_process');
      const start = names => new Promise(resolve => {
        const racer = spawn(process.execPath, ['-e', ${JSON.stringify(racer)}, ${JSON.stringify(race)}, ...names]);
        racer.on('close', resolve);
      });
      Promise.all([start(['one', 'two']), start(['two', 'one'])]).then(codes => console.log(codes.sort().join()));
    `, {}, 30_000);
    assert.equal(both.stdout.trim(), '0,1', both.stderr);
  } finally { fs.rmSync(race, { recursive: true, force: true }); }
  ok('of two code matches started together in one repo, exactly one starts');
};
