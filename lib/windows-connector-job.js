const __dbg = m => { try { require('fs').appendFileSync(require('path').join(process.env.RUNNER_TEMP || require('os').tmpdir(), 'spar-guard-debug.log'), new Date().toISOString() + ' ' + m + '\n'); } catch {} };
'use strict';

const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// The supervisor waits for an IPC message before starting agy. Assigning the
// supervisor first ensures that every descendant is in the job from birth.
const source = String.raw`using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;

public static class SparConnectorJob {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process,
    out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, int size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr info, int size, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);

  public static void Run(int pid, long started, long finished) {
    IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
    if (job == IntPtr.Zero) throw new Win32Exception();
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, with LimitFlags at byte 16.
    int size = IntPtr.Size == 8 ? 144 : 112;
    IntPtr info = Marshal.AllocHGlobal(size);
    try {
      Marshal.Copy(new byte[size], 0, info, size);
      Marshal.WriteInt32(info, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      if (!SetInformationJobObject(job, 9, info, size)) throw new Win32Exception();
      // PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA | PROCESS_TERMINATE
      IntPtr process = OpenProcess(0x1101, false, pid);
      if (process == IntPtr.Zero) throw new Win32Exception();
      try {
        // Compilation may take long enough for a cancelled supervisor's PID to be reused.
        long created, exited, kernel, user;
        if (!GetProcessTimes(process, out created, out exited, out kernel, out user)) throw new Win32Exception();
        long millisecond = (created - 116444736000000000L) / 10000;
        if (millisecond < started || millisecond > finished) throw new InvalidOperationException();
        if (!AssignProcessToJobObject(job, process)) throw new Win32Exception();
      } finally { CloseHandle(process); }
      Console.WriteLine("ready");
      Console.Out.Flush();
      Console.In.ReadToEnd();
      if (!TerminateJobObject(job, 1)) throw new Win32Exception();
      // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION has ActiveProcesses at byte 40.
      for (int attempt = 0; attempt < 300; attempt++) {
        if (!QueryInformationJobObject(job, 1, info, 48, IntPtr.Zero)) throw new Win32Exception();
        if (Marshal.ReadInt32(info, 40) == 0) return;
        Thread.Sleep(10);
      }
      throw new TimeoutException();
    } finally {
      CloseHandle(job);
      Marshal.FreeHGlobal(info);
    }
  }
}`;

// Compiling on every turn took 17 to 26 seconds on Windows CI, so build once per source text.
const assemblyName = 'spar-connector-job-' + crypto.createHash('sha256').update(source).digest('hex').slice(0, 16) + '.dll';
const limits = { ready: 30_000, build: 120_000 };
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const guardError = () => new Error('spar could not start the Windows connector process guard.');

function privateDirectory(dir, options) {
  let created = false;
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    created = true;
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!fs.lstatSync(dir).isDirectory()) throw guardError();
  require('./players').privateWindowsAcl(dir, created, options);
}

function jobStorage(systemRoot) {
  const dir = path.join(require('./connector-gemini').geminiDataDir(), 'windows-job');
  privateDirectory(dir, { trustedOwner: true });
  const cache = path.join(dir, 'cache');
  const temp = path.join(dir, 'temp');
  privateDirectory(cache);
  privateDirectory(temp);
  const root = path.parse(cache).root;
  // libuv re-adds omitted profile variables from the parent, so set every one.
  const env = {
    SystemRoot: systemRoot, TEMP: temp, TMP: temp, LOCALAPPDATA: cache, APPDATA: cache, USERPROFILE: cache,
    HOMEDRIVE: root.replace(/[\\/]$/, ''), HOMEPATH: cache.slice(Math.max(root.length - 1, 0))
  };
  return { dir, dll: path.join(dir, assemblyName), env };
}

function powerShell(command, script, options) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return cp.spawn(command, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, ...options });
}

function buildAssembly(command, storage, done) {
  const output = path.join(storage.dir, '.build-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.dll');
  const script = "$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'\n" +
    'Add-Type -OutputType Library -OutputAssembly ' + quote(output) + " -TypeDefinition @'\n" + source + "\n'@\n";
  let build, finished = false, timer;
  const finish = ok => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (ok) {
      // A concurrent turn may have published the same build and hold it open.
      try { fs.renameSync(output, storage.dll); } catch { ok = fs.existsSync(storage.dll); }
    }
    try { fs.rmSync(output, { force: true }); } catch { /* the next build uses a new name */ }
    done(ok);
  };
  try { build = powerShell(command, script, { cwd: storage.dir, env: storage.env, stdio: ['ignore', 'pipe', 'pipe'] }); __dbg('BUILD start'); build.stdout.on('data', d => __dbg('BUILD OUT ' + d)); build.stderr.on('data', d => __dbg('BUILD ERR ' + String(d).slice(0, 1500))); build.on('close', c => __dbg('BUILD CLOSE ' + c)); }
  catch { return finish(false); }
  timer = setTimeout(() => build.kill(), limits.build);
  build.once('error', () => finish(false));
  build.once('close', code => finish(code === 0));
}

function guardWindowsConnector(child, cwd, started, finished) {
  const root = process.env.SystemRoot;
  if (!/^[a-z]:[\\/]/i.test(root ?? '') || !Number.isInteger(child.pid)) throw guardError();
  let storage;
  try { storage = jobStorage(root); } catch { throw guardError(); }
  const command = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let guard, output = '', ready = false, settled = false, stopped = false, shutdown, readyTimer, resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const check = code => {
    if (settled) return;
    settled = true;
    clearTimeout(shutdown);
    clearTimeout(readyTimer);
    const clean = ready && code === 0;
    if (!clean && child.exitCode === null && child.signalCode === null) child.kill();
    resolveDone(clean);
  };
  const endGuard = () => {
    if (guard.stdin.writableEnded) return;
    guard.stdin.end();
    shutdown = setTimeout(() => guard.kill(), 5000);
    shutdown.unref();
  };
  const launch = () => {
    if (settled) return;
    try {
      if (!fs.lstatSync(storage.dll).isFile()) throw guardError();
      require('./players').privateWindowsAcl(storage.dll, false, { trustedOwner: true, fresh: true });
    } catch { return check(null); }
    // No cmdlet runs per turn, so PowerShell never loads a module.
    const script = "$PSModuleAutoLoadingPreference='None'; $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'\n" +
      '[void][System.Reflection.Assembly]::LoadFile(' + quote(storage.dll) + ')\n' +
      '[SparConnectorJob]::Run(' + [child.pid, started, finished].join(', ') + ')\n';
    try { guard = powerShell(command, script, { cwd, env: storage.env, stdio: ['pipe', 'pipe', 'pipe'] }); __dbg('GUARD start'); guard.stderr.on('data', d => __dbg('GUARD ERR ' + String(d).slice(0, 1500))); guard.stdout.on('data', d => __dbg('GUARD OUT ' + d)); guard.on('close', c => __dbg('GUARD CLOSE ' + c)); }
    catch { return check(null); }
    readyTimer = setTimeout(() => { if (!ready) guard.kill(); }, limits.ready);
    guard.stdin.on('error', () => { /* Guard already exited. */ });
    guard.stdout.setEncoding('utf8');
    guard.stdout.on('data', chunk => {
      if (ready || settled) return;
      output += chunk;
      if (output === 'ready\r\n' || output === 'ready\n') {
        ready = true;
        clearTimeout(readyTimer);
        if (!stopped && child.connected) child.send({ start: true }, () => {});
      }
    });
    guard.once('error', () => check(null));
    guard.once('close', check);
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (guard) endGuard();
    else check(null);
  };
  child.once('exit', stop);
  child.once('error', stop);
  if (fs.existsSync(storage.dll)) launch();
  else buildAssembly(command, storage, ok => (ok ? launch() : check(null)));
  return { stop, done };
}

module.exports = { guardWindowsConnector, limits };
