'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const filename = /^([1-9]\d*)-[a-f0-9-]{36}\.(json|tmp)$/;
const playerId = /^[^\s\p{Cc}\p{Cf},]+$/u;

const privateDirectoryError = cause => Object.assign(
  new Error('The active match registry needs a private directory owned by the current user.', { cause }),
  { code: 'ESPARPRIVATE' });

function homeBase() {
  const home = os.homedir();
  if (!path.isAbsolute(home)) throw new Error('The home directory must be an absolute path.');
  return path.join(home, '.spar');
}

function tempDirectory() {
  const temp = os.tmpdir();
  if (!path.isAbsolute(temp)) throw privateDirectoryError(new Error('The temp directory path is relative.'));
  const user = process.getuid ? process.getuid() : os.userInfo().username;
  return path.join(temp, 'spar-active-' + user);
}

// PowerShell 7 exports a PSModulePath that breaks module autoloading in Windows PowerShell 5.1,
// so pass only what the ACL check needs and let 5.1 compute its own module path.
function powershellEnv(dir) {
  const env = { SPAR_ACTIVE_DIRECTORY: dir };
  for (const name of ['SystemRoot', 'windir', 'TEMP', 'TMP', 'USERPROFILE']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

function windowsTempDirectory(dir, create) {
  const root = process.env.SystemRoot;
  if (!root) throw privateDirectoryError(new Error('SystemRoot is missing.'));
  if (!/^[a-z]:[\\/]/i.test(root)) {
    throw privateDirectoryError(new Error('SystemRoot must be an absolute drive path.'));
  }
  const shell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `$ProgressPreference='SilentlyContinue';
    $ErrorActionPreference = 'Stop'
    $sidType = [System.Security.Principal.SecurityIdentifier]
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $user = $identity.User
    $dir = $env:SPAR_ACTIVE_DIRECTORY
    $administrators = 'S-1-5-32-544'
    $trusted = @($user.Value, 'S-1-5-18', $administrators)
    if (${create ? '$true' : '$false'} -and ![System.IO.Directory]::Exists($dir)) {
      $security = [System.Security.AccessControl.DirectorySecurity]::new()
      $security.SetOwner($user)
      $security.SetAccessRuleProtection($true, $false)
      foreach ($sid in $trusted) {
        $ruleSid = [System.Security.Principal.SecurityIdentifier]::new($sid)
        $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
          $ruleSid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $security.AddAccessRule($rule)
      }
      [void][System.IO.Directory]::CreateDirectory($dir, $security)
    }
    $item = [System.IO.DirectoryInfo]::new($dir)
    if (!$item.Exists -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { exit 1 }
    $acl = $item.GetAccessControl()
    $owner = $acl.GetOwner($sidType).Value
    $administrator = $false
    $elevated = $false
    if ($owner -eq $administrators) {
      $principal = [System.Security.Principal.WindowsPrincipal]::new($identity)
      $administrator = $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
      if ($administrator) {
        # Define the P/Invoke in memory: no compiler, no temp DLL and no module autoload.
        $assembly = [System.AppDomain]::CurrentDomain.DefineDynamicAssembly(
          [System.Reflection.AssemblyName]::new('SparActiveRegistry'), [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
        $builder = $assembly.DefineDynamicModule('SparActiveRegistry').DefineType('Spar.ActiveRegistryToken', 'Public, Class')
        $method = $builder.DefinePInvokeMethod('GetTokenInformation', 'advapi32.dll',
          [System.Reflection.MethodAttributes]'Public, Static, PinvokeImpl', [System.Reflection.CallingConventions]::Standard,
          [bool], [type[]]@([System.IntPtr], [int], [System.IntPtr], [int], [int].MakeByRefType()),
          [System.Runtime.InteropServices.CallingConvention]::Winapi, [System.Runtime.InteropServices.CharSet]::Auto)
        $method.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)
        $token = $builder.CreateType()
        $marshal = [System.Runtime.InteropServices.Marshal]
        $buffer = $marshal::AllocHGlobal(4)
        try {
          $returned = 0
          # TokenElevation = 20
          if ($token::GetTokenInformation($identity.Token, 20, $buffer, 4, [ref]$returned)) {
            $elevated = $marshal::ReadInt32($buffer) -ne 0
          }
        } finally { $marshal::FreeHGlobal($buffer) }
      }
    }
    # Build the JSON by hand: the JSON cmdlet lives in a module that may not autoload. SIDs need no escaping.
    $rules = foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) { '"' + $rule.IdentityReference.Value + '"' }
    $json = { param($value) if ($value) { 'true' } else { 'false' } }
    [System.Console]::Out.Write('{"owner":"' + $owner + '","user":"' + $user.Value +
      '","administrator":' + (& $json $administrator) + ',"elevated":' + (& $json $elevated) +
      ',"rules":[' + (@($rules) -join ',') + ']}')
  `;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    shell: false, windowsHide: true, timeout: 10_000, encoding: 'utf8', env: powershellEnv(dir),
  });
  if (result.error) {
    throw privateDirectoryError(new Error('PowerShell could not complete the ACL check.', { cause: result.error }));
  }
  if (result.status !== 0) {
    const stderr = result.stderr?.trim();
    const reason = result.signal ? `was terminated by ${result.signal}` : `exited with code ${result.status}`;
    throw privateDirectoryError(new Error(`PowerShell ${reason}.`, { cause: stderr ? new Error(stderr) : undefined }));
  }
  let security;
  try { security = JSON.parse(result.stdout); }
  catch (error) {
    throw privateDirectoryError(new Error('PowerShell returned invalid ACL JSON.', { cause: error }));
  }
  if (!security?.user) throw privateDirectoryError(new Error('PowerShell did not report the current user SID.'));
  const { owner, user, administrator, elevated, rules } = security;
  const administrators = 'S-1-5-32-544';
  const trusted = [user, 'S-1-5-18', administrators];
  // Windows can assign Administrators as the owner when an elevated member creates the directory.
  const trustedOwner = owner === user || (owner === administrators && administrator === true && elevated === true);
  if (!trustedOwner) throw privateDirectoryError(new Error('The registry has an untrusted owner.'));
  if (!Array.isArray(rules) || !rules.length) {
    throw privateDirectoryError(new Error('PowerShell did not report any ACL rules.'));
  }
  if (rules.some(sid => !trusted.includes(sid))) {
    throw privateDirectoryError(new Error('The registry has an untrusted ACL rule.'));
  }
}

function directory(dir, { create = false, temp = false, base = false } = {}) {
  const windowsTemp = temp && process.platform === 'win32';
  if (create && !windowsTemp) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!info && !create) return null;
  // Even with a private child directory, group write access to its parent allows replacement.
  const forbiddenMode = base ? 0o022 : 0o077;
  if (info && !info.isDirectory()) throw privateDirectoryError(new Error('The registry path is not a directory.'));
  if (info && process.getuid && info.uid !== process.getuid()) {
    throw privateDirectoryError(new Error('The registry has an untrusted owner.'));
  }
  if (info && process.getuid && (info.mode & forbiddenMode)) {
    throw privateDirectoryError(new Error('The registry has unsafe directory permissions.'));
  }
  if (windowsTemp) windowsTempDirectory(dir, create);
  else if (!info) return null;
  if (create && !temp && process.getuid && (info.mode & 0o777) !== 0o700) {
    fs.chmodSync(dir, 0o700);
  }
  return dir;
}

function remove(file) {
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function pidAlive(pid, kill = process.kill) {
  // Node supports checking PID existence with signal 0 on Windows too.
  try { kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

// A record that lost its owner read permission gets it back. If it still cannot be read, the error stays.
function readRecord(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code !== 'EACCES') throw error;
    try { fs.chmodSync(file, fs.lstatSync(file).mode | 0o400); }
    catch { throw error; }
    return fs.readFileSync(file, 'utf8');
  }
}

let darwinBoot;
let darwinBootTried;

// What tells one boot from another. The wall clock can jump, so it is not used.
// process.uptime() is no substitute: on Linux it stops during suspend.
function bootMark() {
  let boot, uptime;
  if (process.platform === 'linux') {
    try { boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { /* uptime is left */ }
  }
  if (process.platform === 'darwin') {
    if (!darwinBootTried) {
      darwinBootTried = true;
      try {
        const r = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 2000 });
        if (r.status === 0 && typeof r.stdout === 'string') {
          const id = r.stdout.trim();
          if (/^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/.test(id)) darwinBoot = 'darwin:' + id;
        }
      } catch { /* uptime is left */ }
    }
    boot = darwinBoot;
  }
  try { uptime = os.uptime(); } catch { /* some sandboxes deny it */ }
  return { boot, uptime };
}

// A record that cannot be proven old is kept.
function predatesBoot(record) {
  const now = bootMark();
  if (typeof record?.boot === 'string' && record.boot && now.boot && record.boot.startsWith('darwin:') === now.boot.startsWith('darwin:')) return record.boot !== now.boot;
  // Uptime only goes down at a reboot. The margin covers rounding.
  return Number.isFinite(record?.uptime) && Number.isFinite(now.uptime) && record.uptime - now.uptime > 10;
}

function read(dir, ownFile) {
  const matches = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = filename.exec(entry.name);
    if (!name || !entry.isFile()) continue;
    const pid = Number(name[1]);
    if (pid > 0x7fffffff) continue;
    const file = path.join(dir, entry.name);
    if (file === ownFile) continue;
    if (!pidAlive(pid)) {
      remove(file);
      continue;
    }
    if (name[2] !== 'json') continue;
    let record;
    try { record = JSON.parse(readRecord(file)); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) continue; throw error; }
    // A record from before the last boot belongs to an old process whose id was reused.
    if (predatesBoot(record)) {
      remove(file);
      continue;
    }
    if (record?.pid === pid && Array.isArray(record.players) &&
        record.players.every(id => typeof id === 'string' && playerId.test(id))) matches.push(record);
  }
  return matches;
}

// verifiedTemp: the temp registry the caller already checked, so Windows spawns PowerShell only once.
function readMatches(ownFile, verifiedTemp) {
  const base = directory(homeBase(), { base: true });
  const matches = [];
  if (base) {
    try {
      const home = directory(path.join(base, 'active'));
      if (home) matches.push(...read(home, ownFile));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  try {
    const temp = verifiedTemp ?? directory(tempDirectory(), { temp: true });
    if (temp) matches.push(...read(temp, ownFile));
  } catch (error) {
    // Skip an unavailable or untrusted temp registry so the home registry remains usable.
    if (!['ENOENT', 'ENOTDIR', 'ESPARPRIVATE'].includes(error.code)) throw error;
  }
  return matches;
}

function activeMatches() { return readMatches(); }

function sameRepo(a, b) {
  if (a === b) return true;
  try {
    const left = fs.statSync(a, { bigint: true });
    const right = fs.statSync(b, { bigint: true });
    return left.ino !== 0n && left.ino === right.ino && left.dev === right.dev;
  } catch { return false; }
}

const labels = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
const names = ids => [...new Set(ids)].sort().map(id => Object.hasOwn(labels, id) ? labels[id] : id).join(', ');

function overlapWarning(matches, players) {
  if (!matches.length) return null;
  const shared = matches.filter(match => match.players.some(id => players.includes(id)));
  const count = matches.length;
  const running = count === 1 ? '1 other match is running' : `${count} other matches are running`;
  if (!shared.length) return running + '.';
  const ids = names(shared.flatMap(match => match.players.filter(id => players.includes(id))));
  if (shared.length !== count) return `${running}. ${shared.length} also use${shared.length === 1 ? 's' : ''} ${ids}. They share ${ids} usage limits.`;
  return `${running} and also use${count === 1 ? 's' : ''} ${ids}. They share ${ids} usage limits.`;
}

function activeSummary() {
  try {
    const matches = activeMatches();
    const players = names(matches.flatMap(match => match.players));
    return `Active matches: ${matches.length}${players ? ` (${players})` : ''}`;
  } catch {
    return 'Active matches: unavailable';
  }
}

const signals = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 };
const handlers = new Map();
const registrations = new Set();
// Releases that must also run on Ctrl-Break.
const breaks = new Set();
const releaseAll = () => { for (const release of registrations) release(); };

function listen(signal, code) {
  if (handlers.has(signal)) return;
  const hangup = require('./hangup');
  const handler = () => {
    // Let the CLI or connector finish its own child-process and ledger cleanup.
    if (signal === 'SIGHUP') hangup.closeTerminal();
    if (process.listenerCount(signal) === 1) hangup.exit(code);
  };
  handlers.set(signal, handler);
  process.prependListener(signal, handler);
}

function releaseOnExit(release, { ctrlBreak = false } = {}) {
  if (!handlers.size) {
    process.once('exit', releaseAll);
    for (const [signal, code] of Object.entries(signals)) {
      if (signal === 'SIGQUIT' && process.platform === 'win32') continue;
      listen(signal, code);
    }
  }
  if (ctrlBreak && process.platform === 'win32') {
    listen('SIGBREAK', 130);
    breaks.add(release);
  }
  registrations.add(release);
}

// Counts the releases that are done, so that only the removal asked for by the newest one runs.
let generation = 0;

function unlisten() {
  if (!breaks.size && handlers.has('SIGBREAK')) {
    process.off('SIGBREAK', handlers.get('SIGBREAK'));
    handlers.delete('SIGBREAK');
  }
  if (registrations.size) return;
  process.off('exit', releaseAll);
  for (const [signal, handler] of handlers) process.off(signal, handler);
  handlers.clear();
}

// The release has done its work. The handlers go with the last one that needs them, but not at once:
// a signal that arrived meanwhile is not delivered yet, and is lost if its listener goes first.
function forget(release) {
  registrations.delete(release);
  breaks.delete(release);
  const newest = ++generation;
  setImmediate(() => setImmediate(() => { if (newest === generation) unlisten(); }));
}

function registerMatch(players, repo, { noHistory = false } = {}) {
  const base = !noHistory && directory(homeBase(), { base: true });
  const dir = base ? directory(path.join(base, 'active'), { create: true })
    : directory(tempDirectory(), { create: true, temp: true });
  if (!dir) throw privateDirectoryError(new Error('The registry directory is missing.'));
  const stem = path.join(dir, `${process.pid}-${randomUUID()}`);
  const tmp = stem + '.tmp';
  const file = stem + '.json';
  const record = { pid: process.pid, started_at: new Date().toISOString(), ...bootMark(), mode: repo ? 'code' : 'chat',
    players: [...new Set(players)], ...(repo && { repo: fs.realpathSync(repo) }) };
  const release = () => {
    try { remove(file); }
    catch { return; } // Keep the exit handler so a transient failure can be retried.
    forget(release);
  };

  // Code matches publish and check one at a time, so two that start together cannot both refuse.
  // The lock sits in the temp registry, which matches with and without history share.
  let temp = base ? undefined : dir;
  let lock;
  const { lockSync, unlock } = require('./anthropic-budget');
  if (repo) {
    if (base) {
      try { temp = directory(tempDirectory(), { create: true, temp: true }) ?? undefined; }
      catch (error) { if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EROFS', 'ESPARPRIVATE'].includes(error.code)) throw error; }
    }
    lock = lockSync({ dir: temp ?? dir, lock: path.join(temp ?? dir, 'register.lock'), windows: true }, 30_000);
  }

  try {
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
    releaseOnExit(release);
    // Publish first so racing code matches cannot both miss each other.
    const others = readMatches(file, temp);
    if (repo && others.some(match => match.mode === 'code' && typeof match.repo === 'string' && sameRepo(record.repo, match.repo))) {
      throw new Error('Another code match is already working in this folder. Wait for it or use a separate clone.');
    }
    // For a player that changes after this: lists the match with the new ones and words the warning for them.
    const match = { release, warning: overlapWarning(others, players), update(next) {
      match.warning = overlapWarning(others, next);
      if (!registrations.has(release)) return;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ ...record, players: [...new Set(next)] }), { flag: 'wx', mode: 0o600 });
        require('./private-json').whenFree(() => fs.renameSync(tmp, file));
      } catch {
        // The match goes on. The record that stays still counts it.
        try { remove(tmp); } catch { /* a reader can clear it once the process exits */ }
      }
    } };
    return match;
  } catch (error) {
    release();
    try { remove(tmp); } catch { /* a reader can clear it once the process exits */ }
    throw error;
  } finally {
    if (lock) unlock(lock);
  }
}

module.exports = { releaseOnExit, forget, registerMatch, activeMatches, activeSummary, pidAlive, bootMark, predatesBoot };
