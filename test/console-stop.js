'use strict';

// The PowerShell sender of the Windows console stop tests (test/code-worktrees.js).
const fs = require('node:fs');

// Seconds. Each wait in the script ends by its own clock, and all of them together end well before
// spawnSync does: what is left of `spawn` is for PowerShell to start and compile.
const budgets = { ready: 45, writer: 75, held: 20, exit: 15, kill: 10, gone: 2, spawn: 200, test: 240 };

function consoleScript(event) {
  const b = budgets;
  return `
$ErrorActionPreference = 'Stop'
# Taken before the console is replaced, so that it stays the pipe of the test.
$stderr = [Console]::Error
$clock = [Diagnostics.Stopwatch]::StartNew()
$script:at = 'starting the script'
function Note($text) {
  $line = '{0:0.0}s {1}' -f $clock.Elapsed.TotalSeconds, $text
  try { Add-Content -LiteralPath $env:SPAR_TEST_STEPS -Value $line } catch { $stderr.WriteLine($line) }
}
function Step($name) { $script:at = $name; Note $name }
function WaitFor($seconds, [scriptblock]$done) {
  $until = $clock.Elapsed.TotalSeconds + $seconds
  while (!(& $done)) {
    if ($clock.Elapsed.TotalSeconds -ge $until) { return $false }
    Start-Sleep -Milliseconds 50
  }
  return $true
}
# A report that is not there yet, or is being written, means not said yet.
function Said($pattern) { try { [bool](Select-String -Quiet -Pattern $pattern -LiteralPath $env:SPAR_PROBE_REPORT -ErrorAction Stop) } catch { $false } }
function Report { try { [string](Get-Content -Raw -LiteralPath $env:SPAR_PROBE_REPORT -ErrorAction Stop) } catch { '' } }
$info = $null
$child = $null
$result = 1
try {
  Step 'compiling the console helper'
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class ConsoleEvent {
  [DllImport("kernel32")] public static extern bool FreeConsole();
  [DllImport("kernel32")] public static extern bool AllocConsole();
  [DllImport("kernel32")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool ignore);
  [DllImport("kernel32")] public static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("kernel32", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint kind, uint group);
  [StructLayout(LayoutKind.Sequential)] public struct ProcessInfo {
    public IntPtr process, thread;
    public uint pid, tid;
  }
  [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcess(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta,
    bool inherit, uint flags, IntPtr env, string cwd, byte[] startup, out ProcessInfo info);
  public static ProcessInfo Start(string app, string command, string cwd, uint flags) {
    byte[] startup = new byte[IntPtr.Size == 8 ? 104 : 68];
    startup[0] = (byte)startup.Length;
    ProcessInfo info;
    if (!CreateProcess(app, new System.Text.StringBuilder(command), IntPtr.Zero, IntPtr.Zero,
        false, flags, IntPtr.Zero, cwd, startup, out info)) {
      int code = Marshal.GetLastWin32Error();
      throw new System.ComponentModel.Win32Exception(code, "CreateProcess failed with Windows error " + code);
    }
    return info;
  }
}
'@
  Step 'waiting for the writer probe to be ready'
  if (!(WaitFor ${b.ready} { Said '^(ready|error)' }) -or (Said '^error ')) { throw ('The writer probe was not ready: ' + (Report)) }
  Step 'allocating a private console'
  [void][ConsoleEvent]::FreeConsole()
  if (![ConsoleEvent]::AllocConsole()) { throw 'Cannot allocate private console' }
  Step 'starting spar'
  $info = [ConsoleEvent]::Start($env:SPAR_TEST_NODE,$env:SPAR_TEST_CMD,$env:SPAR_TEST_CWD,${event === 'Ctrl-Break' ? 512 : 0})
  $child = Get-Process -Id $info.pid
  Set-Content -LiteralPath $env:SPAR_PROBE_SPAR -Value $info.pid
  Step 'waiting for the writer to start'
  if (!(WaitFor ${b.writer} {
    if (Test-Path $env:FAKE_SCOPE_WRITER) { return $true }
    if ($child.HasExited) { throw 'Match exited before the writer started' }
    $false
  })) { throw ('Writer did not start. Writer probe: ' + (Report)) }
  Step 'waiting for the writer probe to hold the writer'
  if (!(WaitFor ${b.held} { Said '^(held|error) ' }) -or !(Said '^held ')) {
    throw ('The writer probe did not hold the writer: ' + (Report))
  }
  Step 'sending the console event'
  if (![ConsoleEvent]::SetConsoleCtrlHandler([IntPtr]::Zero,$true)) { throw 'Cannot isolate sender' }
  if (![ConsoleEvent]::GenerateConsoleCtrlEvent(${event === 'Ctrl-Break' ? '1,$info.pid' : '0,0'})) {
    throw ('Console event failed, Windows error ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  Step 'waiting for spar to stop'
  if (!$child.WaitForExit(${b.exit * 1000})) { throw 'Stop timed out' }
  Step 'reading the exit code'
  [uint32]$code = 0
  if (![ConsoleEvent]::GetExitCodeProcess($info.process,[ref]$code)) { throw 'Cannot read exit code' }
  Note ('spar exit code ' + $code)
  $result = $code
} catch {
  # Said before the cleanup, which must not take its place.
  $reason = 'FAILED while ' + $script:at + ': ' + $_
  Note $reason
  $stderr.WriteLine($reason)
} finally {
  try {
    if ($info -and !($child -and $child.HasExited)) {
      Note 'cleaning up'
      # Redirected handles: PowerShell's own way of running a program asks the console, which was replaced.
      $start = New-Object Diagnostics.ProcessStartInfo
      $start.FileName = Join-Path $env:SystemRoot 'System32\\taskkill.exe'
      $start.Arguments = '/T /F /PID ' + $info.pid
      $start.UseShellExecute = $false
      $start.CreateNoWindow = $true
      $start.RedirectStandardInput = $true
      $start.RedirectStandardOutput = $true
      $start.RedirectStandardError = $true
      $until = $clock.Elapsed.TotalSeconds + ${b.kill}
      $kill = [Diagnostics.Process]::Start($start)
      $out = $kill.StandardOutput.ReadToEndAsync()
      $problems = $kill.StandardError.ReadToEndAsync()
      if ($kill.WaitForExit(${b.kill * 1000})) {
        # Its output can stay open after it has ended: read only what is there by the same deadline.
        [void](WaitFor ($until - $clock.Elapsed.TotalSeconds) { $out.IsCompleted -and $problems.IsCompleted })
        $said = ''
        if ($out.Status -eq 'RanToCompletion') { $said += $out.Result }
        if ($problems.Status -eq 'RanToCompletion') { $said += $problems.Result }
        Note ('taskkill exit ' + $kill.ExitCode + ': ' + $said)
      }
      else { $kill.Kill(); Note 'taskkill did not end' }
      if ($child -and !$child.WaitForExit(${b.gone * 1000})) { $child.Kill(); Note 'spar was still running and was ended alone' }
    }
  } catch {
    Note ('cleanup failed: ' + $_)
  }
}
exit $result`;
}

// What the test says when the exit code is wrong. The steps and the probe's report are files, so they are
// there even when the script's own output is not.
function consoleFailure(result, took, steps, report) {
  const read = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '') || 'nothing';
  // ETIMEDOUT with an exit code: the script had ended, and processes it left behind held its output open.
  return `console sender: exit code ${result.status}, signal ${result.signal}, ` +
    `spawn error ${result.error?.code ?? 'none'}, ${took} ms\n` +
    `steps:\n${read(steps)}\nwriter probe:\n${read(report)}\noutput:\n${result.stderr}`;
}

module.exports = { budgets, consoleScript, consoleFailure };
