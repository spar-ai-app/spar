'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
// The authoring sandbox can deny ps. Supply the current PID's start time in that case
// so the fixture still tests the live PID with a different start time.
if (!process.argv[2] && spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart=']).error?.code === 'EPERM') {
  require('node:child_process').spawnSync = (command, args, options) => {
    if (command === '/bin/ps' && args[1] === String(process.pid)) return { status: 0, stdout: 'fixture process start' };
    return spawnSync(command, args, options);
  };
}
const agents = process.argv[2] === 'turn' ? null : require('../lib/agents');
const { redirectAgentapi, restoreRedirect } = agents ? require('./fakes/agentapi-redirect') : {};

async function turn() {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const run = require('../lib/run');
  run.pinCli('agy');
  run.pinnedScript = () => false;   // the fake agy is a script
  run.runCli = (bin, args, options) => new Promise((resolve, reject) => {
    const privateLauncher = path.join(options.env.HOME, '.gemini', 'antigravity-cli', 'bin', 'agentapi');
    const staged = path.join(path.dirname(privateLauncher), '.agentapi.0123456789abcdef.tmp');
    fs.writeFileSync(staged, 'private turn launcher');
    fs.renameSync(staged, privateLauncher);
    fs.writeFileSync(path.join(process.env.FIXTURE_STATE, 'turn-scratch'), options.env.TMPDIR);
    // Exercise the real turn lifecycle with fake agy, without depending on nested sandbox-exec.
    const child = spawn(process.execPath, [path.join(__dirname, 'fakes', 'agy.js'), ...args], {
      env: { ...options.env, FAKE_STATE: process.env.FIXTURE_STATE, FAKE_HANG: 'agy' },
      stdio: ['pipe', 'ignore', 'inherit'],
    });
    process.on('exit', () => child.kill('SIGKILL'));
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout: '', stderr: '' }));
    child.stdin.end(options.input);
  });
  await require('../lib/agents').runGeminiCodeTurn({ root: path.join(process.env.FIXTURE_STATE, 'repo'), prompt: 'fixture' });
}

async function checkSharedLocks(home, launcher, agy, bin, env, busy) {
  const state = path.dirname(path.dirname(launcher));
  const exclusive = path.join(state, 'agy-launcher.lock');
  const shared = pid => path.join(state, 'agy-launcher.shared-' + pid);
  const children = [];
  try {
    for (let i = 0; i < 2; i++) {
      const child = spawn(process.execPath, [__filename, 'shared'], {
        env, stdio: ['pipe', 'pipe', 'inherit'],
      });
      const done = once(child, 'exit');
      children.push({ child, done });
      const ready = await Promise.race([once(child.stdout, 'data').then(([data]) => String(data)), done]);
      assert.equal(ready, 'ready\n', 'both child processes acquire shared');
    }
    for (const { child } of children) assert.ok(fs.existsSync(shared(child.pid)));
    const start = Date.now();
    assert.throws(() => agents.beginAgentapiGuard(home, agy), busy);
    assert.ok(Date.now() - start >= 900, 'guard waits for shared holders');
    assert.equal(fs.existsSync(exclusive), false);
  } finally {
    for (const { child } of children) child.stdin.end();
    for (const { done } of children) await done;
  }
  for (const { child } of children) assert.equal(fs.existsSync(shared(child.pid)), false, 'exit removes shared file');

  const dead = children[0].child.pid;
  for (const pid of [dead, process.pid]) {
    fs.writeFileSync(exclusive, JSON.stringify({ pid, start: 'old start time' }));
    fs.writeFileSync(shared(pid), JSON.stringify({ pid, start: 'old start time' }));
    agents.lockAgy(home, true)();
    assert.equal(fs.existsSync(exclusive), false);
    agents.beginAgentapiGuard(home, agy)();
    assert.equal(fs.existsSync(shared(pid)), false);
  }

  fs.writeFileSync(launcher, agents.agentapiText(agy));
  const restore = agents.beginAgentapiGuard(home, agy);
  try {
    const startup = spawnSync(process.execPath, [bin, '--no-history', '--version'], { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(startup.status, 0, startup.stderr);
    assert.equal(startup.stderr, '');
    assert.ok(fs.lstatSync(launcher).isFile());
  } finally { restore(); }
  assert.equal(fs.existsSync(path.join(home, '.spar')), false);
}

const scratchChecks = {
  'repo-overlap'(fixture, home) {
    const repo = path.join(fixture, 'repo');
    const alias = path.join(fixture, 'repo-link');
    const aliases = path.join(fixture, 'aliases');
    fs.mkdirSync(path.join(repo, 'nested'), { recursive: true });
    fs.mkdirSync(aliases);
    fs.symlinkSync(repo, alias, 'dir');
    fs.symlinkSync(path.join(repo, 'nested'), path.join(aliases, 'nested-link'), 'dir');
    const mkdtemp = fs.mkdtempSync;
    fs.mkdtempSync = prefix => mkdtemp(path.basename(prefix) === 'gemini-turn-' ? path.join(repo, 'gemini-turn-') : prefix);
    try {
      for (const root of [repo, alias, path.join(aliases, 'nested-link') + '/..']) {
        assert.throws(() => {
          agents.prepareGeminiCodeTurn({ root, home }).cleanup();
        }, /scratch folder .* inside the repository/);
        assert.deepEqual(fs.readdirSync(repo), ['nested']);
      }
    } finally { fs.mkdtempSync = mkdtemp; }
  },
  'scratch-cleanup'(fixture, home) {
    const mkdtemp = fs.mkdtempSync;
    const writeFile = fs.writeFileSync;
    const failure = new Error('fixture owner write failed');
    let scratch;
    fs.mkdtempSync = prefix => {
      const dir = mkdtemp(prefix);
      if (path.basename(prefix) === 'gemini-turn-') scratch = dir;
      return dir;
    };
    fs.writeFileSync = (file, ...args) => {
      if (scratch && file === path.join(scratch, 'owner')) throw failure;
      return writeFile(file, ...args);
    };
    try {
      assert.throws(() => agents.prepareGeminiCodeTurn({ root: fixture + '-repo', home }), error => error === failure);
      assert.ok(scratch);
      assert.equal(fs.existsSync(scratch), false);
    } finally {
      fs.mkdtempSync = mkdtemp;
      fs.writeFileSync = writeFile;
      if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
  },
  'private-home-locks'(fixture, home) {
    const state = path.join(home, agents.GEMINI_STATE_DIR);
    const locks = ['agy-launcher.lock', 'agy-launcher.shared-123'];
    for (const name of [...locks, 'cli.log']) fs.writeFileSync(path.join(state, name), '');
    const turn = agents.prepareGeminiCodeTurn({ root: fixture + '-repo', home });
    try {
      const privateState = path.join(turn.env.HOME, agents.GEMINI_STATE_DIR);
      assert.deepEqual(fs.readdirSync(privateState).sort(), ['bin', 'cli.log']);
    } finally { turn.cleanup(); }
  },
  'sweep-owners'(fixture, home) {
    if (process.platform === 'win32') return;
    const tmp = fs.mkdtempSync(path.join(fixture, 'tmp-'));
    const realHome = fs.realpathSync(home);
    const makeTurn = name => {
      const dir = path.join(tmp, 'spar-' + name, 'gemini-turn-test');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'owner'), realHome);
      return dir;
    };
    const valid = makeTurn('valid');
    const linked = makeTurn('linked-owner');
    const owner = path.join(linked, 'owner');
    const target = path.join(tmp, 'owner-target');
    fs.renameSync(owner, target);
    fs.symlinkSync(target, owner);
    const large = makeTurn('large');
    fs.writeFileSync(path.join(large, 'owner'), 'x'.repeat(4097));
    const folderOwner = makeTurn('folder-owner');
    fs.unlinkSync(path.join(folderOwner, 'owner'));
    fs.mkdirSync(path.join(folderOwner, 'owner'));
    const parentLink = path.join(tmp, 'spar-parent-link');
    const outside = path.join(fixture, 'outside');
    const outsideTurn = path.join(outside, 'gemini-turn-test');
    fs.mkdirSync(outsideTurn, { recursive: true });
    fs.writeFileSync(path.join(outsideTurn, 'owner'), realHome);
    fs.symlinkSync(outside, parentLink, 'dir');
    const foreign = typeof process.getuid === 'function' ? [
      path.dirname(makeTurn('foreign-parent')), makeTurn('foreign-turn'),
      path.join(makeTurn('foreign-owner'), 'owner'),
    ] : [];
    const lstat = fs.lstatSync;
    const readFile = fs.readFileSync;
    const reads = [];
    fs.lstatSync = (file, ...args) => {
      const stat = lstat(file, ...args);
      if (foreign.includes(file)) stat.uid = process.getuid() + 1;
      return stat;
    };
    fs.readFileSync = (file, ...args) => {
      if (path.basename(file) === 'owner') reads.push(file);
      return readFile(file, ...args);
    };
    try {
      assert.equal(agents.sweepGeminiTurns(home, tmp), 1);
      assert.deepEqual(reads, [path.join(valid, 'owner')]);
      assert.equal(fs.existsSync(valid), false);
      for (const entry of [linked, large, folderOwner, outsideTurn, ...foreign]) assert.ok(fs.existsSync(entry), entry);
    } finally {
      fs.lstatSync = lstat;
      fs.readFileSync = readFile;
    }
  },
};

async function exercise() {
  const fixture = fs.mkdtempSync(path.join(__dirname, '.launcher-fixture-'));
  const home = path.join(fixture, 'home');
  const launcher = path.join(home, agents.GEMINI_AGENTAPI);
  const fakeBin = path.join(__dirname, 'fakes', 'bin');
  const agy = path.join(fakeBin, 'agy');
  const bin = path.resolve(__dirname, '../bin/spar.js');
  const env = { ...process.env, HOME: home, FAKE_STATE: fixture, PATH: fakeBin + path.delimiter + process.env.PATH, FIXTURE_STATE: fixture };
  const busy = /Another spar command is using agy/;
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  try {
    const selected = scratchChecks[process.argv[2]];
    if (selected) return selected(fixture, home);
    for (const check of Object.values(scratchChecks)) {
      const checkFixture = fs.mkdtempSync(path.join(fixture, 'check-'));
      const checkHome = path.join(checkFixture, 'home');
      fs.mkdirSync(path.join(checkHome, agents.GEMINI_STATE_DIR), { recursive: true });
      check(checkFixture, checkHome);
    }
    const scratch = path.join(fixture, 'scratch');
    fs.mkdirSync(scratch);
    fs.mkdirSync(path.join(fixture, 'repo'));
    const unreadable = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const lstat = fs.lstatSync;
      fs.lstatSync = (file, ...args) => {
        if (file === process.env.FIXTURE_LAUNCHER) throw Object.assign(new Error('fixture access denied'), { code: 'EACCES' });
        return lstat(file, ...args);
      };
      process.argv = [process.execPath, ${JSON.stringify(bin)}, '--version'];
      require(process.argv[1]);
    `], { env: { ...env, FIXTURE_LAUNCHER: launcher }, encoding: 'utf8', timeout: 5000 });
    assert.equal(unreadable.status, 0, unreadable.stderr);
    assert.match(unreadable.stderr, /could not check agy's launcher: fixture access denied/);

    const turn = agents.prepareGeminiCodeTurn({ root: path.join(fixture, 'repo'), home });
    try {
      assert.match(path.basename(turn.scratch), /^gemini-turn-[a-zA-Z0-9]{6}$/);
      assert.equal(turn.tmpdir, path.join(turn.scratch, 'tmp'));
      assert.equal(turn.env.HOME, path.join(turn.scratch, 'home'));
    } finally { turn.cleanup(); }

    await checkSharedLocks(home, launcher, agy, bin, env, busy);
    fs.unlinkSync(launcher);
    const redirected = redirectAgentapi(agents.snapshotAgentapi(home, agy), scratch);
    const restore = () => restoreRedirect(redirected, agy);
    try {
      const target = fs.readlinkSync(launcher);
      assert.equal(spawnSync('mkfifo', [target]).status, 0);
      const open = fs.openSync;
      fs.openSync = (file, ...args) => {
        assert.notEqual(file, target, 'restore must not open a FIFO');
        return open(file, ...args);
      };
      try { restore(); } finally { fs.openSync = open; }
      assert.equal(fs.lstatSync(launcher, { throwIfNoEntry: false }), undefined);
    } finally { restore(); }

    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', null], ['SIGKILL', null]]) {
      fs.writeFileSync(launcher, agents.agentapiText(agy));
      const marker = path.join(fixture, 'agent.pid');
      fs.rmSync(marker, { force: true });
      const child = spawn(process.execPath, [__filename, 'turn'], { env, stdio: 'inherit' });
      const done = once(child, 'exit');
      try {
        for (let tries = 0; !fs.existsSync(marker) && tries < 200 && child.exitCode === null; tries++) await delay(20);
        assert.ok(fs.existsSync(marker), 'fake agy started');
        const activeLauncher = fs.lstatSync(launcher);
        assert.ok(activeLauncher.isFile());
        assert.equal(fs.readFileSync(launcher, 'utf8'), agents.agentapiText(agy));
        assert.throws(() => agents.ensureAgentapi({ home, agy }), busy);
        assert.throws(() => agents.beginAgentapiGuard(home, agy), busy);
        const usage = spawnSync(process.execPath, ['-e', `
          Object.defineProperty(process, 'platform', { value: 'darwin' });
          require('./lib/run').runCli('agy', ['usage']).then(
            () => { process.exitCode = 2; }, error => { if (!error.agyBusy) throw error; });
        `], { cwd: path.dirname(path.dirname(bin)), env, encoding: 'utf8', timeout: 5000 });
        assert.equal(usage.status, 0, usage.stderr);
        assert.match(usage.stderr, busy);
        assert.equal(fs.lstatSync(launcher).ino, activeLauncher.ino, 'another spar command leaves the launcher alone');
        child.kill(signal);
        assert.deepEqual(await done, [code, code === null ? signal : null]);
        if (signal === 'SIGKILL') {
          assert.equal(fs.lstatSync(launcher).ino, activeLauncher.ino);
          assert.equal(fs.readFileSync(launcher, 'utf8'), agents.agentapiText(agy));
          // Startup still repairs a foreign launcher left by an older version or another process.
          fs.writeFileSync(launcher, agents.agentapiText(path.join(fixture, 'foreign-agy')));
          const killedTurn = path.dirname(fs.readFileSync(path.join(fixture, 'turn-scratch'), 'utf8'));
          assert.ok(fs.existsSync(path.join(killedTurn, 'owner')), 'a killed turn leaves its scratch folder');
          const help = spawnSync(process.execPath, [bin, '--version'], { env, encoding: 'utf8', timeout: 5000 });
          assert.equal(help.status, 0, help.stderr);
          assert.match(help.stderr, /Repaired agy's launcher/);
          assert.ok(!fs.existsSync(killedTurn), 'startup sweeps the stale turn folder');
          const again = spawnSync(process.execPath, [bin, '--version'], { env, encoding: 'utf8', timeout: 5000 });
          assert.equal(again.status, 0, again.stderr);
          assert.equal(again.stderr, '');
        }
        assert.ok(fs.lstatSync(launcher).isFile());
        assert.equal(fs.readFileSync(launcher, 'utf8'), agents.agentapiText(agy));
      } finally {
        child.kill('SIGKILL');
        if (fs.existsSync(marker)) {
          try { process.kill(Number(fs.readFileSync(marker, 'utf8')), 'SIGKILL'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        await done;
        const turnScratch = path.join(fixture, 'turn-scratch');
        if (fs.existsSync(turnScratch)) {
          const tmp = fs.readFileSync(turnScratch, 'utf8');
          if (signal !== 'SIGKILL') assert.ok(!fs.existsSync(tmp), 'handled signal removes the private home');
          fs.rmSync(path.dirname(path.dirname(tmp)), { recursive: true, force: true });
          fs.unlinkSync(turnScratch);
        }
      }
    }

    // Startup with no agy on PATH leaves a regular launcher alone and stays quiet.
    const noAgy = spawnSync(process.execPath, [bin, '--version'], { env: { ...env, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 5000 });
    assert.equal(noAgy.status, 0, noAgy.stderr);
    assert.equal(noAgy.stderr, '');
    assert.equal(fs.readFileSync(launcher, 'utf8'), agents.agentapiText(agy));

    const existingRedirect = redirectAgentapi(agents.snapshotAgentapi(home, agy), scratch);
    const existingTarget = existingRedirect.target;
    const lstat = fs.lstatSync;
    fs.lstatSync = (file, ...args) => {
      assert.notEqual(file, existingTarget, 'restore never checks the target of a symlinked launcher');
      return lstat(file, ...args);
    };
    try { agents.restoreAgentapi(existingRedirect, agy); } finally { fs.lstatSync = lstat; }
    assert.equal(fs.readFileSync(launcher, 'utf8'), agents.agentapiText(agy));

    const restoreReplaced = agents.beginAgentapiGuard(home, agy);
    const replacement = path.join(path.dirname(launcher), 'fixture-launcher');
    fs.writeFileSync(replacement, 'foreign launcher');
    fs.renameSync(replacement, launcher);
    restoreReplaced();
    assert.equal(fs.readFileSync(launcher, 'utf8'), agents.agentapiText(agy));

    fs.unlinkSync(launcher);
    fs.mkdirSync(launcher);
    const saved = path.join(launcher, 'keep.txt');
    fs.writeFileSync(saved, 'keep me');
    const move = error => error.message.includes(launcher) && /Move the folder/.test(error.message);
    assert.throws(() => agents.ensureAgentapi({ home, agy }), move);
    for (const had of [false, true]) {
      assert.throws(() => agents.restoreAgentapi({ file: launcher, had }, agy), move);
    }
    const startup = spawnSync(process.execPath, [bin, '--version'], { env, encoding: 'utf8', timeout: 5000 });
    const doctor = spawnSync(process.execPath, [bin, 'doctor'], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(startup.status, 0, startup.stderr);
    for (const output of [startup.stderr, doctor.stdout + doctor.stderr]) {
      assert.ok(output.includes(launcher) && /Move the folder/.test(output), output);
    }
    if (process.platform === 'darwin') assert.match(doctor.stderr, /Gemini: .*Move the folder/);
    assert.equal(fs.readFileSync(saved, 'utf8'), 'keep me');
    fs.unlinkSync(saved);
    fs.rmdirSync(launcher);

    const unusualAgy = path.join(fixture, "fake agy $HOME `literal` 'quote'");
    fs.writeFileSync(unusualAgy, '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n', { mode: 0o755 });
    const legacy = agyPath => '#!/bin/sh\nexec "' + agyPath + '" agentapi "$@"\n';
    fs.writeFileSync(launcher, legacy(agy));
    assert.deepEqual(agents.inspectAgentapi(launcher, agy), { ok: true });
    for (const special of ['$', '`', '\\', '"', '!']) {
      const unsafe = path.join(fixture, 'agy' + special);
      fs.writeFileSync(launcher, legacy(unsafe));
      assert.ok(agents.inspectAgentapi(launcher, unsafe).why, special);
    }
    fs.writeFileSync(launcher, legacy(unusualAgy));
    assert.ok(agents.ensureAgentapi({ home, agy: unusualAgy }));
    assert.deepEqual(agents.inspectAgentapi(launcher, unusualAgy), { ok: true });
    const args = ['two words', '', '$literal', "a'b"];
    const launched = spawnSync(launcher, args, { encoding: 'utf8' });
    assert.equal(launched.status, 0, launched.stderr);
    assert.equal(launched.stdout, [unusualAgy, 'agentapi', ...args].join('\n') + '\n');

    const release = agents.lockAgy(home, true);
    try { assert.throws(() => agents.beginAgentapiGuard(home, agy), busy); }
    finally { release(); }
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

if (require.main === module && process.argv[2] === 'shared') {
  agents.lockAgy(os.homedir(), true);
  process.stdin.resume();
  process.stdout.write('ready\n');
} else if (require.main === module) {
  (process.argv[2] === 'turn' ? turn() : exercise()).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
