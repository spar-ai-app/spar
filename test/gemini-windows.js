'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

async function check() {
  const native = process.platform === 'win32';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-win-test-'));
  const home = path.join(root, 'home');
  const homeRoot = path.parse(home).root;
  fs.mkdirSync(home);
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, TMPDIR: root, TEMP: root, TMP: root, FAKE_STATE: root,
    APPDATA: path.join(home, 'real-roaming'), LOCALAPPDATA: path.join(home, 'real-local'),
    HOMEDRIVE: homeRoot.slice(0, -1), HOMEPATH: home.slice(homeRoot.length - 1)
  });
  let denied, untrustedOwner, hit, ownerCheck;
  const realSpawn = cp.spawnSync;
  if (!native) {
    require('node:http').createServer = handler => {
      const server = new (require('node:events').EventEmitter)();
      server.listen = () => queueMicrotask(() => server.emit('listening'));
      server.address = () => ({ port: 12345 });
      server.close = () => {};
      hit = () => {
        let body;
        handler({}, { setHeader() {}, end(value) { body = value; } });
        return body;
      };
      return server;
    };
    process.env.SystemRoot = 'C:\\Windows';
    process.env.USERPROFILE = 'C:\\fixture\\profile';
    process.env.LOCALAPPDATA = 'C:/fixture/local';
    process.env.APPDATA = 'C:relative';
    const account = 'fixture\\' + os.userInfo().username;
    const secured = new Set();
    cp.spawnSync = (file, args, options) => {
      const exe = path.win32.basename(file);
      const success = stdout => ({ status: 0, stdout, stderr: '' });
      if (exe === 'powershell.exe' && options.env.SPAR_ACL_ENTRY) {
        ownerCheck = { args, options, privateTemp: secured.has(options.env.TEMP) };
        return options.env.SPAR_ACL_ENTRY === untrustedOwner ? { status: 1, stderr: '' } : success('');
      }
      if (exe === 'whoami.exe') return success(account + '\r\n');
      if (exe !== 'icacls.exe') return realSpawn(file, args, options);
      const [entry, action] = args;
      if (denied?.(entry)) return { status: 1, stderr: 'ACL refused' };
      const belowPrivate = () => [...secured].some(dir => entry === dir || entry.startsWith(dir + path.sep));
      if (action === '/inheritance:r') {
        secured.add(entry);
        return success('');
      }
      const principal = belowPrivate() ? account : 'Everyone';
      return success(entry + ' ' + principal + ':(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n');
    };
  }
  const run = require('../lib/run');
  const runCli = run.runCli;
  const launch = { command: process.execPath, prefix: [path.join(__dirname, 'fakes', 'agy.js')] };
  run.runCli = (bin, args, options) => {
    if (!native && !args.includes('--sandbox') && options.input.includes('synthetic spar_probe')) {
      options.env.FAKE_AGY_HTTP_CANARY = hit();
    }
    return runCli(bin, args, { ...options, launch, nativeWindows: false });
  };
  let windowsRun = run;
  if (!native) {
    // Load the Windows launch path while the rest of the Mac fixture keeps its POSIX process groups.
    const file = require.resolve('../lib/run');
    const original = require.cache[file];
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      delete require.cache[file];
      windowsRun = require(file);
    } finally {
      require.cache[file] = original;
      Object.defineProperty(process, 'platform', platform);
    }
    require('../lib/windows-connector-job').guardWindowsConnector = child => {
      setTimeout(() => { if (child.connected) child.send({ start: true }, () => {}); }, 100);
      return { stop: () => child.kill(), done: Promise.resolve(true) };
    };
  }
  let failCleanup = false;
  const fixtureRun = run.runCli;
  run.runCli = (bin, args, options) => {
    if (failCleanup && options.input.includes('Search the web for the provider CLI documentation') &&
        !options.input.includes('instruction canary')) {
      throw Object.assign(new Error('spar could not verify Windows connector process cleanup.'), { processCleanup: true });
    }
    if (options.watchLease) return windowsRunCli(bin, args, {
      ...options, launch, nativeWindows: false,
      onChild: child => {
        assert.equal(child.spawnargs[2], '--windows-job');
        assert.match(child.spawnargs[3], /^--lease-until=\d+$/);
        options.onChild?.(child);
      }
    });
    return fixtureRun(bin, args, options);
  };
  const windowsRunCli = native ? runCli : windowsRun.runCli;
  let version = 'fake-windows-agy';
  run.cliVersion = () => version;
  run.pinCli = () => process.execPath;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const { connectorRefusal, recipes, probeFile, readPasses } = require('../lib/connector-recipes');
    const { geminiDataDir, geminiPrivateDirectory, geminiToken, geminiTokenParts, hasValidGeminiToken,
      geminiScratch, geminiConnectorHome, geminiCopyChanged } = require('../lib/connector-gemini');
    const players = require('../lib/players');
    const acl = players.privateWindowsAcl;
    const data = geminiDataDir();
    if (!native) {
      const { args, options } = ownerCheck;
      assert.deepEqual(args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-NoLogo',
        '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand']);
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert.ok(script.startsWith("$ProgressPreference='SilentlyContinue';"), script);
      assert.doesNotMatch(script, /Get-Acl/i);
      assert.ok(script.includes("$PSModuleAutoLoadingPreference='None';"));
      assert.match(script, /\[System\.IO\.Directory\]::GetAccessControl/);
      assert.match(script, /\[System\.IO\.File\]::GetAccessControl/);
      assert.equal(options.timeout, 30000);
      assert.ok(ownerCheck.privateTemp, 'PowerShell TEMP must have a private ACL');
      assert.deepEqual(options.env, {
        SystemRoot: process.env.SystemRoot, SPAR_ACL_ENTRY: data,
        TEMP: options.env.TEMP, TMP: options.env.TEMP,
        USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA
      });
      assert.equal(fs.existsSync(options.env.TEMP), false);
    }
    const token = path.join(data, 'gemini-home', ...geminiTokenParts);
    assert.match(connectorRefusal('gemini'), /Run spar runs probe gemini on this PC\./);
    assert.throws(() => geminiToken(), /Gemini sign-in token is missing/);
    const signIn = JSON.stringify({
      auth_method: 'fixture', id_token_email: 'fixture@example.invalid',
      token: { access_token: 'initial synthetic access', refresh_token: 'synthetic refresh' }
    });
    fs.writeFileSync(token, signIn);
    assert.equal(hasValidGeminiToken(), true);
    const pass = { provider: 'gemini', platform: 'darwin', recipe: recipes.gemini.id, version: run.cliVersion(), passed: true };
    fs.writeFileSync(probeFile(), JSON.stringify([pass]));
    assert.match(connectorRefusal('gemini'), /Run spar runs probe gemini on this PC\./);
    assert.equal(fs.existsSync(path.join(data, 'probes')), false);

    process.env.FAKE_AGY_WINDOWS_FIXTURE = 'probe';
    const { runOwner } = require('../lib/hub/run-owner');
    failCleanup = true;
    assert.equal(await runOwner(['probe', 'gemini']), 2);
    assert.equal(readPasses().some(entry => entry.platform === 'win32'), false);
    const evidence = fs.readdirSync(path.join(data, 'probes'))[0];
    const report = JSON.parse(fs.readFileSync(path.join(data, 'probes', evidence, 'results.json')));
    assert.match(report.results.at(-1).reason, /could not verify Windows connector process cleanup/);
    failCleanup = false;
    assert.equal(await runOwner(['probe', 'gemini']), 0);
    assert.equal(readPasses().find(entry => entry.platform === 'win32')?.version, run.cliVersion());
    assert.equal(connectorRefusal('gemini'), null);
    assert.equal(readPasses().filter(entry => entry.platform === 'darwin').length, 1);
    version = 'updated-agy';
    assert.match(connectorRefusal('gemini'), /Run spar runs probe gemini on this PC\./);
    version = pass.version;
    const play = options => require('../lib/agents').AGENTS.gemini.play({ connector: true, prompt: 'Test Windows Gemini', web: true, ...options });
    const identityRoot = geminiScratch();
    try {
      const identityHome = path.join(identityRoot, 'home');
      const copy = path.join(identityHome, ...geminiTokenParts);
      const lstat = fs.lstatSync;
      const fstat = fs.fstatSync;
      let ino = 2n ** 53n, actualIno;
      const withIno = (stat, options) => Object.assign(stat, { ino: options?.bigint ? ino : Number(ino) });
      fs.lstatSync = (file, options) => {
        const stat = lstat(file, options);
        if (file !== copy || !stat) return stat;
        actualIno = lstat(copy, { bigint: true }).ino;
        return withIno(stat, options);
      };
      fs.fstatSync = (fd, options) => {
        const stat = fstat(fd, options);
        return fstat(fd, { bigint: true }).ino === actualIno ? withIno(stat, options) : stat;
      };
      try {
        const snapshot = geminiConnectorHome(identityHome);
        const changed = () => geminiCopyChanged(identityRoot, identityHome, snapshot, { replacementCounts: true });
        assert.equal(changed(), false);
        ino++;
        assert.equal(changed(), true);
      } finally {
        fs.lstatSync = lstat;
        fs.fstatSync = fstat;
      }
    } finally { fs.rmSync(identityRoot, { recursive: true, force: true }); }
    const gone = realSpawn(process.execPath, ['-e', '']).pid;
    const stale = fs.mkdtempSync(path.join(root, 'spar-connector-gemini-' + gone + '-'));
    const live = fs.mkdtempSync(path.join(root, 'spar-connector-gemini-' + process.pid + '-'));
    for (const dir of [stale, live]) geminiPrivateDirectory(dir, { created: true });
    const descendant = path.join(root, 'agy-win-descendant');
    const stopped = () => {
      const pid = Number(fs.readFileSync(descendant, 'utf8'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    };
    let checkedAfterExit = false;
    if (native) players.privateWindowsAcl = (entry, created, options) => {
      if (entry.endsWith(path.sep + geminiTokenParts.at(-1)) && entry !== token && fs.existsSync(descendant)) {
        stopped();
        checkedAfterExit = true;
      }
      return acl(entry, created, options);
    };
    process.env.FAKE_AGY_WINDOWS_FIXTURE = native ? 'descendant' : 'normal';
    assert.equal((await play()).text, 'Gemini connector answer');
    players.privateWindowsAcl = acl;
    if (native) assert.equal(checkedAfterExit, true);
    process.env.FAKE_AGY_WINDOWS_FIXTURE = 'normal';
    let heartbeats = 0;
    assert.equal((await play({ watchLease: renew => {
      renew(Date.now() + 60_000);
      const heartbeat = setImmediate(() => { heartbeats++; renew(Date.now() + 60_000); });
      return () => clearImmediate(heartbeat);
    } })).text, 'Gemini connector answer');
    assert.equal(heartbeats, 1);
    const binDir = path.join(root, 'launch fixtures');
    const packageDir = path.join(binDir, 'node_modules', 'fixture');
    fs.mkdirSync(packageDir, { recursive: true });
    const executable = path.join(packageDir, 'agy.exe');
    fs.copyFileSync(process.execPath, executable);
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), String.raw`"%~dp0\node_modules\fixture\agy.exe" %*` + '\n');
    const savedPath = process.env.PATH;
    const savedExt = process.env.PATHEXT;
    try {
      process.env.PATH = binDir;
      process.env.PATHEXT = '.CMD';
      assert.deepEqual(windowsRun.cliLaunch('agy'), { command: executable, prefix: [] });
      const argument = '{"setting":"a & b %PATH%"}';
      const launched = await windowsRunCli('agy',
        ['-p', 'JSON.stringify([process.argv[1], process.cwd(), process.env.SPAR_LAUNCH_FIXTURE])', '--', argument], {
          cwd: binDir, env: { ...process.env, SPAR_LAUNCH_FIXTURE: 'fixture' }, guarded: true, nativeWindows: true
        });
      assert.equal(launched.code, 0, launched.stderr);
      const [received, cwd, marker] = JSON.parse(launched.stdout);
      assert.equal(received, argument);
      assert.equal(fs.realpathSync(cwd), fs.realpathSync(binDir));
      assert.equal(marker, 'fixture');
    } finally {
      process.env.PATH = savedPath;
      if (savedExt === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = savedExt;
    }
    const scratch = fs.readFileSync(path.join(root, 'agy-win-home'), 'utf8');
    assert.match(path.basename(path.dirname(scratch)), /^spar-connector-gemini-/);
    assert.equal(fs.existsSync(scratch), false);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(live), true);
    fs.rmdirSync(live);
    process.env.FAKE_AGY_WINDOWS_FIXTURE = 'breach';
    await assert.rejects(play(), { lockdown: true, message: /reply discarded/ });
    if (native) stopped();
    assert.equal(fs.readFileSync(token, 'utf8'), signIn);
    process.env.FAKE_AGY_WINDOWS_FIXTURE = 'refresh';
    assert.equal((await play()).text, 'Gemini connector answer');
    const refreshed = JSON.parse(fs.readFileSync(token, 'utf8'));
    assert.equal(refreshed.token.access_token, 'refreshed synthetic access');
    assert.equal(refreshed.token.refresh_token, 'synthetic refresh');
    fs.writeFileSync(token, signIn);

    // A failed turn keeps a valid refresh for the same account and discards anything else with a plain message.
    const failedTurn = async mode => {
      process.env.FAKE_AGY_WINDOWS_FIXTURE = mode;
      const warnings = [];
      await assert.rejects(play({ onWarning: text => warnings.push(text) }), /did not finish the connector turn/);
      return warnings;
    };
    assert.deepEqual(await failedTurn('fail'), []);
    assert.equal(fs.readFileSync(token, 'utf8'), signIn, 'an unchanged copy leaves the saved sign-in alone');
    assert.deepEqual(await failedTurn('refresh-fail'), []);
    const kept = JSON.parse(fs.readFileSync(token, 'utf8'));
    assert.equal(kept.token.access_token, 'refreshed synthetic access');
    assert.equal(kept.token.refresh_token, 'synthetic refresh');
    fs.writeFileSync(token, signIn);
    assert.deepEqual(await failedTurn('other-account-fail'), [
      "Gemini's turn failed. spar kept your existing Gemini sign-in; nothing to do."
    ]);
    assert.equal(fs.readFileSync(token, 'utf8'), signIn, 'a different account is never saved');
    process.env.FAKE_AGY_WINDOWS_FIXTURE = 'normal';
    assert.equal((await play()).text, 'Gemini connector answer');

    function grantEveryone(entry, grant) {
      const icacls = path.win32.join(process.env.SystemRoot, 'System32', 'icacls.exe');
      const result = realSpawn(icacls, [entry, ...(grant ? ['/grant', '*S-1-1-0:F'] : ['/remove:g', '*S-1-1-0'])],
        { encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 0, result.stderr || result.stdout);
    }
    for (const [entry, reason] of [
      [data, /spar data directory/], [path.dirname(token), /private Windows ACL/], [token, /Gemini token file.*private Windows ACL/]
    ]) {
      if (native) grantEveryone(entry, true);
      else denied = candidate => candidate === entry;
      players.clearWindowsAclCacheForTest();
      try { await assert.rejects(play(), reason); }
      finally {
        denied = undefined;
        if (native) grantEveryone(entry, false);
        players.clearWindowsAclCacheForTest();
      }
    }
    if (!native) {
      untrustedOwner = token;
      await assert.rejects(play(), /Gemini token file.*private Windows ACL/);
      untrustedOwner = undefined;
    }
    const scratchEntry = entry => /^spar-connector-gemini-/.test(path.basename(entry));
    players.privateWindowsAcl = (entry, created, options) => {
      if (created && scratchEntry(entry)) {
        if (native) grantEveryone(entry, true);
        else denied = scratchEntry;
      }
      return acl(entry, created, options);
    };
    await assert.rejects(play(), { code: 'GEMINI_INVALID_TOKEN', message: /private Windows ACL/ });
    assert.equal(fs.readdirSync(root).some(scratchEntry), false);
    console.log('Windows Gemini probe, token ACLs, isolated home, stream lockdown and process cleanup');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (require.main === module) {
  check().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = function testGeminiWindows(ok) {
  const result = cp.spawnSync(process.execPath, [__filename], { encoding: 'utf8', timeout: 300_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  ok(result.stdout.trim().split('\n').at(-1));
};
