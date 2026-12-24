'use strict';

const assert = require('node:assert/strict');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');

// Mac fixture for the Windows connector guard: build once, load per turn, ACL checks and ready timeout.
module.exports = async function testWindowsConnectorJob(ok) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-win-job-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, SystemRoot: 'C:\\Windows' });
  const players = require('../lib/players');
  const job = require('../lib/windows-connector-job');
  const acl = players.privateWindowsAcl;
  const spawn = cp.spawn;
  const readyLimit = job.limits.ready;
  const checks = [];
  const spawns = [];
  let refuse, guardReady = true, buildStatus = 0, stopStatus = 0, says = 'ended\r\n';
  const shutdownLimit = job.limits.shutdown;
  players.privateWindowsAcl = (entry, created, options) => {
    checks.push({ entry, created, options });
    if (refuse?.(entry)) throw new Error('ACL refused');
  };
  cp.spawn = (command, args, options) => {
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    const proc = new EventEmitter();
    let closed = false;
    const close = code => { if (!closed) { closed = true; proc.emit('close', code); } };
    proc.killed = false;
    proc.kill = () => { proc.killed = true; setImmediate(() => close(null)); return true; };
    spawns.push({ command, args, options, script, proc });
    if (script.includes('Add-Type')) {
      if (buildStatus === 0) fs.writeFileSync(/-OutputAssembly '([^']+)'/.exec(script)[1], 'fixture assembly');
      if (buildStatus !== null) setImmediate(() => close(buildStatus));
      return proc;
    }
    proc.stdout = new PassThrough();
    proc.stdin = new Writable({ write(chunk, encoding, callback) { callback(); } });
    proc.stdin.on('finish', () => {
      if (stopStatus === 'hang') return;
      if (says) proc.stdout.write(says);
      setImmediate(() => close(stopStatus));
    });
    proc.die = close;
    if (guardReady) setImmediate(() => proc.stdout.write('ready\r\n'));
    return proc;
  };
  const fakeChild = () => Object.assign(new EventEmitter(), {
    pid: 4242, connected: true, exitCode: null, signalCode: null, sent: [], kills: 0,
    send(message, callback) { this.sent.push(message); callback?.(); },
    kill() { this.kills++; this.exitCode = 1; }
  });
  const waitFor = async condition => {
    for (let i = 0; i < 2000 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 1));
    assert.ok(condition(), 'fixture condition was not reached');
  };
  const cleanTurn = async () => {
    const child = fakeChild();
    const guard = job.guardWindowsConnector(child, path.join(home, 'agy-work'), 1, 2);
    await waitFor(() => child.sent.length > 0);
    assert.deepEqual(child.sent, [{ start: true }]);
    child.exitCode = 0;
    child.emit('exit', 0);
    assert.equal(await guard.done, true);
    assert.equal(child.kills, 0);
  };
  const refusedTurn = async () => {
    const child = fakeChild();
    const guard = job.guardWindowsConnector(child, path.join(home, 'agy-work'), 1, 2);
    assert.equal(await guard.done, false);
    assert.equal(child.kills, 1);
    assert.deepEqual(child.sent, []);
  };
  try {
    const dir = path.join(home, '.spar', 'windows-job');
    await cleanTurn();
    const [build, first] = spawns;
    assert.equal(spawns.length, 2);
    for (const { command } of spawns) assert.equal(command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.match(build.script, /Add-Type -OutputType Library -OutputAssembly '[^']+' -TypeDefinition @'\n/);
    const output = /-OutputAssembly '([^']+)'/.exec(build.script)[1];
    assert.equal(path.dirname(output), dir);
    const source = build.script.slice(build.script.indexOf("@'\n") + 3, build.script.lastIndexOf("\n'@"));
    assert.match(source, /^using System;[\s\S]*public static class SparConnectorJob[\s\S]*\}$/);
    assert.match(source, /if \(millisecond < started - 2000 \|\| millisecond > finished \+ 2000\) \{\s*throw new InvalidOperationException\(\s*String\.Format\("Process creation time outside spawn window \(ms\): created=\{0\}, started=\{1\}, finished=\{2\}",\s*millisecond, started, finished\)\);/);
    const dll = path.join(dir, 'spar-connector-job-' + crypto.createHash('sha256').update(source).digest('hex').slice(0, 16) + '.dll');
    assert.equal(fs.readFileSync(dll, 'utf8'), 'fixture assembly');
    assert.equal(fs.existsSync(output), false);
    assert.ok(first.script.startsWith("$PSModuleAutoLoadingPreference='None'; $ProgressPreference='SilentlyContinue';"), first.script);
    assert.ok(first.script.includes("[System.Reflection.Assembly]::LoadFile('" + dll + "')"), first.script);
    assert.match(first.script, /\[SparConnectorJob\]::Run\(4242, 1, 2\)/);
    assert.doesNotMatch(first.script, /Add-Type|Import-Module|-TypeDefinition/);
    const cache = path.join(dir, 'cache');
    const temp = path.join(dir, 'temp');
    const root = path.parse(cache).root;
    assert.deepEqual(first.options.env, {
      SystemRoot: 'C:\\Windows', TEMP: temp, TMP: temp, LOCALAPPDATA: cache, APPDATA: cache, USERPROFILE: cache,
      HOMEDRIVE: root.replace(/[\\/]$/, ''), HOMEPATH: cache.slice(root.length - 1)
    });
    assert.deepEqual(build.options.env, first.options.env);
    assert.equal(first.options.cwd, path.join(home, 'agy-work'));
    assert.deepEqual(checks.find(check => check.entry === dir), { entry: dir, created: true, options: { trustedOwner: true } });
    assert.ok(checks.some(check => check.entry === cache && check.created) && checks.some(check => check.entry === temp && check.created));
    const dllChecks = () => checks.filter(check => check.entry === dll);
    assert.deepEqual(dllChecks(), [{ entry: dll, created: false, options: { trustedOwner: true, fresh: true } }]);

    checks.length = 0;
    spawns.length = 0;
    await cleanTurn();
    assert.equal(spawns.length, 1, 'the second turn must load the built assembly without compiling');
    assert.doesNotMatch(spawns[0].script, /Add-Type/);
    assert.match(spawns[0].script, /LoadFile/);
    assert.deepEqual(checks.find(check => check.entry === dir), { entry: dir, created: false, options: { trustedOwner: true } });
    assert.equal(dllChecks().length, 1);

    // A DLL that fails its ACL check is never loaded.
    spawns.length = 0;
    refuse = entry => entry === dll;
    await refusedTurn();
    assert.equal(spawns.length, 0);
    refuse = undefined;

    // A windows-job directory that fails its ACL check refuses before anything starts.
    refuse = entry => entry === dir;
    assert.throws(() => job.guardWindowsConnector(fakeChild(), home, 1, 2), /could not start the Windows connector process guard/);
    refuse = undefined;

    // No ready line within the limit kills the guard and the child.
    job.limits.ready = 50;
    guardReady = false;
    await refusedTurn();
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].proc.killed, true);
    guardReady = true;
    job.limits.ready = readyLimit;

    // A failed build refuses and publishes nothing.
    fs.rmSync(dll);
    spawns.length = 0;
    buildStatus = 1;
    await refusedTurn();
    assert.equal(spawns.length, 1);
    assert.equal(fs.existsSync(dll), false);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.dll')), []);
    ok('Windows connector guard compiles once into private spar data, loads per turn and refuses ACL, build and ready failures');

    // Only "ready", "ended" and then exit 0 prove that everything in the job ended.
    const started = async () => {
      spawns.length = 0;
      const child = fakeChild();
      const guard = job.guardWindowsConnector(child, home, 1, 2);
      await waitFor(() => child.sent.length > 0);
      return { child, guard, proc: spawns.at(-1).proc };
    };
    fs.writeFileSync(dll, 'fixture assembly');
    for (const code of [0xC000013A, 1, null, 0 /* left on its own, without "ended" */]) {
      const { guard, proc, child } = await started();
      proc.die(code);
      assert.equal(await guard.done, false, `guard ended with ${code}`);
      assert.equal(child.kills, 1);
      assert.match(guard.reason, new RegExp(`^Guard: exit ${code} after \\d+ ms`));
    }
    let turn;
    const stopped_ = async () => {
      turn = await started();
      turn.guard.stop();
      return turn.guard.done;
    };
    says = '';
    assert.equal(await stopped_(), false, 'exit 0 without "ended"');
    says = 'ended\r\n';
    stopStatus = 1;
    assert.equal(await stopped_(), false, '"ended" and then a failed exit');
    says = 'failed: hold-2, Windows error 5, after 12 ms\r\n';
    assert.equal(await stopped_(), false);
    assert.match(turn.guard.reason, /^Guard: exit 1 after \d+ ms, hold-2, Windows error 5, after 12 ms$/);
    says = 'ended\r\n';
    stopStatus = 'hang';
    job.limits.shutdown = 20;
    turn = await started();
    const keep = setTimeout(() => {}, 5000);
    turn.guard.stop();
    assert.equal(await turn.guard.done, false);
    clearTimeout(keep);
    assert.equal(turn.proc.killed, true);
    job.limits.shutdown = shutdownLimit;
    // Stopped before "ready" from a guard that never gets there.
    stopStatus = 1;
    guardReady = false;
    spawns.length = 0;
    const early = job.guardWindowsConnector(fakeChild(), home, 1, 2);
    early.stop();
    assert.equal(await early.done, false);
    stopStatus = 0;
    guardReady = true;
    ok('Windows connector guard counts no end as proven without "ready" and exit 0');

    // The C# only runs on Windows. Its order of work is checked as text.
    assert.match(source, /SetConsoleCtrlHandler\(ignoreConsole, true\)/);
    const body = source.slice(source.indexOf('public static void Run('));
    let at = -1;
    for (const step of ['Console.WriteLine("ready")', 'Console.Out.Flush()', 'Console.In.ReadToEnd()',
      'Marshal.WriteInt32(info, 16, 0x2008)', 'Marshal.WriteInt32(info, IntPtr.Size == 8 ? 40 : 28, 1)',
      'SetInformationJobObject(job, 9, info, size)', 'Hold(job, handles, denied)', 'Within("first list")',
      'TerminateJobObject(job, 1)', 'Hold(job, handles, denied)', 'Within("second list")', 'while (denied.Count > 0)',
      'if (!Open(job, handles, denied[i])) denied.RemoveAt(i)', 'Note("access denied, process " + denied[0] + " listed", 5)',
      'Thread.Sleep(10)', 'WaitForSingleObject(', 'QueryInformationJobObject(job, 1,', 'CloseHandle(',
      'Within("end")', 'Console.WriteLine("ended")']) {
      at = body.indexOf(step, at + 1);
      assert.ok(at >= 0, 'missing or out of order: ' + step);
    }
    // Access denied settles nothing on either list: only "no such ID", another process or a held handle does.
    assert.match(source, /if \(why == 5\) return true;/);
    assert.doesNotMatch(source, /why != 5|!last/);
    assert.match(body, /e\.Message\.Replace\('\\r', ' '\)\.Replace\('\\n', ' '\)/);
    ok('Windows connector guard holds every process of the job before it ends the job, and waits for each');

    // A build that is still running when the turn stops is killed.
    fs.rmSync(dll);
    spawns.length = 0;
    buildStatus = null;
    const stopped = fakeChild();
    const guard = job.guardWindowsConnector(stopped, home, 1, 2);
    guard.stop();
    assert.equal(await guard.done, false);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].proc.killed, true);
    ok('Windows connector guard kills a build that is still running when the turn stops');
  } finally {
    job.limits.ready = readyLimit;
    job.limits.shutdown = shutdownLimit;
    players.privateWindowsAcl = acl;
    cp.spawn = spawn;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
};
