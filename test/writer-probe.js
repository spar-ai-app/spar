'use strict';

// Watches the writer of a Windows stop test through a process handle. The handle is taken while the writer
// runs, so it stays the same process: its number cannot go to another one, as it can for a bare PID check.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const script = `$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class SparWriterProbe {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process,
    out long created, out long exited, out long kernel, out long user);

  static int Number(string file) {
    for (int attempt = 0; attempt < 9000; attempt++) {
      int number;
      try { if (File.Exists(file) && int.TryParse(File.ReadAllText(file).Trim(), out number)) return number; }
      catch (IOException) { }
      Thread.Sleep(10);
    }
    throw new InvalidOperationException("no process number appeared in " + Path.GetFileName(file));
  }

  // The test reads the report while this writes it, and a reader can deny writers for a moment.
  static void Say(string report, string line) {
    for (int attempt = 0; ; attempt++) {
      try { File.AppendAllText(report, line + "\\n"); return; }
      catch (IOException) { if (attempt >= 500) throw; Thread.Sleep(10); }
    }
  }

  static IntPtr Open(uint access, int pid, string what) {
    IntPtr process = OpenProcess(access, false, pid);
    if (process == IntPtr.Zero) throw new InvalidOperationException(
      "cannot open the " + what + " " + pid + ", Windows error " + Marshal.GetLastWin32Error());
    return process;
  }

  public static void Watch(string writerFile, string sparFile, string report) {
    // Compiled and waiting: its start is over before the match starts.
    Say(report, "ready");
    int pid = Number(writerFile);
    // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    IntPtr writer = Open(0x101000, pid, "writer");
    long created, exited, kernel, user;
    if (!GetProcessTimes(writer, out created, out exited, out kernel, out user)) throw new InvalidOperationException("no creation time");
    if (WaitForSingleObject(writer, 0) != 258) throw new InvalidOperationException("the writer " + pid + " was not running when opened");
    IntPtr spar = Open(0x100000, Number(sparFile), "spar process");
    Say(report, "held " + pid + " created " + created);
    if (WaitForSingleObject(spar, 90000) != 0) throw new InvalidOperationException("spar was not seen to exit");
    // Zero wait: the state at the moment spar had exited.
    uint state = WaitForSingleObject(writer, 0);
    if (state != 0 && state != 258) throw new InvalidOperationException("cannot wait, Windows error " + Marshal.GetLastWin32Error());
    uint code;
    if (!GetExitCodeProcess(writer, out code)) throw new InvalidOperationException("no exit code");
    Say(report, "result signaled=" + (state == 0) + " exit=" + code + " created=" + created);
  }
}
'@
  [SparWriterProbe]::Watch($env:SPAR_PROBE_WRITER, $env:SPAR_PROBE_SPAR, $env:SPAR_PROBE_OUT)
} catch {
  Add-Content -LiteralPath $env:SPAR_PROBE_OUT -Value ('error ' + ($_.Exception.Message -replace '\\s+', ' '))
}
`;

const powershell = () => ['powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(script, 'utf16le').toString('base64')]];
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Start it before the stop. writerFile is where the writer puts its number. The caller says which process
// is spar with spar(pid), or writes that number to sparFile itself, and waits for held() before the stop.
function startProbe(root, writerFile, { command = powershell(), limit = 15000 } = {}) {
  const sparFile = path.join(root, 'probe-spar');
  const report = path.join(root, 'probe-report');
  const errors = path.join(root, 'probe-errors');
  const log = fs.openSync(errors, 'w');
  const child = spawn(command[0], command[1], { stdio: ['ignore', log, log], windowsHide: true,
    env: { ...process.env, SPAR_PROBE_WRITER: writerFile, SPAR_PROBE_SPAR: sparFile, SPAR_PROBE_OUT: report } });
  fs.closeSync(log);
  let failed = '';
  const exited = new Promise(resolve => {
    child.once('exit', resolve);
    child.on('error', error => { failed = error.message; resolve(); });
  });
  const read = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const said = () => (read(report).trim() || read(errors).trim().slice(-500) || failed || 'it said nothing');
  const line = start => new RegExp('^' + start + ' [^\\r\\n]*', 'm').exec(read(report))?.[0];
  const held = () => {
    assert.ok(!line('error') && !failed, 'the writer probe failed: ' + said());
    return line('held');
  };
  return {
    sparFile,
    report,
    spar: pid => fs.writeFileSync(sparFile, String(pid)),
    held,
    // The writer must have ended when spar exited. No answer is a failure too.
    async assertEnded(pid) {
      for (let until = Date.now() + limit; !line('result') && !line('error') && Date.now() < until;) pause(20);
      // Then the probe itself, so that it no longer holds a file when the test folder is removed (Windows).
      let timer;
      await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, limit); })]);
      clearTimeout(timer);
      assert.match(held() ?? '', new RegExp(`^held ${pid} `), `the writer probe did not hold writer ${pid}: ${said()}`);
      const result = line('result');
      assert.ok(result, 'the writer probe gave no result: ' + said());
      let bare = 'alive';
      try { process.kill(pid, 0); } catch (error) { bare = error.code; }
      assert.match(result, /^result signaled=True /,
        `writer ${pid} had not ended when spar exited: ${result}; bare PID check afterwards: ${bare}`);
    },
    stop: () => { child.kill(); }
  };
}

module.exports = { script, startProbe };
