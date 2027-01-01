'use strict';

// spar-app's background chat sync (websync) pauses an account when a site asks it to sign in again, and
// records that in ~/.spar/websync-state.json. This module reads that file and turns it into plain notices
// for the owner: on every connector reply, in the terminal and as a desktop notification.
//
// Token, cookie and session fields are never copied. Only short plain words from paused_reason
// can be shown when the pause code is unknown.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { clockText } = require('./reset-time');

const maxStateBytes = 8 * 1024 * 1024; // Handled attachment ids grow the state file past 256 KiB.
const staleMs = 3 * 60 * 60 * 1000;
const stateName = 'websync-state.json';
const maxFailures = 12;
const notifiedName = 'websync-notified.json';
const safeLabel = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._@+-]{0,63}$/u;
const safeProvider = /^[a-z][a-z0-9-]{0,31}$/;
const providers = {
  chatgpt: { name: 'ChatGPT', site: 'chatgpt.com' },
  claude: { name: 'Claude', site: 'claude.ai' },
  gemini: { name: 'Gemini', site: 'gemini.google.com' },
};
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const sparDir = (home = os.homedir()) => path.join(home, '.spar');
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

// Reads a small private JSON file under ~/.spar. Returns null when it is missing, too large, not a regular
// file, readable by others, owned by someone else, a symlink out of ~/.spar, or not valid JSON.
function readPrivateJson(file, home = os.homedir(), cap = maxStateBytes) {
  let fd;
  try {
    if (!fs.lstatSync(sparDir(home)).isDirectory()) return null;
    const root = fs.realpathSync(sparDir(home));
    const real = fs.realpathSync(file);
    if (!inside(root, real)) return null;
    if (!fs.lstatSync(real).isFile()) return null;
    if (process.platform === 'win32') require('./players').privateWindowsAcl(real, false, { trustedOwner: true });
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > cap) return null;
    if (process.platform !== 'win32') {
      if ((stat.mode & 0o077) !== 0) return null;
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    }
    const buffer = Buffer.alloc(Math.min(stat.size, cap) + 1);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (read > cap) return null;
    return JSON.parse(buffer.subarray(0, read).toString('utf8'));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

function time(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value < 1e12 ? value * 1000 : value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === 'string' && value.length <= 64) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return null;
}

function pauseDetails(entry) {
  const raw = entry.paused_code;
  const code = typeof raw === 'string' ? raw.toUpperCase() : raw;
  if (code === 429 || ['429', 'HTTP_429', 'RATE_LIMITED'].includes(code)) {
    return { limited: true, autoResume: entry.auto_resume === true || !!time(entry.resume_at) || !!time(entry.paused_until) };
  }
  if (code === 401 || code === 403 || ['401', '403', 'HTTP_401', 'HTTP_403', 'CHALLENGE',
    'SIGNIN_CHALLENGE', 'SIGN_IN_CHALLENGE', 'LOGIN_CHALLENGE', 'AUTH_CHALLENGE'].includes(code)) {
    return { signIn: true };
  }
  const phrase = entry.paused_reason;
  // Restrict the label allowlist further for free text. Reject identifiers, addresses and punctuation.
  return { phrase: typeof phrase === 'string' && safeLabel.test(phrase) && /^\p{L}+(?: \p{L}+)+$/u.test(phrase)
    && !/\b(?:authorization|bearer|cookies?|tokens?|password|secret|api key)\b/i.test(phrase)
    ? phrase : 'it needs your attention' };
}

// The whitelisted account fields, checked. Everything else in the file is dropped here.
function accounts({ home = os.homedir() } = {}) {
  const state = readPrivateJson(path.join(sparDir(home), stateName), home);
  if (!state || typeof state !== 'object' || !Array.isArray(state.accounts)) return null;
  return state.accounts.flatMap(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const provider = typeof entry.provider === 'string' && safeProvider.test(entry.provider) ? entry.provider : null;
    if (!provider) return [];
    const label = typeof entry.label === 'string' && safeLabel.test(entry.label) ? entry.label : null;
    const identity = typeof entry.label === 'string' ? entry.label : null;
    return [{ provider, label, identity, enabled: entry.enabled === true, paused: entry.paused === true,
      ...pauseDetails(entry), paused_at: time(entry.paused_at), last_run_at: time(entry.last_run_at) }];
  });
}

function day(date, now) {
  return `${date.getDate()} ${months[date.getMonth()]}${date.getFullYear() === now.getFullYear() ? '' : ' ' + date.getFullYear()}`;
}
const providerInfo = provider => providers[provider] ?? { name: provider, site: 'the site' };
const shown = account => account.label ?? `A ${providerInfo(account.provider).name} account`;

function pausedNotice(account, now = new Date()) {
  const since = account.paused_at ? ` since ${day(account.paused_at, now)}` : '';
  const prefix = `${shown(account)} chat sync paused${since}`;
  const label = account.label ? ` "${account.label}"` : '';
  if (account.limited) {
    const hint = account.autoResume || !label ? '' : ` Run spar sync resume${label} to resume.`;
    return `${prefix} (rate limited; it resumes on its own).${hint}`;
  }
  const reason = account.signIn ? `${providerInfo(account.provider).site} asked to sign in again` : account.phrase;
  return `${prefix} (${reason}). Run spar sync signin ${account.provider}${label} to resume.`;
}

// Notices for enabled accounts: paused ones, and ones whose last run is more than 3 hours old. Connector
// replies keep at most limit notices (paused ones first), so a reply already paged to the remote size limit
// still fits; the last one then says how many more there are. The terminal shows them all.
function websyncNotices({ home = os.homedir(), now = new Date(), limit = 3 } = {}) {
  const paused = [];
  let failures;
  const stale = [];
  const seen = new Set();
  const add = (list, account, text) => { if (account.identity !== null) { const key = JSON.stringify([account.provider, account.identity, text]); if (seen.has(key)) return; seen.add(key); } list.push(text); };
  for (const account of accounts({ home }) ?? []) {
    if (!account.enabled) continue;
    if (account.paused) {
      failures ??= readPrivateJson(path.join(sparDir(home), notifiedName), home, maxStateBytes * 2)?.failures ?? {};
      const note = failures[pauseKey(account)] === maxFailures ? ' (notification could not be shown; see spar doctor)' : '';
      add(paused, account, pausedNotice(account, now) + note);
    } else if (account.last_run_at && now - account.last_run_at > staleMs) {
      add(stale, account, `${shown(account)} chat sync has not run since ${clockText(account.last_run_at.getTime(), { now })}.`);
    }
  }
  const notices = [...paused, ...stale];
  return limitNotices(notices, limit);
}

function limitNotices(notices, limit) {
  if (limit <= 0) return [];
  if (notices.length <= limit) return notices;
  const more = notices.length - (limit - 1);
  return [...notices.slice(0, limit - 1), `${more} more chat sync accounts need attention. Run spar doctor to see them.`];
}

// Adds the notices to a connector reply's notices field. Nothing changes when there are none.
// budget is the caller's character budget (spar_resume_context). On the remote bridge the reply must also
// stay within the byte limit main uses for run waits (fitsWait in lib/hub/run-status.js), so the notices
// can never turn a reply that fits into "Response too large".
function withNotices(result, notices, budget = Infinity, remote = false) {
  if (!notices.length || !result || typeof result !== 'object' || Array.isArray(result)) return result;
  const existing = Array.isArray(result.notices) ? result.notices : [];
  if (existing.some(line => /^\d+ more chat sync accounts need attention\. /.test(line))) return result;
  const added = notices.filter(notice => !existing.includes(notice));
  const serialized = JSON.stringify(result);
  const fitsRemote = remote ? require('./hub/run-status').fitsWait : () => true;
  // MCP serializes at most 100 array entries.
  let count = Math.min(100 - existing.length, added.length);
  while (count > 0) {
    const extra = limitNotices(added, count);
    const field = JSON.stringify({ notices: extra });
    const candidate = { ...result, notices: [...existing, ...extra] };
    if (serialized.length + field.length <= budget && fitsRemote(candidate)) return candidate;
    count--;
  }
  return result;
}

const pauseKey = account => createHash('sha256')
  .update(JSON.stringify([account.provider, account.identity, account.paused_at?.toISOString() ?? null])).digest('hex');

// The desktop notifier. The script text is fixed. The message goes in as a separate argument (macOS) or an
// environment variable (Windows), never into a shell or into the script, and spawn never uses a shell.
const title = 'spar chat sync';
const macScript = ['-e', 'on run argv', '-e', `display notification (item 1 of argv) with title "${title}"`, '-e', 'end run'];
const windowsScript = [
  '$ErrorActionPreference = "Stop"',
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
  '$text = [Security.SecurityElement]::Escape($env:SPAR_NOTICE_TEXT)',
  `$xml = New-Object Windows.Data.Xml.Dom.XmlDocument`,
  `$xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>${title}</text><text>$text</text></binding></visual></toast>")`,
  '$app = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))',
].join('; ');

function desktopNotifier({ platform = process.platform, spawn = spawnSync, env = process.env } = {}) {
  if (platform === 'darwin') {
    return text => {
      const result = spawn('/usr/bin/osascript', [...macScript, text], { shell: false, stdio: 'ignore', timeout: 15000 });
      return !result.error && result.status === 0;
    };
  }
  if (platform === 'win32' && typeof env.SystemRoot === 'string' && /^[A-Za-z]:[\\/]/.test(env.SystemRoot)) {
    const exe = path.win32.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return text => {
      const result = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', windowsScript],
        { shell: false, windowsHide: true, stdio: 'ignore', timeout: 30000, env: { SystemRoot: env.SystemRoot, SPAR_NOTICE_TEXT: text } });
      return !result.error && result.status === 0;
    };
  }
  return null;
}

// spar sync notify: one notification per newly paused account per pause. What was shown is kept as hashes in a
// private file, so the next pause of the same account (a new paused_at) is shown again.
function notify({ home = os.homedir(), now = new Date(), notifier = desktopNotifier(), print = line => console.log(require('./clean').clean(line)) } = {}) {
  const file = path.join(sparDir(home), notifiedName);
  if (!fs.existsSync(path.join(sparDir(home), stateName)) || !fs.lstatSync(sparDir(home)).isDirectory()) return 0;
  if (process.platform === 'win32') require('./players').privateWindowsStorage(sparDir(home));
  const { lockSync, unlock } = require('./anthropic-budget');
  let lock;
  try {
    lock = lockSync({ dir: sparDir(home), lock: file + '.lock', windows: true }, 0);
  } catch (error) {
    if (fs.existsSync(file + '.lock')) return 0;
    throw error;
  }
  try {
    return notifyLocked({ home, now, notifier, print, file, lock });
  } finally { unlock(lock); }
}

function notifyLocked({ home, now, notifier, print, file, lock }) {
  const entries = accounts({ home });
  if (!entries) return 0;
  const paused = entries.filter(account => account.enabled && account.paused);
  const current = new Set(paused.map(pauseKey));
  const stored = fs.existsSync(file) ? readPrivateJson(file, home, maxStateBytes * 2) : { keys: [] };
  const seen = new Set(Array.isArray(stored?.keys) ? stored.keys.filter(key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)) : []);
  const failures = {};
  let shownCount = 0;
  for (const account of paused) {
    const key = pauseKey(account);
    if (seen.has(key) || failures[key]) continue;
    const previous = stored?.failures?.[key];
    const count = Number.isInteger(previous) && previous > 0 && previous <= maxFailures ? previous : 0;
    if (count === maxFailures) {
      failures[key] = count;
      continue;
    }
    const text = pausedNotice(account, now);
    if (!notifier) print(text);
    else {
      let delivered;
      try { delivered = notifier(text); } catch { delivered = false; }
      if (!delivered) {
        failures[key] = count + 1;
        continue;
      }
    }
    seen.add(key);
    shownCount++;
  }
  // Only pauses that are still current are kept, so the file stays small.
  const keys = [...seen].filter(key => current.has(key)).sort();
  const before = Array.isArray(stored?.keys) ? [...stored.keys].sort() : null;
  if (shownCount || JSON.stringify(before) !== JSON.stringify(keys) ||
      JSON.stringify(stored?.failures ?? {}) !== JSON.stringify(failures)) {
    const temp = path.join(lock, notifiedName);
    fs.writeFileSync(temp, JSON.stringify({ version: 1, keys, failures }) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  }
  return shownCount;
}

// spar-app's sign-in helper. Provider and label are checked against the state file and passed as arguments.
function sparAppDir(env = process.env, home = os.homedir()) {
  return env.SPAR_APP_DIR || path.join(home, '.local', 'share', 'spar-app');
}

function electronPath(dir, platform = process.platform) {
  return platform === 'win32'
    ? path.join(dir, 'node_modules', 'electron', 'dist', 'electron.exe')
    : path.join(dir, 'node_modules', '.bin', 'electron');
}

const syncHelp = 'Usage: spar sync notify\n' +
  '       spar sync signin <provider> [<label>]\n' +
  '       spar sync resume <label>';

function quoteShown(value) {
  return /^[A-Za-z0-9._/@+:-]+$/.test(value) ? value : `"${value}"`;
}

// spar-app hides what its own spar commands print. A locked hub is waited for here, where the lock can be named.
function waitForHub(dir) {
  if (!fs.existsSync(path.join(dir, 'spar.db'))) return;
  const { openHub, whenUnlocked } = require('./hub/store');
  whenUnlocked(() => {
    const db = openHub(dir);
    try { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); }
    finally { db.close(); }
  }, undefined, dir);
}

function runSync(argv, { home = os.homedir(), env = process.env, spawn = spawnSync, print = line => console.log(require('./clean').clean(line)), notifier, platform = process.platform } = {}) {
  const [action, ...rest] = argv;
  if (action === 'notify' && !rest.length) {
    notify({ home, print, ...(notifier !== undefined && { notifier }) });
    return 0;
  }
  if (action === 'help' || action === '--help' || action === '-h' || action === undefined) {
    print(syncHelp);
    return action === undefined ? 2 : 0;
  }
  if (action !== 'signin' && action !== 'resume') throw new Error(syncHelp);
  const known = accounts({ home }) ?? [];
  let account;
  if (action === 'signin') {
    const [provider, label, ...extra] = rest;
    if (extra.length || typeof provider !== 'string') throw new Error(syncHelp);
    const matches = known.filter(entry => entry.provider === provider && (label === undefined ? true : entry.label === label));
    const pausedMatches = matches.filter(entry => entry.paused);
    account = label !== undefined ? matches[0] : matches.length === 1 ? matches[0] : pausedMatches.length === 1 ? pausedMatches[0] : undefined;
    if (!account) {
      const names = known.filter(entry => entry.provider === provider && entry.label).map(entry => `"${entry.label}"`);
      throw new Error(label === undefined && names.length > 1
        ? `Name the account: ${names.join(', ')}.`
        : 'No chat sync account matches that provider and label. Check the account in spar-app.');
    }
  } else {
    const [label, ...extra] = rest;
    if (extra.length || typeof label !== 'string') throw new Error(syncHelp);
    account = known.find(entry => entry.label === label);
    if (!account) throw new Error('No chat sync account has that label. Check the account in spar-app.');
  }
  const dir = sparAppDir(env, home);
  const electron = electronPath(dir, platform);
  const script = path.join(dir, 'tools', 'spar-websync.js');
  const args = [script, action, ...(action === 'signin' ? [account.provider] : []), ...(account.label ? [account.label] : [])];
  print(`Run: ${[electron, ...args].map(quoteShown).join(' ')}`);
  if (!fs.existsSync(electron) || !fs.existsSync(script)) {
    print('spar-app was not found there. Install spar-app, or set SPAR_APP_DIR to its folder, then run the command above.');
    return 1;
  }
  if (action === 'signin') waitForHub(env.SPAR_HUB_DIR || path.join(home, '.spar', 'hub'));
  const result = spawn(electron, args, { shell: false, stdio: 'inherit', cwd: dir });
  if (result.error) {
    print('spar could not start spar-app. Run the command above yourself.');
    return 1;
  }
  return result.status ?? 1;
}

module.exports = { websyncNotices, withNotices, notify, desktopNotifier, runSync, readPrivateJson, sparAppDir, electronPath, maxStateBytes };
