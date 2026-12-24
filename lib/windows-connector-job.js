'use strict';

const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// The supervisor waits for an IPC message before starting agy. Assigning the
// supervisor first ensures that every descendant is in the job from birth.
const source = String.raw`using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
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
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  delegate bool ConsoleHandler(uint kind);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetConsoleCtrlHandler(ConsoleHandler handler, bool add);
  // Kept in a field, so that the delegate is not collected while Windows can still call it.
  static readonly ConsoleHandler ignoreConsole = kind => kind < 2; // Ctrl-C and Ctrl-Break

  // What a red run needs to know. The first thing that kept the end from being proven is the one reported.
  static readonly Stopwatch clock = new Stopwatch(); // from the stop on
  static string step = "start";
  static string problem;
  static void Note(string what, int error) {
    if (problem == null) problem = what + ", Windows error " + error + ", after " + clock.ElapsedMilliseconds + " ms";
  }
  // One limit for everything after the stop.
  static void Within(string what) {
    if (clock.ElapsedMilliseconds >= 3000) Note("3 s deadline passed at " + what, 0);
  }

  // Holds the process with this ID if it is in the job. True if access was denied: that proves nothing,
  // so the ID has to be tried again. Anything else is settled here.
  static bool Open(IntPtr job, List<IntPtr> handles, int id) {
    // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    IntPtr process = OpenProcess(0x101000, false, id);
    if (process == IntPtr.Zero) {
      int why = Marshal.GetLastWin32Error();
      if (why == 5) return true;
      if (why != 87) Note("OpenProcess in the " + step, why); // 87: no process has this ID any more
      return false;
    }
    bool member;
    if (!IsProcessInJob(process, job, out member)) {
      Note("IsProcessInJob in the " + step, Marshal.GetLastWin32Error());
      CloseHandle(process);
    }
    else if (!member) CloseHandle(process); // the ID now belongs to another process
    else handles.Add(process);
    return false;
  }

  // Opens every process now in the job, to wait for its end, and remembers the IDs that were denied.
  static void Hold(IntPtr job, List<IntPtr> handles, List<int> denied) {
    for (int capacity = 64; capacity <= 65536; capacity *= 2) {
      // JOBOBJECT_BASIC_PROCESS_ID_LIST: two DWORD counts, then one pointer-sized ID per process from byte 8.
      int size = 8 + capacity * IntPtr.Size;
      IntPtr list = Marshal.AllocHGlobal(size);
      try {
        bool read = QueryInformationJobObject(job, 3, list, size, IntPtr.Zero);
        int error = read ? 0 : Marshal.GetLastWin32Error();
        if (!read && error != 234) throw new Win32Exception(error); // 234 is ERROR_MORE_DATA
        if (!read || Marshal.ReadInt32(list, 0) > capacity) continue;
        int count = Marshal.ReadInt32(list, 4);
        for (int i = 0; i < count; i++) {
          int id = unchecked((int)Marshal.ReadIntPtr(list, 8 + i * IntPtr.Size).ToInt64());
          if (Open(job, handles, id) && !denied.Contains(id)) denied.Add(id);
        }
        return;
      } finally { Marshal.FreeHGlobal(list); }
    }
    Note("the process list did not fit", 234);
  }

  public static void Run(int pid, long started, long finished) {
    try { Guard(pid, started, finished); }
    catch (Exception e) {
      Win32Exception failed = e as Win32Exception;
      Note(step + " (" + e.GetType().Name + ")", failed == null ? 0 : failed.NativeErrorCode);
      // On one line: spar reads only the line that starts with "failed: ".
      string said = e.Message == problem ? "" : "; " + e.Message.Replace('\r', ' ').Replace('\n', ' ');
      Console.WriteLine("failed: " + problem + said);
      Console.Out.Flush();
      throw;
    }
  }

  static void Guard(int pid, long started, long finished) {
    // Ctrl-C and Ctrl-Break are meant for spar. If they ended this guard, the job would close unwatched.
    if (!SetConsoleCtrlHandler(ignoreConsole, true)) throw new Win32Exception();
    IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
    if (job == IntPtr.Zero) throw new Win32Exception();
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, with LimitFlags at byte 16.
    int size = IntPtr.Size == 8 ? 144 : 112;
    IntPtr info = Marshal.AllocHGlobal(size);
    try {
      Marshal.Copy(new byte[size], 0, info, size);
      Marshal.WriteInt32(info, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      if (!SetInformationJobObject(job, 9, info, size)) throw new Win32Exception();
      step = "assignment";
      // PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA | PROCESS_TERMINATE
      IntPtr process = OpenProcess(0x1101, false, pid);
      if (process == IntPtr.Zero) throw new Win32Exception();
      try {
        // Node holds the child's process handle while the guard runs, so Windows cannot reuse
        // the PID during that window. This second guard must tolerate clock granularity.
        long created, exited, kernel, user;
        if (!GetProcessTimes(process, out created, out exited, out kernel, out user)) throw new Win32Exception();
        long millisecond = (created - 116444736000000000L) / 10000;
        if (millisecond < started - 2000 || millisecond > finished + 2000) {
          throw new InvalidOperationException(
            String.Format("Process creation time outside spawn window (ms): created={0}, started={1}, finished={2}",
              millisecond, started, finished));
        }
        if (!AssignProcessToJobObject(job, process)) throw new Win32Exception();
      } finally { CloseHandle(process); }
      Console.WriteLine("ready");
      Console.Out.Flush();
      Console.In.ReadToEnd();
      // An empty job does not prove that its processes have ended: TerminateJobObject returns before
      // their threads have. So hold each one first, and wait for it.
      clock.Start();
      step = "limit";
      // No process can join from here on: one born after the first list could leave the job unseen.
      Marshal.Copy(new byte[size], 0, info, size);
      Marshal.WriteInt32(info, 16, 0x2008); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
      Marshal.WriteInt32(info, IntPtr.Size == 8 ? 40 : 28, 1); // ActiveProcessLimit
      if (!SetInformationJobObject(job, 9, info, size)) Note("the process limit was refused", Marshal.GetLastWin32Error());
      List<IntPtr> handles = new List<IntPtr>();
      List<int> denied = new List<int>();
      try {
        step = "first list";
        Hold(job, handles, denied);
        Within("first list");
        step = "termination";
        if (!TerminateJobObject(job, 1)) throw new Win32Exception();
        // Once more, for processes that began in between.
        step = "second list";
        Hold(job, handles, denied);
        Within("second list");
        // A denied ID counts only once it is gone, belongs to another process, or is held to be waited for.
        step = "retry of denied processes";
        while (denied.Count > 0) {
          for (int i = denied.Count - 1; i >= 0; i--) {
            if (!Open(job, handles, denied[i])) denied.RemoveAt(i);
          }
          if (denied.Count == 0) break;
          if (clock.ElapsedMilliseconds >= 3000) {
            Note("access denied, process " + denied[0] + " listed", 5);
            break;
          }
          Thread.Sleep(10);
        }
        step = "wait";
        foreach (IntPtr held in handles) {
          uint result = WaitForSingleObject(held, (uint)Math.Max(0, 3000 - clock.ElapsedMilliseconds));
          if (result != 0) Note("a process was not seen to end", result == 0xFFFFFFFF ? Marshal.GetLastWin32Error() : 0);
        }
        step = "empty job";
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION has ActiveProcesses at byte 40.
        while (true) {
          if (!QueryInformationJobObject(job, 1, info, 48, IntPtr.Zero)) throw new Win32Exception();
          if (Marshal.ReadInt32(info, 40) == 0) break;
          if (clock.ElapsedMilliseconds >= 3000) throw new TimeoutException();
          Thread.Sleep(10);
        }
      } finally {
        foreach (IntPtr held in handles) CloseHandle(held);
      }
      Within("end");
      if (problem != null) throw new InvalidOperationException(problem);
      Console.WriteLine("ended");
      Console.Out.Flush();
    } finally {
      CloseHandle(job);
      Marshal.FreeHGlobal(info);
    }
  }
}`;

// Compiling on every turn took 17 to 26 seconds on Windows CI, so build once per source text.
const assemblyName = 'spar-connector-job-' + crypto.createHash('sha256').update(source).digest('hex').slice(0, 16) + '.dll';
const limits = { ready: 30_000, build: 120_000, shutdown: 5000 };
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
  try { build = powerShell(command, script, { cwd: storage.dir, env: storage.env, stdio: 'ignore' }); }
  catch { return finish(false); }
  timer = setTimeout(() => build.kill(), limits.build);
  build.once('error', () => finish(false));
  build.once('close', code => finish(code === 0));
  return build;
}

function guardWindowsConnector(child, cwd, started, finished) {
  const root = process.env.SystemRoot;
  if (!/^[a-z]:[\\/]/i.test(root ?? '') || !Number.isInteger(child.pid)) throw guardError();
  let storage;
  try { storage = jobStorage(root); } catch { throw guardError(); }
  const command = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let build, guard, output = '', ready = false, settled = false, stopped = false, shutdown, readyTimer, resolveDone;
  let reason, since = Date.now();
  const done = new Promise(resolve => { resolveDone = resolve; });
  const check = code => {
    if (settled) return;
    settled = true;
    clearTimeout(shutdown);
    clearTimeout(readyTimer);
    // Exit 0 alone does not say that the clean-up ran. "ended" does.
    const ended = /^ready\r?\nended\r?\n$/.test(output);
    const clean = ready && ended && code === 0;
    if (!clean) {
      const why = /^failed: ([^\r\n]{1,300})/m.exec(output)?.[1];
      reason = `Guard: exit ${code} after ${Date.now() - since} ms` +
        (why ? ', ' + why : !ready ? ', never ready' : ended ? '' : ', no "ended" line');
    }
    if (!clean && child.exitCode === null && child.signalCode === null) child.kill();
    resolveDone(clean);
  };
  const endGuard = () => {
    if (guard.stdin.writableEnded) return;
    guard.stdin.end();
    shutdown = setTimeout(() => guard.kill(), limits.shutdown);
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
    try { guard = powerShell(command, script, { cwd, env: storage.env, stdio: ['pipe', 'pipe', 'ignore'] }); }
    catch { return check(null); }
    readyTimer = setTimeout(() => { if (!ready) guard.kill(); }, limits.ready);
    guard.stdin.on('error', () => { /* Guard already exited. */ });
    guard.stdout.setEncoding('utf8');
    guard.stdout.on('data', chunk => {
      if (settled) return;
      output += chunk;
      if (!ready && /^ready\r?\n/.test(output)) {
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
    since = Date.now();
    if (guard) endGuard();
    else {
      build?.kill();
      check(null);
    }
  };
  child.once('exit', stop);
  child.once('error', stop);
  if (fs.existsSync(storage.dll)) launch();
  else build = buildAssembly(command, storage, ok => (ok ? launch() : check(null)));
  return { stop, done, get reason() { return reason; } };
}

module.exports = { guardWindowsConnector, limits };
