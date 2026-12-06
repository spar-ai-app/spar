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

async function turn() {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const run = require('../lib/run');
  run.pinCli('agy');
  run.runCli = (bin, args, options) => new Promise((resolve, reject) => {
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

async function checkSharedLocks(home, launcher, agy, scratch, bin, env, busy) {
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
    assert.throws(() => agents.beginAgentapiRedirect(home, agy, scratch), busy);
    assert.ok(Date.now() - start >= 900, 'redirect waits for shared holders');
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
    agents.beginAgentapiRedirect(home, agy, scratch)();
    assert.equal(fs.existsSync(shared(pid)), false);
  }

  fs.writeFileSync(launcher, agents.agentapiText(agy));
  const restore = agents.beginAgentapiRedirect(home, agy, scratch);
  try {
    const startup = spawnSync(process.execPath, [bin, '--no-history', '--version'], { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(startup.status, 0, startup.stderr);
    assert.equal(startup.stderr, '');
    assert.ok(fs.lstatSync(launcher).isSymbolicLink());
  } finally { restore(); }
  assert.equal(fs.existsSync(path.join(home, '.spar')), false);
}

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
    try { assert.match(path.basename(turn.tmpdir), /^gemini-turn-[a-zA-Z0-9]{6}$/); }
    finally { turn.cleanup(); }

    await checkSharedLocks(home, launcher, agy, scratch, bin, env, busy);
    fs.unlinkSync(launcher);
    const restore = agents.beginAgentapiRedirect(home, agy, scratch);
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

    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGKILL', null]]) {
      fs.writeFileSync(launcher, agents.agentapiText(agy));
      const marker = path.join(fixture, 'agent.pid');
      fs.rmSync(marker, { force: true });
      const child = spawn(process.execPath, [__filename, 'turn'], { env, stdio: 'inherit' });
      const done = once(child, 'exit');
      try {
        for (let tries = 0; !fs.existsSync(marker) && tries < 200 && child.exitCode === null; tries++) await delay(20);
        assert.ok(fs.existsSync(marker), 'fake agy started');
        assert.ok(fs.lstatSync(launcher).isSymbolicLink());
        assert.throws(() => agents.ensureAgentapi({ home, agy }), busy);
        assert.throws(() => agents.beginAgentapiRedirect(home, agy, scratch), busy);
        const usage = spawnSync(process.execPath, ['-e', `
          Object.defineProperty(process, 'platform', { value: 'darwin' });
          require('./lib/run').runCli('agy', ['usage']).then(
            () => { process.exitCode = 2; }, error => { if (!error.agyBusy) throw error; });
        `], { cwd: path.dirname(path.dirname(bin)), env, encoding: 'utf8', timeout: 5000 });
        assert.equal(usage.status, 0, usage.stderr);
        assert.match(usage.stderr, busy);
        assert.ok(fs.lstatSync(launcher).isSymbolicLink(), 'another spar command leaves a live redirect alone');
        child.kill(signal);
        assert.deepEqual(await done, [code, code === null ? signal : null]);
        if (signal === 'SIGKILL') {
          assert.ok(fs.lstatSync(launcher).isSymbolicLink());
          const help = spawnSync(process.execPath, [bin, '--version'], { env, encoding: 'utf8', timeout: 5000 });
          assert.equal(help.status, 0, help.stderr);
          assert.match(help.stderr, /Repaired agy's launcher/);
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
      }
    }

    // Startup with no agy on PATH leaves a regular launcher alone and stays quiet.
    const noAgy = spawnSync(process.execPath, [bin, '--version'], { env: { ...env, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 5000 });
    assert.equal(noAgy.status, 0, noAgy.stderr);
    assert.equal(noAgy.stderr, '');
    assert.equal(fs.readFileSync(launcher, 'utf8'), agents.agentapiText(agy));

    const restoreExisting = agents.beginAgentapiRedirect(home, agy, scratch);
    const existingTarget = fs.readlinkSync(launcher);
    const lstat = fs.lstatSync;
    fs.lstatSync = (file, ...args) => {
      assert.notEqual(file, existingTarget, 'restore skips checking the target when the launcher existed');
      return lstat(file, ...args);
    };
    try { restoreExisting(); } finally { fs.lstatSync = lstat; }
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
    try { assert.throws(() => agents.beginAgentapiRedirect(home, agy, scratch), busy); }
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
