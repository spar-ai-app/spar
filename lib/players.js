'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');
const { AGENTS, agyContention } = require('./agents');
const { makePlayer } = require('./openrouter');
const { activeSummary } = require('./active');
const { createUsage, observation, geminiUsage, accountFor } = require('./usage');
const anthropicBudget = require('./anthropic-budget');
const apiKeys = require('./api-keys');
const { IS_WIN, CLAUDE_PROFILE_VARS, CODEX_PROFILE_VARS, pinCli, runCli, geminiEnv, withoutHubDir } = require('./run');
const renewing = require('./claude-renewing');

const PROFILE_FOLDER = /^(claude|codex)-([a-z0-9-]+)$/;
const PROFILE = /^(claude|codex)@([a-z0-9-]+)$/;
const ROUTER = /^openrouter:[^\s,]+\/[^\s,]+$/;
const home = () => path.join(os.homedir(), '.spar');
const profiles = () => path.join(home(), 'profiles');
const configVar = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
const windowsDrivePath = value => /^[a-z]:[\\/]/i.test(value || '');
const isNamedPlayer = id => PROFILE.test(id);
const validPlayer = id => typeof id === 'string' && (id === 'grok' || Object.hasOwn(AGENTS, id) || isNamedPlayer(id) || ROUTER.test(id) || Boolean(apiKeys.selectorProvider(id) && apiKeys.parseSelector(id)));

const windowsAclChecks = new Map();
const windowsAclLifetime = 5_000_000_000n;
let windowsAccount;

function clearWindowsAclCacheForTest() {
  windowsAclChecks.clear();
}

function sameWindowsAclEntry(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.ctimeNs === right.ctimeNs;
}

// Only fixed names may reach aclReason, never text from an error or a tool.
const errnoName = code => Object.hasOwn(os.constants.errno, code) || code === 'UNKNOWN' ? code : 'other';

function privateWindowsAcl(dir, created, { fresh = false, trustedOwner = false, allowSandboxTraverse = false } = {}) {
  const refuse = aclReason => Object.assign(
    new Error(`Cannot verify a private Windows ACL for ${dir}. Only the current user, SYSTEM and Administrators may have access.`),
    { code: 'SPAR_PRIVATE_ACL', aclReason },
  );
  const systemRoot = process.env.SystemRoot;
  if (!windowsDrivePath(systemRoot)) throw refuse('no SystemRoot');
  const run = (exe, args, env = {}, timeout = trustedOwner ? 10000 : undefined) => {
    const file = path.win32.join(systemRoot, 'System32', exe);
    const result = spawnSync(file, args, { shell: false, windowsHide: true, encoding: 'utf8',
      env: { SystemRoot: systemRoot, ...env }, ...(timeout !== undefined && { timeout }) });
    const tool = path.win32.basename(exe);
    if (result.error) throw refuse(`${tool} error ${errnoName(result.error.code)}`);
    if (result.status !== 0) throw refuse(`${tool} exit ${result.status ?? result.signal}`);
    if (result.stderr) throw refuse(`${tool} stderr`);
    return result.stdout;
  };
  if (windowsAccount === undefined) {
    const username = os.userInfo().username;
    const account = run('whoami.exe', []).replace(/\r?\n$/, '');
    // Use the qualified name so an identically named account in another domain is refused.
    if (!/^[^\\:\x00-\x1f\uFFFD]+\\[^\\:\x00-\x1f\uFFFD]+$/.test(account) ||
        account.split('\\')[1].toLowerCase() !== username.toLowerCase()) throw refuse('whoami.exe output');
    windowsAccount = account;
  }
  const account = windowsAccount;
  const absolute = path.resolve(dir);
  const cacheKey = absolute.toLowerCase();
  const cached = windowsAclChecks.get(cacheKey);
  const stat = () => {
    try { return fs.statSync(absolute, { bigint: true }); }
    catch { return null; }
  };
  const before = created ? null : stat();
  const now = process.hrtime.bigint();
  if (!created && !fresh && cached && (!trustedOwner || cached.trustedOwner) && (!cached.sandboxTraverse || allowSandboxTraverse) && before && now - cached.time <= windowsAclLifetime &&
      sameWindowsAclEntry(cached.entry, before)) return;
  windowsAclChecks.delete(cacheKey);
  const system = 'S-1-5-18';
  const administrators = 'S-1-5-32-544';
  if (created) {
    const grants = [account, `*${system}`, `*${administrators}`]
      .map(principal => `${principal}:(OI)(CI)F`);
    run('icacls.exe', [absolute, '/inheritance:r', '/grant:r', ...grants]);
  }
  const entry = created ? stat() : before;
  const time = process.hrtime.bigint();
  const lines = run('icacls.exe', [absolute]).replace(/\r\n/g, '\n').split('\n');
  if (lines.length < 4 || !lines[0].startsWith(absolute + ' ') ||
      lines.at(-3) !== '' || lines.at(-2) !== 'Successfully processed 1 files; Failed processing 0 files' ||
      lines.at(-1) !== '') throw refuse('icacls.exe output');
  const user = account.toLowerCase();
  // icacls can display well-known SIDs as qualified names.
  const trusted = new Set([account, system, administrators, `*${system}`, `*${administrators}`,
    'NT AUTHORITY\\SYSTEM', 'BUILTIN\\Administrators'].map(name => name.toLowerCase()));
  const entries = lines.slice(0, -3);
  entries[0] = entries[0].slice(absolute.length);
  let isRealDirectory = false;
  if (allowSandboxTraverse && !created) try { isRealDirectory = fs.lstatSync(absolute).isDirectory(); } catch { /* not a real directory */ }
  let hasUser = false;
  for (const entry of entries) {
    const ace = /^[ \t]+([^:\x00-\x1f\uFFFD]+):((?:\((?:I|OI|CI|IO|NP)\))*)\(([A-Z,]+)\)$/.exec(entry);
    if (!ace) throw refuse('icacls.exe output');
    const [, name, flags, permissions] = ace;
    const principal = name.toLowerCase();
    const basic = /^(?:F|M|RX|R|W|D)$/;
    const advanced = /^(?:DE|RC|WDAC|WO|S|AS|MA|GR|GW|GE|GA|RD|WD|AD|REA|WEA|X|DC|RA|WA)$/;
    if (!basic.test(permissions) && !permissions.split(',').every(right => advanced.test(right))) throw refuse('icacls.exe output');
    if (allowSandboxTraverse && !created && isRealDirectory && flags === '' &&
        /^S-1-15-3-1024(?:-\d{1,10}){8}$/.test(name) && permissions.split(',').length > 0 &&
        permissions.split(',').every(right => right === 'S' || right === 'X')) continue;
    if (!trusted.has(principal)) throw Object.assign(refuse('other account has access'), { grant: { name, flags, permissions } });
    if (principal === user && !flags.includes('(IO)')) hasUser = true;
  }
  if (!hasUser) throw refuse('current user has no access');
  if (trustedOwner) {
    // An untrusted owner can change the DACL even if none of its ACEs grant access.
    const shell = 'WindowsPowerShell\\v1.0\\powershell.exe';
    const command = "$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; " +
      "$PSModuleAutoLoadingPreference='None'; $p=$env:SPAR_ACL_ENTRY; " +
      "$sec=if ([System.IO.Directory]::Exists($p)) { " +
      "[System.IO.Directory]::GetAccessControl($p, [System.Security.AccessControl.AccessControlSections]::Owner) " +
      "} else { [System.IO.File]::GetAccessControl($p, [System.Security.AccessControl.AccessControlSections]::Owner) }; " +
      "$owner=$sec.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; " +
      "$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; " +
      // Exit 3 means an untrusted owner. A script that fails exits 1.
      "if ($owner -notin @($user,'S-1-5-18','S-1-5-32-544')) { exit 3 }";
    const encoded = Buffer.from(command, 'utf16le').toString('base64');
    const temp = fs.mkdtempSync(path.resolve(os.tmpdir(), 'spar-acl-'));
    try {
      privateWindowsAcl(temp, true);
      const env = { SPAR_ACL_ENTRY: absolute, TEMP: temp, TMP: temp };
      for (const name of ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) {
        const value = process.env[name];
        if (windowsDrivePath(value)) env[name] = value;
      }
      run(shell, ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass',
        '-OutputFormat', 'Text', '-EncodedCommand', encoded], env, 30000);
    } finally {
      windowsAclChecks.delete(temp.toLowerCase());
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  const after = stat();
  if (trustedOwner && (!entry || !after || !sameWindowsAclEntry(entry, after))) throw refuse('changed during the check');
  // A change during the external check makes its result unsuitable for reuse.
  if (entry && after && typeof entry.ctimeNs === 'bigint' && entry.ino !== 0n &&
      sameWindowsAclEntry(entry, after)) {
    if (windowsAclChecks.size >= 1024) windowsAclChecks.delete(windowsAclChecks.keys().next().value);
    windowsAclChecks.set(cacheKey, { entry: after, time: trustedOwner ? process.hrtime.bigint() : time, trustedOwner, sandboxTraverse: allowSandboxTraverse });
  }
}

const powershellLiteral = value => "'" + value.replace(/['‘’‚‛]/g, '$&$&') + "'";

function aclProblem(dir, grant) {
  const shown = '%USERPROFILE%\\' + path.relative(os.homedir(), dir).replaceAll('/', '\\');
  const prefix = `Cannot verify a private Windows ACL for ${shown}.`;
  if (!grant) return prefix + ' Could not read or verify the access list. Check the folder permissions in Properties > Security.' +
    ' Give your account full control and limit access to you, SYSTEM and Administrators.';
  const { name, flags, permissions } = grant;
  const access = {
    F: 'full control', M: 'modify', RX: 'read and execute', R: 'read', W: 'write', D: 'delete',
    RD: 'read data', GR: 'read', WD: 'write data', GW: 'write', AD: 'append', GA: 'full control',
    RA: 'read attributes', WA: 'write attributes', REA: 'read extended attributes', WEA: 'write extended attributes',
    RC: 'read permissions', WDAC: 'change permissions', WO: 'take ownership', DE: 'delete', DC: 'delete children',
    X: 'execute', GE: 'execute', S: 'synchronize', AS: 'system security', MA: 'maximum allowed',
  };
  const kind = permissions.split(',').map(right => access[right]).join(', ');
  const target = shown.replace('%USERPROFILE%', '$env:USERPROFILE');
  const principal = /^S-1-[0-9-]+$/i.test(name) ? '*' + name : name;
  // Copy inherited entries before removing a grant so the other entries stay in place.
  const inherit = flags.includes('(I)') ? `icacls "${target}" /inheritance:d; ` : '';
  return `${prefix} ${name} has ${kind} access (${permissions}). In PowerShell run ${inherit}icacls "${target}" /remove:g ${powershellLiteral(principal)}`;
}

function shownFolder(dir) {
  return dir === home() || dir.startsWith(home() + path.sep)
    ? path.join('~', path.relative(os.homedir(), dir)) : '~';
}

// Only messages constructed here can cross the connector. Filesystem errors can contain full paths.
function folderError(dir, reason) {
  return Object.assign(new Error(`${dir} ${reason}`), { profileMessage: `${shownFolder(dir)} ${reason}` });
}

function directory(dir, create = false, privateMode = false) {
  let created = false;
  if (create) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      created = true;
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) throw folderError(dir, 'must be a directory without a symlink.');
  if (IS_WIN) {
    try {
      if (privateMode) privateWindowsAcl(dir, created, { allowSandboxTraverse: dir === home() });
    } catch (e) {
      // Only a new folder gets the ACL set, so remove a failed one to let a rerun start over.
      if (created) try { fs.rmdirSync(dir); } catch { /* keep the ACL error */ }
      if (e.code === 'SPAR_PRIVATE_ACL' && (dir === home() || dir === profiles() || path.dirname(dir) === profiles())) {
        e.message = e.profileMessage = aclProblem(dir, e.grant);
      }
      throw e;
    }
  } else {
    if (stat.uid !== process.getuid()) throw folderError(dir, 'must be owned by the current user.');
    if (stat.mode & (privateMode ? 0o077 : 0o022)) {
      const mode = (stat.mode & 0o7777).toString(8).padStart(4, '0');
      const rule = privateMode ? 'must be private' : 'must not be writable by group or others';
      const error = folderError(dir, `${rule} (mode ${mode}). Run chmod ${privateMode ? '700' : 'go-w'} ${shownFolder(dir)}`);
      if (privateMode) error.message = error.profileMessage;
      throw error;
    }
  }
}

function privateWindowsStorage(dir) {
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    directory(dir, true, true);
  } catch (error) {
    if (error.code === 'SPAR_PRIVATE_ACL') throw error;
    throw Object.assign(new Error(`Cannot verify a private Windows ACL for ${dir}: ${error.message}`, { cause: error }),
      { code: 'SPAR_PRIVATE_ACL', aclReason: `storage ${errnoName(error.code)}` });
  }
}

function checkHome() {
  const dir = os.homedir();
  const invalid = message => Object.assign(new Error(message), { invalidHome: true });
  if (IS_WIN && !windowsDrivePath(process.env.USERPROFILE)) throw invalid('USERPROFILE must be an absolute path with a drive letter.');
  if (!path.isAbsolute(dir)) throw invalid('Your home directory must be an absolute path.');
  const hasControl = value => /[\x00-\x1f\x7f]/.test(value);
  if (hasControl(dir)) throw invalid('Your home directory path contains control characters.');
  if (!IS_WIN) {
    const real = fs.realpathSync(dir);
    if (hasControl(real)) throw invalid('Your home directory path contains control characters.');
    directory(real);
  }
}

function profileDir(provider, profile, create) {
  checkHome();
  directory(home(), create, IS_WIN);
  directory(profiles(), create, true);
  const dir = path.join(profiles(), `${provider}-${profile}`);
  directory(dir, create, true);
  return dir;
}

function loginCommand(provider, dir, codexAuthStore) {
  const claude = provider === 'claude';
  const command = claude ? 'claude' : `codex -c cli_auth_credentials_store=${codexAuthStore} login`;
  const variable = configVar[provider];
  const credentials = claude ? CLAUDE_PROFILE_VARS : CODEX_PROFILE_VARS;
  if (IS_WIN) {
    const config = `$env:${variable}`;
    const quoted = powershellLiteral(dir);
    const save = credentials.map((name, index) => `$old${index} = $env:${name}; `).join('');
    const clear = credentials.map(name => `$env:${name} = $null; `).join('');
    const restore = credentials.map((name, index) => `; $env:${name} = $old${index}`).join('');
    return `& { $oldConfig = ${config}; ${save}try { ${config} = ${quoted}; ${clear}${command} } finally { ${config} = $oldConfig${restore} } }`;
  }
  const prefix = credentials.length ? `env ${credentials.map(name => `-u ${name} `).join('')}` : '';
  return `${prefix}${variable}='${dir.replace(/'/g, "'\\''")}' ${command}`;
}

function codexStore(dir) {
  // Preserve existing file-backed sign-ins without opening their credential files.
  const auth = path.join(dir, 'auth.json');
  const stat = fs.lstatSync(auth, { throwIfNoEntry: false });
  if (!stat) return 'keyring';
  if (!stat.isFile()) throw new Error(`${auth} must be a regular file without a symlink.`);
  return 'file';
}

// Keep the account ID intact for sign-in, usage limits, locks and saved history.
function subscriptionChoice(selector) {
  const match = /^((?:claude|codex)(?:@[a-z0-9-]+)?|gemini|agy|grok):([a-zA-Z0-9][a-zA-Z0-9._/+:\[\]-]*(?:@(?:\d{8}|\d{4}-\d{2}-\d{2}))?)$/.exec(selector);
  if (!match) return { id: selector };
  const [, account, model] = match;
  // Existing unqualified budget models keep their billing route. agy: is unambiguous.
  if (account === 'gemini' && Object.hasOwn(require('./gemini-api').catalog, model.split('@')[0])) return { id: selector };
  return { id: account === 'agy' ? 'gemini' : account, model };
}

// Compare the effective CLI home, including a default redirected to a named profile.
// This identity stays in memory. Never show a config path or inspect credentials.
// A model suffix (codex:gpt-6.3-astra, claude@business:River-X) is the same account.
function profileAccount(selector) {
  const id = subscriptionChoice(selector).id;
  const [provider, profile] = id.split('@');
  if (provider !== 'claude' && provider !== 'codex') return id;
  const dir = profile ? path.join(profiles(), provider + '-' + profile)
    : process.env[configVar[provider]] || path.join(os.homedir(), '.' + provider);
  try {
    const { dev, ino } = fs.statSync(dir, { bigint: true });
    if (ino) return `${provider}:${dev}:${ino}`;
  } catch { /* A default home may not exist yet. */ }
  const absolute = path.resolve(dir);
  return provider + ':' + (IS_WIN ? absolute.toLowerCase() : absolute);
}

// Two seats can share an account only with two different models, each named. The seat name then carries
// the model (claude@work:claude-opus-5-6), so every surface can tell the seats apart.
const seatAccount = name => subscriptionChoice(name).id;
const seatName = ({ id, model }) => model ? `${id === 'gemini' ? 'agy' : id}:${model}` : id;
const isSubscription = id => id === 'grok' || Object.hasOwn(AGENTS, id) || isNamedPlayer(id);
function seatNames(choices) {
  const accounts = choices.map(({ id }) => isSubscription(id) ? profileAccount(id) : null);
  return choices.map((choice, index) => {
    const peers = accounts[index] ? choices.filter((_, other) => accounts[other] === accounts[index]) : [];
    return peers.length > 1 && peers.every(peer => peer.model) ? seatName(choice) : choice.id;
  });
}

// Names that can stand for more than one model count as the same model: spar cannot tell them apart.
const openModels = ['default', 'best', 'opusplan'];
// The model without its context suffix, and the date of a snapshot name such as claude-opus-5-6-20261101.
// A -latest name can stand for any snapshot, so it has no date of its own.
function modelParts(model) {
  const text = model.toLowerCase().replace(/\[[^\]]*\]$/, '');
  const [, name, date] = /^(.+)[-@](?:latest|(\d{8}|\d{4}-\d{2}-\d{2}))$/.exec(text) ?? [null, text];
  return { name, date: date?.replaceAll('-', '') };
}
function sameModel(left, right) {
  if (!left || !right) return true;
  const [a, b] = [left, right].map(modelParts);
  // Only two different dates tell two snapshots of one model apart.
  if (a.name === b.name) return !a.date || !b.date || a.date === b.date;
  const covers = (alias, model) => openModels.includes(alias) || (/^[a-z]+$/.test(alias) && model.split(/[-.]/).includes(alias));
  return covers(a.name, b.name) || covers(b.name, a.name);
}

const accountRefusal = 'Same account on both sides. Pick distinct players: one from another account or provider.';
const modelRefusal = 'Same account without two different models. Pick distinct players: two different models by name, like claude:<model a> and claude:<model b>, or one from another account or provider.';
const reviewRefusal = 'Two models of one account cannot write and review the same change. Pick a reviewer from another account or provider.';
const sharedNotice = 'Two models of one account share its usage limits.';
// keepKeys: the environment API key is kept, so spar cannot tell which account a profile bills.
// Every Claude or Codex profile then counts as that CLI's key account.
function keyAccount(selector) {
  const provider = subscriptionChoice(selector).id.split('@')[0];
  return provider === 'claude' || provider === 'codex' ? provider + ':api-key' : null;
}
// names: seat names, or { id, model }. debate: no seat edits files, so two different models may share an account.
function checkProfiles(names, { keepKeys = false, debate = false } = {}) {
  const accounts = new Map(), providers = new Set();
  let notice, shared;
  for (const name of names) {
    const { id, model } = typeof name === 'string' ? subscriptionChoice(name) : name;
    if (!isSubscription(id)) continue;
    const account = (keepKeys && keyAccount(id)) || profileAccount(id);
    const seated = accounts.get(account);
    if (seated) {
      const different = !seated.some(other => sameModel(other, model));
      if (!debate) return { error: different ? reviewRefusal : accountRefusal };
      if (!different) return { error: modelRefusal };
      seated.push(model);
      shared = sharedNotice;
      continue;
    }
    accounts.set(account, [model]);
    const provider = id.split('@')[0];
    if (providers.has(provider)) notice = 'These players use the same provider, different accounts.';
    providers.add(provider);
  }
  return { notice, shared };
}

function player(id, options) {
  // Terminal matches prepare their own Grok seat and chat app runs use grok.connectorPlayer. Nothing else may.
  if (id === 'grok') throw new Error(process.platform === 'darwin' ? require('./grok').otherUse : require('./grok').refusal);
  if (Object.hasOwn(AGENTS, id)) return { ...AGENTS[id] };
  if (ROUTER.test(id)) return makePlayer(id.slice('openrouter:'.length));
  const config = apiKeys.selectorProvider(id);
  if (config) {
    const selection = apiKeys.parseSelector(id);
    if (!selection) throw new Error(`Invalid ${config.label} player. See spar players list.`);
    return config.player.makePlayer(selection.model, { ...options, alias: selection.alias });
  }
  const [, provider, profile] = PROFILE.exec(id);
  let configDir;
  try { configDir = profileDir(provider, profile); }
  catch (e) {
    const missing = e.code === 'ENOENT' && [home(), profiles(), path.join(profiles(), `${provider}-${profile}`)].includes(e.path);
    const why = missing ? `profile folder is missing. Run spar players add ${provider} ${profile}.`
      : e.profileMessage ? e.message : 'Cannot check the profile folder.';
    throw Object.assign(new Error(`${id} is unavailable. ${why}`), { missingProfile: missing, profileMessage: e.profileMessage });
  }
  const codexAuthStore = provider === 'codex' ? codexStore(configDir) : undefined;
  return {
    ...AGENTS[provider], id, profile, configDir, codexAuthStore, name: id,
    login: (IS_WIN ? 'PowerShell command: ' : '') + loginCommand(provider, configDir, codexAuthStore) +
      (provider === 'claude' ? ' (then /login)' : ''),
  };
}

function newestSession(dir, depth = 0) {
  let newest;
  if (!fs.lstatSync(dir).isDirectory()) return newest;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    let candidate;
    if (depth < 3 && entry.isDirectory() && /^\d+$/.test(entry.name)) candidate = newestSession(file, depth + 1);
    if (depth === 3 && entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
      candidate = { file, mtime: fs.lstatSync(file).mtimeMs };
    }
    if (candidate && (!newest || candidate.mtime > newest.mtime ||
        (candidate.mtime === newest.mtime && candidate.file > newest.file))) newest = candidate;
  }
  return newest;
}

async function codexUsage(dir, id = 'codex') {
  let latest;
  let fd;
  try {
    const session = newestSession(path.join(dir, 'sessions'));
    if (!session) return undefined;
    fd = fs.openSync(session.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    if (!fs.fstatSync(fd).isFile()) return undefined;
    const input = fs.createReadStream(null, { fd });
    fd = undefined;
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
      const time = Date.parse(event.timestamp);
      if (!Number.isFinite(time)) continue;
      const sample = observation('codex', event, time);
      if (sample && (!latest || sample.observedAt >= latest.observedAt)) latest = sample;
    }
  } catch { return undefined; }
  finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
  return latest && { ...latest, account: accountFor(id), read_at: new Date(latest.observedAt).toISOString() };
}

// A missing registry needs no parent permission check, even for lists and doctor.
function discoverPlayers(checked) {
  checkHome();
  if (checked) checked.home = true;
  const ids = Object.keys(AGENTS);
  try {
    fs.lstatSync(profiles());
  } catch (error) {
    if (error.code !== 'ENOENT') throw Object.assign(error, { profilesUnavailable: true });
    // Windows also reports ENOENT when .spar is a file.
    try {
      if (!fs.statSync(home()).isDirectory()) throw folderError(home(), 'must be a directory.');
    } catch (parentError) {
      if (parentError.code !== 'ENOENT') throw Object.assign(parentError, { profilesUnavailable: true });
    }
    if (checked) checked.absent = checked.storage = true;
    return ids;
  }
  try {
    directory(home(), false, IS_WIN);
    directory(profiles(), false, true);
    for (const entry of fs.readdirSync(profiles(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const match = PROFILE_FOLDER.exec(entry.name);
      if (match) ids.push(`${match[1]}@${match[2]}`);
    }
  } catch (error) {
    throw Object.assign(error, { profilesFound: true, profilesUnavailable: error.code === 'ENOENT' });
  }
  if (checked) checked.storage = true;
  return ids;
}

const playerWarning = error => error.profileMessage || 'Cannot check named player folders on this computer.';

function playerIds() {
  try { return discoverPlayers(); }
  catch (error) { throw new Error(error.invalidHome ? error.message : playerWarning(error)); }
}

// Doctor only needs to know whether a real profile is blocked. Never use these
// unchecked entries to select players or follow links into another folder.
function hasNamedFolders(profilesFound) {
  try {
    if (!fs.lstatSync(home()).isDirectory() || !fs.lstatSync(profiles()).isDirectory()) return true;
    profilesFound = true;
    return fs.readdirSync(profiles(), { withFileTypes: true }).some(entry => entry.isDirectory() && PROFILE_FOLDER.test(entry.name));
  } catch (error) {
    // Only a failure before discovery (such as the home check) can still mean absence.
    return profilesFound || error.code !== 'ENOENT';
  }
}

function listedPlayerIds(warn, checked, notice) {
  try { return discoverPlayers(checked); }
  catch (error) {
    if (checked && error.invalidHome) throw error;
    if (notice && error.invalidHome) notice(error.message);
    else if (notice && !error.profilesUnavailable && !hasNamedFolders(error.profilesFound)) notice(playerWarning(error));
    else warn(playerWarning(error));
    return Object.keys(AGENTS);
  }
}

// `agy usage` with the pinned agy, the Gemini environment and no shell (runCli), or null when unknown.
// Output that parses counts even with a non-zero exit. agy started right after another agy (the
// sign-in check just before it in players list) can fail once, so a failed read is tried once more.
// top: the repo of a code match. agy then runs as every other launch of that match does, without the
// PATH folders its turns can write and without loader variables.
async function readGeminiUsage({ attempts = 2, pauseMs = 1000, top = null } = {}) {
  for (let attempt = 1; ; attempt++) {
    const r = await runCli('agy', ['usage'], { cwd: top ? '/' : os.homedir(), env: withoutHubDir(geminiEnv(false, top)), timeoutMs: 20000, info: true }).catch(() => null);
    if (r && geminiUsage(r.stdout)) return { type: 'agy_usage', text: r.stdout };
    if (attempt >= attempts) return null;
    await new Promise(resolve => setTimeout(resolve, pauseMs));
  }
}

function playerUsageFallback(agent, store, ttl, top = null) {
  if (agent.id === 'gemini' && agent.bin === 'agy') {
    try { return (store ?? createUsage()).refresh('gemini', () => readGeminiUsage({ top }), ttl).catch(() => undefined); }
    catch { return undefined; }
  }
  if (agent.bin !== 'codex') return;
  return codexUsage(agent.configDir || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), agent.id);
}

const see = ' Run spar players list for details.';
const row = (id, provider, kind, state, more = {}) => {
  return { id, provider, kind, machine: 'this computer', state, reason: null, signed_in: null, limits: null, read_at: null, stale: null, reachable: null, input_limit_tokens: null, limited_until: null, paid_overage: null, connector_signed_in: null, waiting: null, ...more };
};
const limitsOf = (store, id, fallback) => {
  try {
    const read = store?.windows(id, fallback);
    return read ? { limits: read.windows && read.windows.map(w => ({ window: w.name, used: w.used, resets: Number.isFinite(w.reset) ? new Date(w.reset * 1000).toISOString() : null })), read_at: read.read_at, stale: read.stale } : {};
  } catch { return {}; }
};
const refusedBy = (store, id) => {
  try { return Boolean(store?.refusal?.(id)); } catch { return false; }
};
// Whole-account limit state and latest future reset; sub-windows do not count.
const limitedUntil = (usage, refused = false) => {
  const { limits, stale } = usage || {};
  const isRefused = Boolean(refused);
  if ((!isRefused && stale) || !Array.isArray(limits)) return { limited: isRefused, until: null };
  const now = Date.now();
  const capped = limits.some(w => w && !/^(?:five_hour|seven_day)_/.test(w.window || '') && typeof w.used === 'number' && w.used >= 100 && w.resets && Date.parse(w.resets) > now);
  let latest = null;
  for (const w of limits) {
    if (!w || /^(?:five_hour|seven_day)_/.test(w.window || '')) continue;
    const counts = (isRefused && w.window === 'seven_day' && !capped) || (typeof w.used === 'number' && w.used >= 100);
    if (!counts || !w.resets) continue;
    const at = Date.parse(w.resets);
    if (at > now && (!latest || at > latest.at)) latest = { at, iso: w.resets };
  }
  return { limited: isRefused || Boolean(latest), until: latest ? latest.iso : null };
};

function limitText({ limited, until } = {}, system = {}) {
  if (!limited) return '';
  if (!until) return ' | limit reached';
  const at = Date.parse(until);
  if (!Number.isFinite(at)) return ' | limit reached';
  const { clockText } = require('./reset-time');
  return ` | limit reached, until ${clockText(at, system)}`;
}

async function list(say, rows) {
  const checked = {};
  if (Array.isArray(rows)) rows.notices = [];
  let folderNoticed = false;
  const ids = listedPlayerIds(Array.isArray(rows) ? (text => { say(text); if (!folderNoticed) { folderNoticed = true; rows.notices.push('The player folder cannot be read.' + see); } }) : say, checked);
  if (checked.storage) say(activeSummary());
  let store = checked.storage ? createUsage() : null;
  if (checked.absent) {
    // Without profiles, let usage check its own directory before fetching data.
    try { store.entry(ids[0]); } catch { store = null; }
  }
  // What is recorded here, once the owner has set Grok up or has Cursor. Otherwise how to set it up.
  const grok = require('./grok');
  let line;
  try {
    // A storage folder that did not pass its check is not read again.
    if (checked.storage && (process.platform !== 'darwin' || (fs.existsSync(home()) && (grok.present() || require('./run').which('cursor-agent'))))) line = grok.listLine();
  } catch { /* The lines below say what is wrong with the folder. */ }
  if (line) {
    say(line);
    if (Array.isArray(rows)) rows.push(row('grok', 'grok', 'unknown', 'unknown', { reason: 'spar checks Grok when it runs.' + see }));
  } else {
    say('grok | Grok (via Cursor) | Mac only, after spar players signin grok and spar runs probe grok (chat, chat app and phone runs, code by proposed diff with --write-scope) | usage unknown');
    if (Array.isArray(rows)) rows.push(row('grok', 'grok', 'unknown', 'unavailable', { reason: 'Grok is not set up on this computer.' }));
  }
  const installed = new Map();
  for (const id of ids) {
    const provider = id.split('@', 1)[0];
    const prefix = `${id} | ${provider} | subscription sign-in`;
    if (!checked.home) {
      say(prefix + ' | sign-in unknown | usage unknown');
      if (Array.isArray(rows)) rows.push(row(id, provider, 'subscription', 'unknown', { reason: 'The home folder cannot be checked.' }));
      continue;
    }
    let a;
    try { a = player(id); }
    catch (e) {
      say(`${prefix} | sign-in unknown | usage ${store?.describe(id) ?? 'unknown'} | ${e.profileMessage || e.message}`);
      if (Array.isArray(rows)) rows.push(row(id, provider, 'subscription', 'unavailable', { reason: 'This player cannot be read.' + see }));
      continue;
    }
    if (a.bin && !installed.has(a.bin)) {
      try { installed.set(a.bin, { path: pinCli(a.bin) }); }
      catch (e) { installed.set(a.bin, { error: e.message }); }
    }
    const resolved = installed.get(a.bin);
    if (resolved?.error) {
      say(`${prefix} | sign-in unknown | usage ${store?.describe(id) ?? 'unknown'} | ${resolved.error}`);
      if (Array.isArray(rows)) rows.push(row(id, provider, 'subscription', 'unavailable', { reason: 'The program of this player cannot be used.' + see }));
      continue;
    }
    const cliPath = resolved?.path ?? null;
    const held = a.bin === 'agy' && agyContention();
    if (held) {
      say(prefix + ' | ' + held.message);
      if (Array.isArray(rows)) rows.push(row(id, provider, 'subscription', 'unknown', { reason: 'Another program is using this player now.' }));
      continue;
    }
    try {
      // Without a usable storage folder, spar's own note in it is not read. The renewal is then only remembered for this list.
      let renewal = a.bin === 'claude' ? renewing.state(a, Boolean(store)) : null;
      let told = false;
      const signed = cliPath && a.signedIn ? (renewal?.waiting ? true : await a.signedIn(false, os.homedir(), undefined, undefined, undefined, undefined, store ? {} : { onRenewing() { told = true; } })) : null;
      if (a.bin === 'claude') renewal = renewing.state(a, Boolean(store));
      const isRenewing = Boolean(told || renewal?.renewing || renewal?.waiting);
      const status = signed === true ? (isRenewing ? renewing.listText : 'signed in') : signed === false ? 'signed out' : 'sign-in unknown';
      // A signed-out agy has no usage to read.
      const readUsage = a.bin === 'agy' ? cliPath && signed !== false : true;
      const fallback = store && readUsage ? await playerUsageFallback(a, store) : undefined;
      const usage = store?.describe(id, fallback) ?? 'unknown';
      // A folder that did not pass its check is not read again.
      const connector = id === 'gemini' && cliPath && checked.storage ? ` | ${require('./connector-gemini').geminiConnectorSignIn()}` : '';
      const notInstalled = cliPath === null && a.bin;
      let usageData = {};
      let paid_overage = null;
      if (signed === true && Array.isArray(rows)) {
        try { paid_overage = store?.paidOverage?.(id) ?? null; } catch { /* unknown */ }
      }
      let limit = { limited: false, until: null };
      let limitSuffix = '';
      try {
        usageData = limitsOf(store, id, fallback);
        if (!notInstalled && signed === true) {
          limit = limitedUntil(usageData, refusedBy(store, id));
          limitSuffix = limitText(limit);
        }
      } catch { /* A failure in this never costs the line. */ }
      say(`${prefix}${id === 'gemini' ? (cliPath ? ' | installed' : ' | not installed') : ''} | ${status}${connector} | usage ${usage}${limitSuffix}`);
      if (Array.isArray(rows)) {
        let state = notInstalled ? 'unavailable' : signed === true ? (isRenewing ? 'renewing' : 'ready') : signed === false ? 'signed_out' : 'unknown';
        if (limit.limited) state = 'limited';
        const limited_until = limit.until;
        const connector_signed_in = id === 'gemini' && cliPath && checked.storage
          ? Boolean(require('./connector-gemini').hasValidGeminiToken()) : null;
        const reason = notInstalled ? 'not installed'
          : connector_signed_in === false && signed === true ? 'Signed in for the terminal, not for chat app and phone runs. Run spar runs probe gemini.'
          : state === 'limited' ? 'A usage limit is reached.'
          : state === 'renewing' ? `${renewing.who(a)} is renewing its sign-in. Try again in about a minute.`
          : null;
        rows.push(row(id, provider, 'subscription', state, {
          signed_in: signed,
          ...usageData,
          limited_until,
          paid_overage,
          connector_signed_in,
          reason,
        }));
      }
    } catch (e) {
      if (!Array.isArray(rows)) throw e;
      rows.push(row(id, provider, 'subscription', 'unavailable', { reason: 'The sign-in of this player cannot be checked.' + see }));
    }
  }
  for (const id of apiKeys.budgetProviderIds) {
    const { label, player: adapter } = apiKeys.getProvider(id);
    for (const model of adapter.models) {
      say(`${id}:${model} | ${id} | ${label} budget player (${adapter.catalog[model].name}, chat matches and connector runs, not code) | usage unknown`);
      if (Array.isArray(rows)) rows.push(row(`${id}:${model}`, id, 'paid', 'unknown', { reason: 'The key is checked when the player runs.' }));
    }
  }
  if (checked.storage) try { await listLocal(say, rows); }
  catch { say('Cannot check local players on this computer.'); if (Array.isArray(rows)) rows.notices.push('Local players cannot be read.' + see); }
  say('openrouter:<provider>/<model> | openrouter | API key reference (OPENROUTER_API_KEY) | sign-in unknown | usage unknown');
  if (Array.isArray(rows) && store && require('./websync-status').websyncNotices({ limit: Infinity }).length) rows.notices.push('Chat sync needs attention.' + see);
  if (store) for (const notice of require('./websync-status').websyncNotices({ limit: Infinity })) say(`! ${notice}`);
  return checked.home ? 0 : 2;
}

async function listLocal(say, rows) {
  const { inputLimit } = require('./roster');
  const entries = await Promise.all(apiKeys.inventory('local').map(async ({ alias }) => {
    let agent;
    try {
      agent = player('local:' + alias);
    } catch (error) {
      if (!Array.isArray(rows)) throw error;
      return { failed: 'local:' + alias };
    }
    let check;
    try {
      const probed = await agent.probe();
      check = { ok: true, slow: Boolean(probed?.slow) };
    } catch (error) {
      check = { ok: false, message: error.message };
    }
    const standing = agent.standing?.();
    // Fake agents in tests omit standing; treat them as ready or unavailable.
    const described = typeof agent.standing === 'function'
      ? require('./local-state').describe(agent, check, standing)
      : !check.ok ? { state: 'unavailable', text: check.message }
      : check.slow ? { state: 'slow', text: 'answers slowly' }
      : { state: 'ready', text: 'ready' };
    const limit = inputLimit(agent);
    const input = limit === null ? '' : ` | input up to ${limit.toLocaleString('en-US')} tokens`;
    const waiting = Number.isFinite(standing?.waiting) ? standing.waiting : 0;
    return {
      agent, described, limit, waiting,
      line: `${agent.id} | ${agent.name} | ${agent.runs_on} | $0 | ${described.text}${input}`,
    };
  }));
  for (const entry of entries) {
    if (entry.failed) {
      if (Array.isArray(rows)) rows.push(row(entry.failed, 'local', 'local', 'unavailable', { machine: null, reason: 'This player cannot be read.' + see }));
      continue;
    }
    say(entry.line);
    if (Array.isArray(rows)) {
      const { state, text } = entry.described;
      const reason = state === 'ready' ? null
        : state === 'unavailable' ? 'This local player cannot be reached now.' + see
        : text;
      rows.push(row(entry.agent.id, 'local', 'local', state, {
        machine: entry.agent.runs_on,
        reason,
        reachable: state !== 'unavailable',
        input_limit_tokens: entry.limit,
        waiting: entry.waiting,
      }));
    }
  }
}

async function runPlayers([action, first, second, ...rest], say) {
  const provider = first?.split('@', 1)[0];
  if (action === 'limit' && first === 'grok') {
    const grok = require('./grok');
    if (second === undefined) return say(grok.limitStatus());
    await grok.recordLimit(rest.length ? null : second);
    say(`Recorded Grok extra charges as ${second}. This does not change your billing settings.`);
  } else if (action === 'credits' && first === 'grok') {
    const grok = require('./grok');
    if (second !== undefined) await grok.recordCredits(rest.length ? null : second);
    say(grok.billingNotice());
    if (second === undefined) say(grok.creditMessage);
  } else if (action === 'signin' && first === 'grok' && second === undefined) {
    await require('./grok').signIn(say);
  } else if (action === 'add' && first === 'local') {
    await require('./api-key-cli').run([action, first, second, ...rest], say);
  } else if (action === 'list' && first === 'local' && second === undefined) {
    await listLocal(say);
  } else if (action === 'keys') {
    await require('./api-key-cli').run([first, second, ...rest], say);
  } else if (action === 'budget' && first !== undefined) {
    const { label } = apiKeys.checkProvider(provider);
    const alias = first === provider ? undefined : first.slice(provider.length + 1);
    if (alias !== undefined && !apiKeys.validAlias(alias)) throw new Error(`Invalid ${label} key alias. Run spar players keys list.`);
    const paths = apiKeys.budgetPaths(provider, alias);
    try { anthropicBudget.configure(second === undefined ? [] : [second, ...rest], say, paths); }
    catch (error) {
      if (!paths.keyId || !error.code) throw error;
      throw new Error(`${label} budget storage is unavailable. ` + paths.command);
    }
  } else if (action === 'weekly-cap' && process.env.SPAR_PLAYER) {
    throw new Error('Only the owner can change the weekly cap.');
  } else if (action === 'weekly-cap' && second === undefined) {
    require('./weekly-cap').setWeeklyCap(os.homedir(), Number(first));
    say(`Claude subscription work stops at ${Number(first)}% weekly usage.`);
  } else if (action === 'overage' && second !== 'off' && process.env.SPAR_PLAYER) {
    throw new Error('Only the owner can allow paid extra usage or clear a used-up plan limit.');
  } else if (action === 'overage' && /^claude(?:@[a-z0-9-]+)?$/.test(first) && second === 'clear' && !rest.length) {
    // The sign-in tells which subscription is meant, also when another profile of it met the limit.
    await player(first).signedIn(false, os.homedir());
    say(createUsage().clearBlock(first)
      ? `Dropped the used-up plan limit of ${first}. The next turn starts even if Claude has not reset it, and that turn may bill paid extra usage. spar then stops ${first} again.`
      : `spar has no used-up plan limit saved for ${first}.`);
  } else if (action === 'overage' && /^claude(?:@[a-z0-9-]+)?$/.test(first) &&
      (second === 'on' && (!rest.length || (rest.length === 2 && rest[0] === '--amount')) || (second === 'off' && !rest.length))) {
    const { parseLimit, dollars } = require('./overage');
    const amount = rest.length ? parseLimit(rest[1]) : undefined;
    const agent = player(first);
    // The amount is for the subscription that is signed in now, and all profiles of it share it.
    if (second === 'on') await agent.signedIn(false, os.homedir());
    const budget = createUsage().allowOverage(first, second === 'on', amount);
    say(`Paid overage for ${first}: ${second}.` + (budget ? ` spar stops ${first} after ${dollars(budget.limit)} of paid extra usage in total. ` +
      'Every profile of the same subscription that you allow shares this amount. ' +
      'A turn that is already running when your plan limit runs out is stopped. If its cost is unknown, the remaining amount counts as spent. ' +
      (budget.held ? `${dollars(budget.held)} of it is set aside for a turn that is still running. If no turn runs, restart spar and the chat app that uses it, then run this again. ` : '') + 'Run this again to allow more.' : ''));
  } else if (action === 'list' && first === '--json' && second === undefined && !rest.length) {
    const rows = [];
    const code = await list(() => {}, rows);
    let running = null;
    try { running = require('./active').activeMatches(); } catch { /* not readable: null */ }
    const players = rows.map(r => ({ ...r, running: running && running.filter(m => m.players.some(p => p === r.id || (r.kind === 'paid' && p.replace(/@[^:]*/, '') === r.id))).length }));
    say(JSON.stringify({ version: 1, generated_at: new Date().toISOString(), stopped: Boolean(require('./stop').state()), players, notices: rows.notices ?? [] }));
    return code;
  } else if (action === 'list' && first === undefined) {
    return list(say);
  } else if (action === 'add' && !rest.length && PROFILE.test(`${first}@${second ?? ''}`)) {
    const dir = profileDir(first, second, true);
    const store = first === 'codex' ? codexStore(dir) : undefined;
    const prefix = IS_WIN ? 'In PowerShell, run: ' : 'Run ';
    say(`${prefix}${loginCommand(first, dir, store)}${first === 'claude' ? ', then enter /login.' : ''}`);
    if (store) say('Warning: spar cannot confirm keyring support. Code-match agents running as the same OS user can read file-backed credentials.');
  } else if (action === 'confine-setup' && first === undefined) {
    const owner = require('./ct6c/owner');
    if (process.platform !== 'darwin') throw new Error('Confined player users are for macOS. The PC uses its own worker accounts.');
    say('Run this once in Terminal and type your Mac password when asked. It sets up the hidden player users:');
    say(owner.setupCommand());
    say('Then sign in the confined players: spar players confine-signin claude, and spar players confine-signin codex.');
  } else if (action === 'confine-signin' && /^(claude|codex)(@[a-z0-9-]{1,64})?$/.test(first ?? '') && second === undefined) {
    const [provider, account] = first.split('@');
    // A Claude token is one line; a Codex auth.json is several, so it ends with Ctrl-D instead of Enter.
    const secret = await readSecret(provider === 'claude'
      ? 'Paste a token from claude setup-token, then press Enter: '
      : 'Paste the auth.json from a separate Codex sign-in (CODEX_HOME=<new folder> codex login --device-auth), then press Ctrl-D: ',
    provider === 'claude');
    say(require('./ct6c/owner').signin(provider, secret, undefined, account));
  } else {
    throw new Error('Use spar players list [--json], spar players overage <claude player> on [--amount <usd>]|off|clear, spar players budget anthropic, spar players add <claude|codex> <profile>, spar players confine-setup, or spar players confine-signin <claude|codex>[@account]. Profile names use lowercase letters, digits and dashes.');
  }
  return 0;
}

// One chunk of raw terminal input: the text to keep, and whether the secret is complete. One line ends
// at Enter; several lines end at Ctrl-D. Raw mode delivers Enter as a carriage return. Ctrl-C cancels.
function secretKeys(text, oneLine) {
  if (text.includes('\u0003')) throw new Error('Cancelled.');
  const end = oneLine ? text.search(/[\r\n]/) : text.indexOf('\u0004');
  return { part: (end < 0 ? text : text.slice(0, end)).replace(/\r\n?/g, '\n'), done: end >= 0 };
}

// Reads a secret without echoing it. Piped input is read whole; nothing is ever printed back. In a
// terminal, one line ends at Enter; several lines end at Ctrl-D, so a pasted file arrives whole.
async function readSecret(question, oneLine = true) {
  const chunks = [];
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  }
  process.stderr.write(question);
  process.stdin.setRawMode(true);
  try {
    for await (const chunk of process.stdin) {
      const { part, done } = secretKeys(chunk.toString('utf8'), oneLine);
      chunks.push(Buffer.from(part));
      if (done) break;
    }
  } finally { process.stdin.setRawMode(false); process.stdin.pause(); process.stderr.write('\n'); }
  return Buffer.concat(chunks).toString('utf8');
}

// shown: the name to print for a player that is not a built-in one, such as a local player's display name.
function skippedPlayer(id, reason, shown) {
  const [base] = id.split('@');
  const name = Object.hasOwn(AGENTS, base) ? AGENTS[base].name + id.slice(base.length) : shown ?? id;
  return `skipped: ${name}, ${reason}`;
}

// A refusal can suggest a paid player without selecting it or starting a turn.
async function otherWorkingPlayers() {
  const ids = [];
  const roster = require('./hub/run-players');
  ids.push(...(await Promise.all(roster.localIds().map(async (id) => {
    try { await player(id).probe(); return id; } catch { /* Offline. */ }
  }))).filter((id) => id !== undefined));
  for (const id of roster.budgetIds(true)) {
    try { if (roster.budgetStatus(id).ok) ids.push(id); } catch { /* Unavailable key or budget. */ }
  }
  return ids;
}

module.exports = { directory, otherWorkingPlayers, profileAccount, keyAccount, checkProfiles, seatAccount, seatName, seatNames, sameModel, listLocal, limitedUntil, limitText, subscriptionChoice, skippedPlayer, listedPlayerIds, playerIds, playerUsageFallback, codexUsage, validPlayer, isNamedPlayer, player, runPlayers, privateWindowsStorage, privateWindowsAcl, clearWindowsAclCacheForTest, secretKeys };
