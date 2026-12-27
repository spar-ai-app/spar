'use strict';

const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { geminiEnv } = require('./run');

const invalidToken = message => Object.assign(new Error(message), { code: 'GEMINI_INVALID_TOKEN' });
const geminiTokenParts = ['.gemini', 'antigravity-cli', 'antigravity-oauth-token'];
const geminiUnifiedTokenName = 'antigravity-oauth-token-unified';
const geminiUnifiedSessionName = 'antigravity-oauth-token-unified-session';

const onWindows = () => process.platform === 'win32';

function geminiTokenName(home) {
  return fs.lstatSync(path.join(home, '.gemini', 'antigravity-cli', geminiUnifiedTokenName), { throwIfNoEntry: false })
    ? geminiUnifiedTokenName : geminiTokenParts.at(-1);
}
const identityOptions = () => ({ bigint: onWindows() });

function windowsAcl(entry, created = false, fresh = false, allowSandboxTraverse = false) {
  const before = fs.lstatSync(entry, { bigint: true });
  require('./players').privateWindowsAcl(entry, created, { fresh, trustedOwner: true, allowSandboxTraverse });
  const after = fs.lstatSync(entry, { bigint: true });
  if (!sameFile(before, after) || (!created && before.ctimeNs !== after.ctimeNs)) {
    throw invalidToken('Gemini token path changed during its Windows ACL check.');
  }
}

function geminiSignIn(home) {
  if (onWindows()) {
    const quote = value => "'" + value.replaceAll("'", "''") + "'";
    const script = "$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; Set-Location -LiteralPath " + quote(home) + '; ' +
      ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].map(name => '$env:' + name + '=' + quote(home)).join('; ') +
      "; Get-ChildItem Env: | Where-Object { $_.Name -match " +
      "'^(HOMEDRIVE|HOMEPATH|XDG_.*|GEMINI_CLI_HOME|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_API_KEY|GEMINI_API_KEY|" +
      "GOOGLE_OAUTH_ACCESS_TOKEN|GOOGLE_GEMINI_BASE_URL|AGY_ADC_AUTH|AGY_LLM_GATEWAY_.*)$' } | ForEach-Object { Remove-Item -LiteralPath ('Env:' + $_.Name) };" +
      " $env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'; agy -p 'Reply with the single word PONG.'";
    return 'powershell -NoProfile -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64');
  }
  let defaultHome;
  try { defaultHome = path.join(os.userInfo().homedir, '.spar', 'gemini-home'); }
  catch { /* An account without a system home needs an absolute path. */ }
  const quotedHome = "'" + home.replaceAll("'", "'\\''") + "'";
  return (home === defaultHome
    ? 'cd ~/.spar/gemini-home && env -i HOME="$HOME/.spar/gemini-home"'
    : 'cd ' + quotedHome + ' && env -i HOME=' + quotedHome) +
    ' AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 USER="$USER" LOGNAME="$USER" SHELL=/bin/zsh LANG=en_US.UTF-8 TMPDIR="$TMPDIR"' +
    ' PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" agy -p "Reply with the single word PONG."';
}

function validateGeminiToken(home, create) {
  const token = path.join(home, ...geminiTokenParts);
  const uid = onWindows() ? undefined : process.getuid();
  const directories = [home, path.join(home, '.gemini'), path.dirname(token)];
  for (const dir of directories) {
    let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    const created = !stat && create;
    if (created) {
      fs.mkdirSync(dir, { mode: 0o700 });
      stat = fs.lstatSync(dir);
    }
    if (!stat?.isDirectory()) throw new Error('Gemini token directory must be a real directory.');
    if (onWindows()) {
      windowsAcl(dir, created);
      continue;
    }
    if (stat.uid !== uid) throw new Error('Gemini token directory owner must be the current user.');
    if ((stat.mode & 0o7777) !== 0o700) throw new Error('Gemini token directory mode must be 0700.');
  }
  const resolvedToken = path.join(home, '.gemini', 'antigravity-cli', geminiTokenName(home));
  validateGeminiTokenFile(fs.lstatSync(resolvedToken, { throwIfNoEntry: false }), resolvedToken);
  return resolvedToken;
}

function validateGeminiTokenFile(file, entry) {
  if (!file) throw invalidToken('Gemini sign-in token is missing.');
  if (!file.isFile()) throw invalidToken('Gemini token must be a regular file, without a symlink.');
  if (onWindows()) {
    if (entry) {
      try { windowsAcl(entry, false, true); }
      catch { throw invalidToken('Gemini token file must have a private Windows ACL.'); }
    }
  } else {
    if (file.uid !== process.getuid()) throw invalidToken('Gemini token owner must be the current user.');
    if ((file.mode & 0o7777) !== 0o600) throw invalidToken('Gemini token mode must be 0600.');
  }
  if (file.nlink !== 1 && file.nlink !== 1n) throw invalidToken('Gemini token must have exactly one hard link.');
}

function geminiPrivateDirectory(dir, { created = false, sharedRead = false, sandboxParent = false } = {}) {
  const stat = fs.lstatSync(dir, identityOptions());
  if (!stat.isDirectory() || (!onWindows() &&
      (stat.uid !== process.getuid() || (sharedRead ? stat.mode & 0o022 : (stat.mode & 0o7777) !== 0o700)))) {
    throw invalidToken('Gemini token directory must be private and owned by the current user.');
  }
  if (onWindows()) {
    try { windowsAcl(dir, created, false, sandboxParent); }
    catch { throw invalidToken('Gemini token directory must have a private Windows ACL.'); }
  }
  return stat;
}

function geminiScratch() {
  const parent = os.tmpdir();
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    const owner = /^spar-connector-gemini-([1-9][0-9]{0,9})-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (!owner || !entry.isDirectory() || Number(owner[1]) > 0x7fffffff) continue;
    const root = path.join(parent, entry.name);
    try {
      geminiPrivateDirectory(root, { sandboxParent: true });
      process.kill(Number(owner[1]), 0);
    } catch (error) {
      if (error.code === 'ESRCH') fs.rmSync(root, { recursive: true, force: true });
    }
  }
  const root = fs.mkdtempSync(path.join(parent, 'spar-connector-gemini-' + process.pid + '-'));
  if (onWindows()) {
    try { geminiPrivateDirectory(root, { created: true }); }
    catch (error) {
      fs.rmSync(root, { recursive: true, force: true });
      throw error;
    }
  }
  return root;
}

function geminiDataDir(create = true) {
  const base = path.resolve(os.homedir(), '.spar');
  const created = create && fs.mkdirSync(base, { recursive: true, mode: 0o700 }) !== undefined;
  try { geminiPrivateDirectory(base, { created, sharedRead: true, sandboxParent: true }); }
  catch (error) {
    if (error.code !== 'GEMINI_INVALID_TOKEN') throw error;
    throw new Error('Gemini requires a real spar data directory owned by the current user and writable only by its owner.');
  }
  return base;
}

function geminiToken(home = path.join(geminiDataDir(), 'gemini-home'), signIn = geminiSignIn(home)) {
  try { return validateGeminiToken(home, true); }
  catch (error) {
    throw new Error(error.message + '\nRun this one-time sign-in command:\n' + signIn);
  }
}

function hasValidGeminiToken() {
  try {
    validateGeminiToken(path.join(geminiDataDir(false), 'gemini-home'), false);
    return true;
  } catch { return false; }
}

function savedGeminiToken() {
  try {
    const base = path.join(os.homedir(), '.spar');
    const home = path.join(base, 'gemini-home');
    const inner = path.join(home, '.gemini', 'antigravity-cli');
    for (const entry of [base, home, path.join(home, '.gemini'), inner]) {
      const stat = fs.lstatSync(entry);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    }
    const token = fs.lstatSync(path.join(inner, geminiTokenName(home)));
    return token.isFile() && !token.isSymbolicLink() && token.nlink === 1 && token.size > 0;
  } catch {
    return false;
  }
}

// spar's own token, which connector runs use. It is separate from the sign-in agy keeps for terminal matches.
const geminiConnectorSignIn = ({ quick = false } = {}) => {
  // A listing starts no program, so quick on Windows checks saved files only.
  if (quick && onWindows()) {
    return savedGeminiToken()
      ? 'connector runs: sign-in saved, checked when a run starts'
      : 'connector runs: not signed in (run spar runs probe gemini)';
  }
  return 'connector runs: ' +
    (hasValidGeminiToken() ? 'signed in' : 'not signed in (run spar runs probe gemini)');
};

// Only older versions leave empty locks. A recovery folder can also be empty before its owner registers.
const ownerlessMs = 30 * 60_000;
const recoveryMs = 60_000;

function lockGeminiFile(base, fileName, operation = 'token refresh') {
  const lock = path.join(base, fileName);
  const recovery = lock + '.recovering';
  const busy = file => Object.assign(new Error('Another Gemini ' + operation + ' may be running. Check the lock at ' + file),
    { code: 'GEMINI_LOCK_BUSY' });
  const unlink = () => {
    try { fs.unlinkSync(lock); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  // The lock appears at once with its owner in it. A creator that is suspended before the link holds nothing,
  // and finds the lock taken if another process was faster.
  const open = () => {
    const pending = lock + '.new-' + randomUUID();
    let linking = false;
    try {
      fs.writeFileSync(pending, process.pid + ' ' + os.hostname() + '\n', { flag: 'wx', mode: 0o600 });
      linking = true;
      fs.linkSync(pending, lock);
    } catch (error) {
      if (linking && ['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code))error.message += ' The folder ' + base + ' must be on a file system with hard links.';
      throw error;
    } finally {
      try { fs.rmSync(pending, { force: true }); } catch { /* a leftover pending file blocks nobody */ }
    }
    try { return fs.openSync(lock, 'r'); }
    catch (error) { unlink(); throw error; }
  };
  let fd;
  const release = () => {
    try {
      const held = fs.fstatSync(fd, identityOptions());
      const current = fs.lstatSync(lock, { ...identityOptions(), throwIfNoEntry: false });
      if (current && sameFile(current, held)) unlink();
    } finally { fs.closeSync(fd); }
  };
  try {
    fd = open();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Serialize stale-lock removal. Fresh callers still acquire the lock exclusively.
    const hostId = createHash('sha256').update(os.hostname()).digest('hex');
    const inspect = () => fs.lstatSync(recovery, { ...identityOptions(), throwIfNoEntry: false });
    const left = inspect();
    if (left?.isDirectory() && Date.now() - Number(left.mtimeMs) > recoveryMs) {
      // A unique marker keeps rmdir from removing a live recovery, even after a long pause.
      try {
        const current = inspect();
        if (!current || !sameFile(current, left) || modifiedTime(current) !== modifiedTime(left)) throw busy(recovery);
        for (const entry of fs.readdirSync(recovery)) {
          const match = /^([1-9][0-9]{0,9})-([a-f0-9]{64})-[a-f0-9-]{36}$/.exec(entry);
          if (!match || match[2] !== hostId || Number(match[1]) > 0x7fffffff) throw busy(recovery);
          try { process.kill(Number(match[1]), 0); }
          catch (failure) {
            if (failure.code !== 'ESRCH') throw busy(recovery);
            fs.rmdirSync(path.join(recovery, entry));
            continue;
          }
          throw busy(recovery);
        }
        fs.rmdirSync(recovery);
      } catch { throw busy(recovery); }
    }
    try { fs.mkdirSync(recovery, { mode: 0o700 }); }
    catch (failure) { throw failure.code === 'EEXIST' ? busy(recovery) : failure; }
    const mine = inspect();
    if (!mine) throw busy(recovery);
    const recovering = () => {
      const now = inspect();
      return Boolean(now && sameFile(now, mine));
    };
    if (onWindows()) geminiPrivateDirectory(recovery, { created: true });
    const marker = path.join(recovery, process.pid + '-' + hostId + '-' + randomUUID());
    try { fs.mkdirSync(marker, { mode: 0o700 }); }
    catch (failure) { throw failure.code === 'ENOENT' ? busy(recovery) : failure; }
    try {
      if (!recovering() || fs.readdirSync(recovery).length !== 1) throw busy(recovery);
      const prior = fs.lstatSync(lock, { ...identityOptions(), throwIfNoEntry: false });
      if (prior) {
        if (!prior.isFile()) throw busy(lock);
        let owner;
        let readFd;
        try {
          readFd = fs.openSync(lock, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          const opened = fs.fstatSync(readFd, identityOptions());
          if (!opened.isFile() || modifiedTime(opened) !== modifiedTime(prior) ||
              !sameFile(opened, prior)) throw busy(lock);
          owner = fs.readFileSync(readFd, 'utf8').trim().split(' ');
        } catch (failure) {
          if (failure.code === 'ELOOP') throw busy(lock);
          if (failure.code !== 'ENOENT') throw failure;
        } finally {
          if (readFd !== undefined) fs.closeSync(readFd);
        }
        if (owner) {
          const remove = () => {
            // Another process may have taken this recovery over while this one was suspended.
            if (!recovering()) throw busy(recovery);
            const current = fs.lstatSync(lock, { ...identityOptions(), throwIfNoEntry: false });
            // A file system can give a new lock the number of a deleted one, so compare the time as well.
            if (current && sameFile(current, prior) && modifiedTime(current) === modifiedTime(prior)) unlink();
          };
          // An empty lock comes from an older version of spar. An old one was left by a killed creator.
          const [pid, host] = owner;
          if (!pid && Date.now() - Number(prior.mtimeMs) > ownerlessMs) remove();
          else if (owner.length !== 2 || !/^[1-9][0-9]{0,9}$/.test(pid) || Number(pid) > 0x7fffffff || host !== os.hostname()) throw busy(lock);
          else {
            let dead = false;
            try { process.kill(Number(pid), 0); }
            catch (failure) {
              if (failure.code !== 'ESRCH') throw busy(lock);
              dead = true;
            }
            if (dead) remove();
          }
        }
      }
      try { fd = open(); } catch (failure) { throw failure.code === 'EEXIST' ? busy(lock) : failure; }
    } finally {
      try {
        fs.rmdirSync(marker);
        if (recovering()) fs.rmdirSync(recovery);
      } catch (failure) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(failure.code)) {
          // The caller gets no release function, so a lock taken above is given back here.
          if (fd !== undefined) release();
          throw failure;
        }
      }
    }
  }
  return release;
}

const tokenLimit = 64 * 1024;
const maxTokenLifetime = 2 * 60 * 60_000;
const tokenDecoder = new TextDecoder('utf-8', { fatal: true });
const sameFile = (first, second) => first.dev === second.dev && first.ino === second.ino;
const changeTime = stat => stat.ctimeNs ?? stat.ctimeMs;
const modifiedTime = stat => stat.mtimeNs ?? stat.mtimeMs;

function openTokenDirectories(home, action, root, tokenName = geminiTokenParts.at(-1)) {
  const file = path.join(home, '.gemini', 'antigravity-cli', tokenName);
  const dirs = [home, path.join(home, '.gemini'), path.dirname(file)];
  if (root !== undefined) {
    if (path.dirname(home) !== root) throw invalidToken('Invalid Gemini scratch home.');
    dirs.unshift(root);
  }
  const inspect = (dir, index) => geminiPrivateDirectory(dir, index === 0 && root !== undefined ? { sandboxParent: true } : {});
  const stats = dirs.map(inspect);
  const check = () => {
    if (dirs.some((dir, index) => !sameFile(inspect(dir, index), stats[index]))) {
      throw invalidToken('Gemini token directory changed.');
    }
  };
  // Node cannot open Windows directory handles. Recheck each private path and file identity.
  if (onWindows()) {
    check();
    return action(file, undefined, check);
  }
  const descriptors = [];
  try {
    for (const [index, dir] of dirs.entries()) {
      const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      descriptors.push(fd);
      if (!sameFile(fs.fstatSync(fd), stats[index])) throw invalidToken('Gemini token directory changed.');
    }
    check();
    return action(file, descriptors.at(-1), check);
  } finally {
    for (const fd of descriptors) fs.closeSync(fd);
  }
}

function readToken(file, checkDirectories, limit = tokenLimit) {
  const before = fs.lstatSync(file, identityOptions());
  validateGeminiTokenFile(before, file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    checkDirectories();
    const stat = fs.fstatSync(fd, identityOptions());
    validateGeminiTokenFile(stat);
    if (!sameFile(before, stat) || stat.size > limit) throw invalidToken('Invalid Gemini token file.');
    const size = Number(stat.size);
    const buffer = Buffer.alloc(size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fs.fstatSync(fd, identityOptions());
    validateGeminiTokenFile(after);
    checkDirectories();
    const current = fs.lstatSync(file, identityOptions());
    validateGeminiTokenFile(current, file);
    if (length !== size || !sameFile(stat, after) || changeTime(after) !== changeTime(stat) ||
        !sameFile(stat, current) || changeTime(current) !== changeTime(stat)) {
      throw invalidToken('Gemini token file changed.');
    }
    const bytes = buffer.subarray(0, length);
    return { bytes, stat, digest: createHash('sha256').update(bytes).digest('hex') };
  } finally { fs.closeSync(fd); }
}

function tokenExpiry(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  const date = value.slice(0, 10);
  const midnight = new Date(date);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) return NaN;
  return Date.parse(value);
}

function tokenIdentity(bytes) {
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;
  try {
    const data = JSON.parse(tokenDecoder.decode(bytes));
    if (record(data) && nonEmpty(data.auth_method) && nonEmpty(data.id_token_email) && record(data.token)) {
      const token = data.token;
      if (nonEmpty(token.access_token) && nonEmpty(token.refresh_token)) {
        return { data, method: data.auth_method, email: data.id_token_email, refresh: token.refresh_token,
          expiry: token.expiry === undefined ? undefined : tokenExpiry(token.expiry) };
      }
    }
  } catch { /* Parser errors can include parts of the input. */ }
  throw invalidToken('Invalid Gemini sign-in file.');
}

const checkedTokenFields = ['auth_method', 'id_token_email', 'token', 'access_token', 'refresh_token', 'expiry'];
const checkedTokenFieldPattern = new RegExp('^(?:' + checkedTokenFields.join('|') + ')$', 'iu');

function hasCaseVariant(record) {
  return Object.keys(record).some(key => checkedTokenFieldPattern.test(key) && !checkedTokenFields.includes(key));
}

// With no tools agy takes no settings from the caller's environment: none of these names is one spar sets.
function dropGeminiSettings(env) {
  for (const name of Object.keys(env)) if (/^(?:GEMINI|ANTIGRAVITY|XDG)_/i.test(name)) delete env[name];
}

function geminiConnectorHome(home, { noTools = false } = {}) {
  const tokenHome = path.join(geminiDataDir(), 'gemini-home');
  const signIn = geminiSignIn(tokenHome);
  const token = geminiToken(tokenHome, signIn);
  let saved;
  try {
    saved = openTokenDirectories(tokenHome, (file, fd, check) => readToken(file, check, Infinity), undefined, path.basename(token));
  } catch {
    throw new Error('Invalid Gemini sign-in file. Run this one-time sign-in command:\n' + signIn);
  }
  const scratch = path.join(home, '.gemini', 'antigravity-cli', path.basename(token));
  const layout = [[home, '.gemini'], [path.join(home, '.gemini'), 'antigravity-cli'], [path.dirname(scratch), path.basename(scratch)]];
  if (onWindows()) geminiPrivateDirectory(path.dirname(home));
  for (const [dir] of layout) {
    fs.mkdirSync(dir, { mode: 0o700 });
    if (onWindows()) geminiPrivateDirectory(dir, { created: true });
  }
  let sessionCompanion = false;
  if (path.basename(token) === geminiUnifiedTokenName) {
    const companion = path.join(path.dirname(token), geminiUnifiedSessionName);
    const stat = fs.lstatSync(companion, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.size !== 0) {
        throw new Error('Invalid Gemini sign-in file. Run this one-time sign-in command:\n' + signIn);
      }
      sessionCompanion = true;
    }
  }
  fs.writeFileSync(scratch, saved.bytes, { flag: 'wx', mode: 0o600 });
  if (sessionCompanion) {
    fs.writeFileSync(path.join(path.dirname(scratch), geminiUnifiedSessionName), '', { flag: 'wx', mode: 0o600 });
  }
  const copy = readGeminiCopy(path.dirname(home), home, Infinity, path.basename(token));
  const sorted = names => [...names].sort();
  const layoutOk = layout.every(([dir, name], index) => {
    if (index < 2) return fs.readdirSync(dir).join('/') === name;
    const expected = sessionCompanion ? [name, geminiUnifiedSessionName] : [name];
    return JSON.stringify(sorted(fs.readdirSync(dir))) === JSON.stringify(sorted(expected));
  });
  if (!layoutOk || copy.digest !== saved.digest) {
    throw new Error('Unexpected contents in the Gemini fixture HOME.');
  }
  const env = geminiEnv(true);
  if (noTools) dropGeminiSettings(env);
  const windows = onWindows();
  for (const name of Object.keys(env)) {
    if (windows && /^(?:APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|ALLUSERSPROFILE|PROGRAMDATA|PUBLIC|ONEDRIVE.*|TEMP|TMP|TMPDIR)$/i.test(name)) delete env[name];
    if (/^(?:XDG_.*|HOME|USERPROFILE|AGY_CLI_FORCE_FILE_TOKEN_STORAGE)$/i.test(name)) delete env[name];
  }
  Object.assign(env, { HOME: home, USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' });
  if (windows) {
    const temp = path.join(home, 'tmp');
    fs.mkdirSync(temp, { mode: 0o700 });
    geminiPrivateDirectory(temp, { created: true });
    const root = path.parse(home).root;
    // Replace case variants above and supply every profile variable libuv would restore.
    Object.assign(env, {
      HOMEDRIVE: root.slice(0, -1), HOMEPATH: home.slice(root.length - 1),
      APPDATA: home, LOCALAPPDATA: home, TEMP: temp, TMP: temp, TMPDIR: temp
    });
  }
  return {
    env,
    tokenHome, token, signIn, size: saved.bytes.length, digest: saved.digest, mtime: modifiedTime(saved.stat), scratchStat: copy.stat
  };
}

function readGeminiCopy(root, home, limit, tokenName = geminiTokenParts.at(-1)) {
  return openTokenDirectories(home, (file, fd, check) => readToken(file, check, limit), root, tokenName);
}

function geminiCopyChanged(root, home, snapshot, { replacementCounts = false } = {}) {
  try {
    const copy = readGeminiCopy(root, home, Math.max(tokenLimit, snapshot.size), path.basename(snapshot.token));
    return copy.digest !== snapshot.digest || (replacementCounts && !sameFile(copy.stat, snapshot.scratchStat));
  } catch (error) {
    if (invalidCopy(error)) return true;
    logGeminiTokenIssue('scratch_io');
    return replacementCounts;
  }
}

function invalidCopy(error) {
  return ['GEMINI_INVALID_TOKEN', 'ELOOP', 'ENOTDIR', 'ENOENT'].includes(error.code);
}

function logGeminiTokenIssue(reason) {
  console.error('spar could not check or save the Gemini sign-in (' + reason + ').');
}

async function withRefreshLock(tokenHome, signal, keep, tokenName = geminiTokenParts.at(-1)) {
  const until = performance.now() + 2000;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return openTokenDirectories(tokenHome, (file, directory, check) => {
        let release;
        try { release = lockGeminiFile(path.dirname(file), '.token-refresh.lock'); }
        catch (error) {
          if (error.code === 'GEMINI_LOCK_BUSY') throw error;
          return 'lock_io';
        }
        try {
          check();
          return keep(file, directory, check);
        } finally { release(); }
      }, undefined, tokenName);
    } catch (error) {
      if (error.code !== 'GEMINI_LOCK_BUSY') throw error;
      const remaining = until - performance.now();
      if (remaining <= 0) return 'busy';
      await delay(Math.min(50, remaining), undefined, { signal });
    }
  }
}

async function keepGeminiToken(root, home, snapshot, leaseHeld = () => false, signal) {
  const { tokenHome, token } = snapshot;
  if (!path.isAbsolute(tokenHome) || tokenHome !== path.resolve(tokenHome) ||
      (token !== path.join(tokenHome, '.gemini', 'antigravity-cli', geminiTokenParts.at(-1)) &&
       token !== path.join(tokenHome, '.gemini', 'antigravity-cli', geminiUnifiedTokenName))) return 'destination_mismatch';
  if (geminiTokenName(tokenHome) !== path.basename(token)) return 'stale';
  let source, next;
  try {
    source = readGeminiCopy(root, home, Math.max(tokenLimit, snapshot.size), path.basename(token));
    if (source.digest === snapshot.digest) return 'unchanged';
    if (source.bytes.length > tokenLimit) return 'rejected';
    next = tokenIdentity(source.bytes);
    if (hasCaseVariant(next.data) || hasCaseVariant(next.data.token)) return 'rejected';
    const now = Date.now();
    if (next.expiry !== undefined && !(next.expiry > now && next.expiry <= now + maxTokenLifetime)) return 'rejected';
  } catch (error) { return invalidCopy(error) ? 'rejected' : 'scratch_io'; }

  const dir = path.dirname(token);
  try {
    return await withRefreshLock(tokenHome, signal, (file, directory, check) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.refresh-') && !entry.isDirectory()) fs.unlinkSync(path.join(dir, entry.name));
      }
      const saved = readToken(file, check, Math.max(tokenLimit, snapshot.size));
      if (saved.digest !== snapshot.digest) return 'stale';
      if (!leaseHeld()) {
        if (Math.floor(Number(source.stat.mtimeMs)) > Date.now()) return 'rejected';
        if (modifiedTime(saved.stat) > snapshot.mtime || modifiedTime(source.stat) < snapshot.mtime) return 'stale';
      }
      if (next.expiry !== undefined && next.expiry <= Date.now()) return 'rejected';
      const identity = tokenIdentity(saved.bytes);
      if (identity.expiry !== undefined && next.expiry === undefined) return 'rejected';
      // A later file write can still contain an older token. Ignore implausible saved expiries.
      if (identity.expiry <= Date.now() + maxTokenLifetime && next.expiry <= identity.expiry) return 'rejected';
      if (next.method !== identity.method || next.email !== identity.email || next.refresh !== identity.refresh) return 'rejected';

      const temporary = path.join(dir, '.refresh-' + randomUUID());
      const output = fs.openSync(temporary, 'wx', 0o600);
      try {
        try {
          if (!onWindows()) fs.fchmodSync(output, 0o600);
          fs.writeFileSync(output, JSON.stringify(next.data));
          fs.fsyncSync(output);
        } finally { fs.closeSync(output); }
        if (onWindows()) windowsAcl(temporary, false, true);
        check();
        const current = fs.lstatSync(file, identityOptions());
        validateGeminiTokenFile(current, file);
        if (!sameFile(current, saved.stat) || changeTime(current) !== changeTime(saved.stat)) return 'stale';
        fs.renameSync(temporary, file);
        try { if (!onWindows()) fs.fsyncSync(directory); }
        catch (error) {
          if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
        }
        return 'updated';
      } finally { fs.rmSync(temporary, { force: true }); }
    }, path.basename(token));
  } catch (error) {
    signal?.throwIfAborted();
    return invalidCopy(error) ? 'saved_unavailable' : 'save_io';
  }
}

module.exports = { dropGeminiSettings, geminiPrivateDirectory, geminiScratch, geminiCopyChanged, logGeminiTokenIssue, geminiConnectorHome, keepGeminiToken, lockGeminiFile, geminiDataDir, geminiSignIn, geminiToken, geminiTokenParts, hasValidGeminiToken, geminiConnectorSignIn };
