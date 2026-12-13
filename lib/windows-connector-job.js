'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');

// The supervisor waits for an IPC message before starting agy. Assigning the
// supervisor first ensures that every descendant is in the job from birth.
const script = String.raw`$ProgressPreference='SilentlyContinue';
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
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
}
'@
[SparConnectorJob]::Run(SPAR_WINDOW)
`;

function guardWindowsConnector(child, cwd, started, finished) {
  const root = process.env.SystemRoot;
  if (!/^[a-z]:[\\/]/i.test(root ?? '') || !Number.isInteger(child.pid)) {
    throw new Error('spar could not start the Windows connector process guard.');
  }
  const command = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const launchWindow = [child.pid, started, finished].join(', ');
  const encoded = Buffer.from(script.replace('SPAR_WINDOW', launchWindow), 'utf16le').toString('base64');
  const guard = spawn(command, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    cwd, windowsHide: true, env: { SystemRoot: root, TEMP: cwd, TMP: cwd },
    stdio: ['pipe', 'pipe', 'ignore']
  });
  let output = '', ready = false;
  guard.stdin.on('error', () => { /* Guard already exited. */ });
  guard.stdout.setEncoding('utf8');
  guard.stdout.on('data', chunk => {
    if (ready) return;
    output += chunk;
    if (output === 'ready\r\n' || output === 'ready\n') {
      ready = true;
      if (!guard.stdin.writableEnded && child.connected) child.send({ start: true }, () => {});
    }
  });
  let shutdown;
  const stop = () => {
    if (guard.stdin.writableEnded) return;
    guard.stdin.end();
    shutdown = setTimeout(() => guard.kill(), 5000);
    shutdown.unref();
  };
  child.once('exit', stop);
  child.once('error', stop);
  const done = new Promise(resolve => {
    const check = code => {
      clearTimeout(shutdown);
      const clean = ready && code === 0;
      if (!clean && child.exitCode === null && child.signalCode === null) child.kill();
      resolve(clean);
    };
    guard.once('error', () => check(null));
    guard.once('close', check);
  });
  return { stop, done };
}

module.exports = { guardWindowsConnector };
