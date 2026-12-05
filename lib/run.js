'use strict';
// Running the official agent CLIs (Claude Code, Codex) and small helpers like git.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';

// An absolute path to an executable file, so changing a child's cwd can't change which binary runs.
function which(bin) {
  const sep = IS_WIN ? ';' : ':';
  const exts = IS_WIN ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').map(e => e.toLowerCase()) : [''];
  for (const dir of (process.env.PATH || '').split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = path.resolve(dir, bin + ext);
      try {
        if (!fs.statSync(f).isFile()) continue;
        if (!IS_WIN) fs.accessSync(f, fs.constants.X_OK);
        return f;
      } catch { /* next */ }
    }
  }
  return null;
}

function quoteWin(a) {
  a = String(a);
  if (a.includes('"')) throw new Error('Arguments with double quotes are not supported on Windows.');
  return /[\s&|<>^()%!,;=]/.test(a) || a === '' ? `"${a}"` : a;
}

// The agents should use the subscription you signed in with, not a stray API key in your shell.
const ANTHROPIC_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
const CLAUDE_OAUTH = 'CLAUDE_CODE_OAUTH_TOKEN';
const CODEX_KEYS = ['OPENAI_API_KEY', 'CODEX_API_KEY'];
const API_KEY_VARS = [...ANTHROPIC_KEYS, ...CODEX_KEYS];
const CODE_API_KEY_VARS = [...API_KEY_VARS, CLAUDE_OAUTH, 'OPENROUTER_API_KEY', 'SPAR_CONNECTOR_OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY'];
const CLAUDE_PROFILE_VARS = [
  CLAUDE_OAUTH, ...ANTHROPIC_KEYS,
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_GATEWAY',
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_API_BASE_URL',
  'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_BEDROCK_MANTLE_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN', 'ANTHROPIC_FOUNDRY_RESOURCE', 'ANTHROPIC_FOUNDRY_BASE_URL',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH', 'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_SKIP_MANTLE_AUTH',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH',
  'ANTHROPIC_AWS_API_KEY', 'ANTHROPIC_AWS_BASE_URL', 'ANTHROPIC_AWS_WORKSPACE_ID',
  'CLAUDE_CODE_GATEWAY_TOKEN', 'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_GATEWAY_HINT_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'CLAUDE_CODE_API_KEY_HELPER_TTL_MS', 'CLAUDE_CODE_LAUNCHER_RUNS_API_KEY_HELPER',
];
const CODEX_PROFILE_VARS = [
  ...CODEX_KEYS, 'CODEX_ACCESS_TOKEN',
  'OPENAI_BASE_URL', 'CODEX_REFRESH_TOKEN_URL_OVERRIDE', 'CODEX_REVOKE_TOKEN_URL_OVERRIDE', 'CODEX_OSS_BASE_URL',
  'OPENAI_FEDERATION_RULE_ID', 'OPENAI_IDENTITY_TOKEN_FILE',
];
// In code mode (top given), the agents get a PATH worked out once per match and then pinned. A folder
// stays only if it's written in normal form (no . or .. parts), exists at the start, and really lives
// outside both the repo and the temp folders, the places either sandbox lets a turn write. The system
// folders are always added, so the PATH is never empty (an empty PATH makes some tools search the
// current folder).
const SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
// Whether a file is somewhere a code-match turn can write: the repo or a temp folder.
function inWritable(file, top) {
  const real = d => { try { return fs.realpathSync(d); } catch { return null; } };
  return [top, require('os').tmpdir(), '/tmp', '/var/tmp'].map(real).filter(Boolean).some(w => inside(file, w));
}
const pinnedPath = new Map();
function codePath(top) {
  if (pinnedPath.has(top)) return pinnedPath.get(top);
  const sep = IS_WIN ? ';' : ':';
  const keep = [];
  for (const d of (process.env.PATH || '').split(sep)) {
    if (!d || !path.isAbsolute(d)) continue;
    if (d.split(/[\\/]/).some(part => part === '.' || part === '..')) continue;
    // The real path goes on PATH, not the spelling, so a symlink swapped later changes nothing.
    let r; try { r = fs.realpathSync(d); } catch { continue; }
    if (r.includes(sep)) continue;   // a resolved folder name with ":" would split into extra entries
    if (inWritable(path.join(r, 'x'), top)) continue;
    if (!keep.includes(r)) keep.push(r);
  }
  for (const d of SYSTEM_PATH) if (!keep.includes(d)) keep.push(d);
  const out = keep.join(sep);
  pinnedPath.set(top, out);
  return out;
}
// Variables that make a program load extra code at start, or a shell run a file first. In code mode
// they're dropped: Yarn, for one, points NODE_OPTIONS at the repo's .pnp.cjs, which a turn can edit
// before the next launch. Any DYLD_* or LD_* variable goes too.
const LOADER_VARS = ['NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV', 'CLAUDE_ENV_FILE', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME',
  'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB'];
function stripLoaders(env) {
  for (const k of Object.keys(env)) if (LOADER_VARS.includes(k) || /^(DYLD|LD)_/.test(k)) delete env[k];
  return env;
}
function agentEnv(keepKeys, top, config = {}, connector = false) {
  const env = { ...process.env };
  const credentials = connector || top || Object.keys(config).length ? CODE_API_KEY_VARS : keepKeys ? [] : API_KEY_VARS;
  const namedClaude = Object.hasOwn(config, 'CLAUDE_CONFIG_DIR');
  const namedCodex = Object.hasOwn(config, 'CODEX_HOME');
  for (const key of Object.keys(env)) {
    const name = IS_WIN ? key.toUpperCase() : key;
    if ((connector && /(?:API_?KEY|PRIVATE_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION|CUSTOM_HEADERS)/i.test(name)) ||
        credentials.includes(name) || ((connector || namedClaude) && CLAUDE_PROFILE_VARS.includes(name)) ||
        ((connector || namedCodex) && CODEX_PROFILE_VARS.includes(name)) || Object.hasOwn(config, name)) delete env[key];
  }
  Object.assign(env, config);
  if (top) env.PATH = codePath(top);
  if (top || connector) stripLoaders(env);
  return env;
}
function geminiEnv(connector) {
  const env = agentEnv(false, null, undefined, connector);
  for (const key of Object.keys(env)) {
    if ((connector && /^GEMINI_CLI_HOME$/i.test(key)) || /^(?:GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_OAUTH_ACCESS_TOKEN|GOOGLE_GEMINI_BASE_URL|AGY_ADC_AUTH|AGY_LLM_GATEWAY_.*)$/i.test(key)) delete env[key];
  }
  return env;
}
// In a recall match no player launch is told where the hub is. The recall server gets the path on
// its own command line.
function withoutHubDir(env) {
  for (const key of Object.keys(env)) if ((IS_WIN ? key.toUpperCase() : key) === 'SPAR_HUB_DIR') delete env[key];
  return env;
}
// Folders the CLIs or git read settings from must not be somewhere a turn can write.
const CONFIG_DIR_VARS = ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME'];
function writableConfigDirs(top) {
  return CONFIG_DIR_VARS.filter(v => {
    const d = process.env[v]; if (!d) return false;
    // A folder that doesn't exist yet counts by where it would be: a turn could create it.
    let r; try { r = fs.realpathSync(d); } catch { r = path.resolve(d); }
    return inWritable(path.join(r, 'x'), top);
  });
}

// POSIX process groups can outlive their leaders, so signal them whenever the child started.
// wait: for a process 'exit' handler. Nothing asynchronous runs after it, and on Windows a
// taskkill that is still starting would end together with spar.
function killTree(child, wait = false) {
  if (!child?.pid) return;
  const direct = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
  try {
    if (!IS_WIN) process.kill(-child.pid, 'SIGKILL');
    else if (child.exitCode === null) {
      const args = ['/T', '/F', '/PID', String(child.pid)];
      if (!wait) spawn('taskkill', args, { windowsHide: true }).on('error', direct);
      else if (spawnSync('taskkill', args, { windowsHide: true, timeout: 3000 }).error) direct();
    }
  } catch { direct(); }
}

const running = new Set();
process.on('exit', () => { for (const c of running) killTree(c, true); });

// The agent CLIs are resolved once, before the match, and every later call uses that same file.
// Otherwise a turn could put a "codex" into a relative PATH folder and spar would run it next turn.
// The pin is the absolute path found on PATH (not its symlink target: shims like Volta pick the tool by
// the name they're started under); callers check where it really lives. A CLI that is a Node script
// (#!/usr/bin/env node, as npm installs are) is started with Node's real binary, worked out once from
// "/", so a version-manager shim can't pick an interpreter from the repo's settings.
const pinned = {}, interp = {};
function pinCli(bin) {
  const w = which(bin);
  pinned[bin] = w;
  delete interp[bin];
  if (w && !IS_WIN) {
    let head = '';
    try { const fd = fs.openSync(w, 'r'); const b = Buffer.alloc(200); const n = fs.readSync(fd, b, 0, 200, 0); fs.closeSync(fd); head = b.subarray(0, n).toString('utf8'); } catch { /* unreadable */ }
    if (/^#!.*\bnode\b/.test(head.split('\n')[0])) {
      const nodeOnPath = which('node');
      const r = nodeOnPath && require('child_process').spawnSync(nodeOnPath, ['-p', 'process.execPath'], { cwd: '/', env: stripLoaders({ ...process.env }), encoding: 'utf8', timeout: 20000 });
      const real = r && r.status === 0 && r.stdout.trim();
      if (real && path.isAbsolute(real)) interp[bin] = fs.realpathSync(real);
    }
  }
  return pinned[bin];
}
// Every path a pinned launch depends on: the CLI as spelled on PATH (a symlink in a writable folder
// could be swapped), its real file and, for Node scripts, the real node binary.
function pinnedFiles(bin) {
  const out = [];
  if (pinned[bin]) { out.push(pinned[bin]); try { out.push(fs.realpathSync(pinned[bin])); } catch { /* spelled only */ } }
  if (interp[bin]) out.push(interp[bin]);
  return out;
}

function cliVersion(bin) {
  const exe = bin in pinned ? pinned[bin] : which(bin);
  if (!exe) return null;
  const args = ['--version'];
  try {
    const result = IS_WIN
      ? spawnSync([quoteWin(exe), ...args].join(' '), { shell: true, windowsHide: true, encoding: 'utf8', timeout: 3000, env: agentEnv(false, null, undefined, true) })
      : spawnSync(interp[bin] || exe, interp[bin] ? [exe, ...args] : args,
        { cwd: '/', encoding: 'utf8', timeout: 3000, env: agentEnv(false, null, undefined, true) });
    return result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] || null : null;
  } catch { return null; }
}

function runCli(bin, args, { input = '', cwd, env, timeoutMs = 30 * 60 * 1000, onData, onStderr, onChild, signal, guarded = false, nativeWindows = false } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const exe = bin in pinned ? pinned[bin] : which(bin);
    if (!exe) return reject(Object.assign(new Error(`${bin} isn't installed or isn't on your PATH.`), { missing: bin }));
    if (IS_WIN && nativeWindows && !/\.exe$/i.test(exe)) {
      return reject(new Error(`${bin} requires a native executable for connector runs on Windows.`));
    }
    const child = IS_WIN
      ? nativeWindows ? spawn(exe, args, { cwd, env, windowsHide: true })
        : spawn([quoteWin(exe), ...args.map(quoteWin)].join(' '), { cwd, env, shell: true, windowsHide: true })
      : guarded ? spawn(process.execPath, [path.join(__dirname, 'connector-child.js'),
        ...(interp[bin] ? [interp[bin], exe] : [exe]), ...args],
      { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
        : interp[bin] ? spawn(interp[bin], [exe, ...args], { cwd, env, detached: true })
          : spawn(exe, args, { cwd, env, detached: true });
    running.add(child);
    if (onChild) onChild(child);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { stdout += d; if (onData) onData(d); });
    child.stderr.on('data', d => { onStderr?.(d); stderr += d; if (stderr.length > 200000) stderr = stderr.slice(-100000); });
    const timer = setTimeout(() => { killTree(child); reject(Object.assign(new Error(`${bin} timed out after ${Math.round(timeoutMs / 60000)} minutes.`), { timedOut: true })); }, timeoutMs);
    const abort = () => killTree(child);
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', e => { clearTimeout(timer); running.delete(child); signal?.removeEventListener('abort', abort); reject(e); });
    child.on('close', code => {
      clearTimeout(timer); running.delete(child);
      signal?.removeEventListener('abort', abort);
      // Anything the CLI left running in its process group (a turn's background job) ends with it.
      if (!IS_WIN) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* none left */ } }
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => { /* exited early */ });
    child.stdin.end(input, 'utf8');
  });
}

// Code matches run only where both agents' OS sandboxes have passed the release check.
const CODE_PLATFORMS = ['darwin'];

// spar's own git in code mode: one pinned git binary, no shell, no inherited GIT_* settings, bound to
// the checked repo, and no repo hooks, fsmonitor, signing, submodule worktrees or background
// maintenance. Hooks go to /dev/null rather than a temp folder, because both sandboxes can write to
// temp folders.
let gitPath;
function gitBin() {
  if (gitPath === undefined) { const w = which('git'); gitPath = w ? fs.realpathSync(w) : null; }
  return gitPath;
}
// top: in a code match, git gets the same pinned PATH as the agents (git runs helpers such as
// git-lfs from PATH, outside any sandbox) and no loader variables.
// Your global git config is not read either: a .gitattributes a turn writes could otherwise switch on a
// filter you defined globally (nbstripout, git-lfs, an npx tool) and spar's git would run it outside
// the sandbox. The two global settings spar needs to commit the way you would, your global ignore file
// and core.autocrlf, are read once and passed in explicitly.
function gitEnv(top) {
  const env = stripLoaders({ ...process.env });
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('GIT_')) delete env[k];
  if (top) env.PATH = codePath(top);
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_LFS_SKIP_SMUDGE = '1';   // spar's git never downloads LFS content
  env.GIT_NO_LAZY_FETCH = '1';
  return env;
}
const GIT_PRE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
  '-c', 'submodule.recurse=false', '-c', 'diff.ignoreSubmodules=dirty', '-c', 'status.submoduleSummary=false',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.attributesFile=/dev/null'];
// Git LFS is the one filter spar runs: a git-lfs found once (and checked like git), clean side only,
// passed in explicitly because your global config (where LFS is normally set up) is off. git-lfs only
// stores the file under .git/lfs; the settings that make it run other commands come from git config,
// which spar controls.
let lfsPath;
function gitLfsBin() {
  if (lfsPath === undefined) { const w = which('git-lfs'); lfsPath = w ? fs.realpathSync(w) : null; }
  return lfsPath;
}
const shq = x => `'${String(x).replace(/'/g, "'\\''")}'`;
function lfsSettings() {
  const lfs = gitLfsBin();
  return lfs ? ['-c', `filter.lfs.clean=${shq(lfs)} clean -- %f`, '-c', 'filter.lfs.required=true'] : [];
}
let globalKept;
function globalGitSettings() {
  if (globalKept) return globalKept;
  globalKept = [];
  const exe = gitBin(); if (!exe) return globalKept;
  const env = stripLoaders({ ...process.env });
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('GIT_')) delete env[k];
  const get = key => { const r = require('child_process').spawnSync(exe, ['config', '--global', '--get', key], { cwd: '/', env, encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : ''; };
  const home = require('os').homedir();
  let excludes = get('core.excludesFile').replace(/^~(?=\/|$)/, home);
  if (!excludes) excludes = path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'git', 'ignore');
  if (path.isAbsolute(excludes) && fs.existsSync(excludes)) globalKept.push('-c', `core.excludesFile=${excludes}`);
  const crlf = get('core.autocrlf');
  if (/^(true|false|input)$/i.test(crlf)) globalKept.push('-c', `core.autocrlf=${crlf}`);
  return globalKept;
}
// top: the repo checkRepoConfig validated. Every call names its .git folder and worktree explicitly,
// so nothing a turn adds below the top (a nested repo, say) changes which config git reads.
function gitSafe(args, top, input) {
  return new Promise(resolve => {
    const exe = gitBin();
    if (!exe) return resolve({ code: 127, out: '', err: "git isn't installed or isn't on your PATH.", raw: '', buf: Buffer.alloc(0) });
    const bind = top ? [`--git-dir=${path.join(top, '.git')}`, `--work-tree=${top}`] : [];
    const child = spawn(exe, [...GIT_PRE, ...globalGitSettings(), ...lfsSettings(), ...bind, ...args], { cwd: top || '/', env: gitEnv(top), windowsHide: true });
    // Collect bytes and decode once, so a character split across chunks (or a non-UTF-8 path) survives.
    const outB = [], errB = [];
    child.stdout.on('data', d => outB.push(d)); child.stderr.on('data', d => errB.push(d));
    child.stdin.on('error', () => { /* exited early */ });
    child.stdin.end(input || '');
    child.on('error', e => resolve({ code: 127, out: '', err: e.message, raw: '', buf: Buffer.alloc(0) }));
    child.on('close', code => {
      const buf = Buffer.concat(outB), raw = buf.toString('utf8');
      resolve({ code, out: raw.trim(), err: Buffer.concat(errB).toString('utf8').trim(), raw, buf });
    });
  });
}

// Repo config keys spar accepts in code mode. Anything else (include, filter, diff, alias, hook,
// sshCommand, pager, other extensions...) is refused, even if it was there before the match.
const CONFIG_KEYS = new Set(['core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.logallrefupdates', 'core.ignorecase',
  'core.precomposeunicode', 'core.symlinks', 'core.autocrlf', 'core.eol', 'core.safecrlf', 'core.hookspath', 'core.fsmonitor',
  'user.name', 'user.email', 'lfs.repositoryformatversion', 'extensions.objectformat']);
const CONFIG_PATTERNS = [/^remote\..+\.(url|pushurl|fetch)$/, /^branch\..+\.(remote|merge|rebase)$/];
function configKeyAllowed(key, value) {
  const k = key.toLowerCase();
  if (k === 'core.bare') return String(value).toLowerCase() === 'false';
  return CONFIG_KEYS.has(k) || CONFIG_PATTERNS.some(re => re.test(k));
}

// The repo top that holds a real .git folder, found without running git.
function findRepoTop(cwd) {
  let dir = fs.realpathSync(cwd);
  for (;;) {
    let st = null;
    try { st = fs.lstatSync(path.join(dir, '.git')); } catch { /* keep looking */ }
    if (st) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// Whether file is inside dir, by filesystem identity rather than spelling (macOS folders are
// usually case-insensitive, and a folder can be named "..tools").
function inside(file, dir) {
  let d;
  try { d = fs.statSync(dir); } catch { return false; }
  let cur = path.dirname(file);
  for (;;) {
    try { const st = fs.statSync(cur); if (st.dev === d.dev && st.ino === d.ino) return true; } catch { /* keep going */ }
    const up = path.dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}

// spar's git commands need git 2.26 or later (git add --pathspec-from-file).
let gitVersionOk;
async function checkGitVersion() {
  if (gitVersionOk === undefined) {
    const v = await gitSafe(['--version']);
    const m = /(\d+)\.(\d+)/.exec(v.out || '');
    gitVersionOk = !!m && (+m[1] > 2 || (+m[1] === 2 && +m[2] >= 26));
  }
  if (!gitVersionOk) throw new Error('Code matches need git 2.26 or later. Update git, then try again.');
}

// Claude Code's organisation (managed) policy overrides spar's sandbox settings, and spar can't read
// the policy Claude Code actually applies. So if any managed source spar can see is present, code mode
// stops unless you pass --allow-managed-claude. Not seeing one doesn't prove there's none (a policy
// helper or settings delivered from the server in this run leave no file).
function managedClaudeSources(profileDir) {
  const os_ = require('os'), user = os_.userInfo().username;
  const configDir = profileDir || process.env.CLAUDE_CONFIG_DIR || path.join(os_.homedir(), '.claude');
  const list = [
    '/Library/Application Support/ClaudeCode/managed-settings.json',
    '/Library/Application Support/ClaudeCode/managed-settings.d',
    '/Library/Application Support/ClaudeCode/managed-mcp.json',
    '/Library/Managed Preferences/com.anthropic.claudecode.plist',
    `/Library/Managed Preferences/${user}/com.anthropic.claudecode.plist`,
    path.join(configDir, 'remote-settings.json'),
    // Extra paths for spar's own tests. They add to the list above and never replace it.
    ...(process.env.SPAR_MANAGED_PATHS || '').split(path.delimiter).filter(Boolean),
  ];
  return list.filter(f => fs.existsSync(f) && !emptyPolicyFile(f));
}

// Claude Code now writes an empty remote-settings.json ({}) for ordinary accounts. A regular file whose whole
// content is an empty JSON object sets nothing, so it cannot override spar's sandbox settings. Anything else,
// including folders, unreadable files, other JSON and plists, still counts as a managed source.
function emptyPolicyFile(f) {
  try {
    const st = fs.lstatSync(f);
    if (!st.isFile() || st.size > 64) return false;
    const value = JSON.parse(fs.readFileSync(f, 'utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;
  } catch { return false; }
}

// Run before spar's first git command in the repo and again before every add and commit.
async function checkRepoConfig(top) {
  let st;
  try { st = fs.lstatSync(path.join(top, '.git')); } catch { st = null; }
  if (!st || !st.isDirectory()) throw new Error("Code matches need a normal git repository with its own .git folder (not a linked worktree or submodule).");
  // commondir would point git at another repository's config and objects.
  let cs; try { cs = fs.lstatSync(path.join(top, '.git', 'config')); } catch { cs = null; }
  if (cs && !cs.isFile()) throw new Error("This repo's .git/config isn't a plain file (a symlink?), which spar doesn't allow in code matches.");
  if (fs.existsSync(path.join(top, '.git', 'commondir'))) throw new Error("This repo's .git folder points at another repository (.git/commondir), which spar doesn't allow in code matches.");
  const exe = gitBin();
  if (!exe) throw new Error("git isn't installed or isn't on your PATH.");
  if (inside(exe, top)) throw new Error(`The git on your PATH (${exe}) is inside this repository. spar won't run it.`);
  if (inWritable(exe, top)) throw new Error(`The git on your PATH (${exe}) is in a temp folder the agents can write to. spar won't run it.`);
  const lfs = gitLfsBin();
  if (lfs && inWritable(lfs, top)) throw new Error(`The git-lfs on your PATH (${lfs}) is inside this repository or a temp folder. spar won't run it.`);
  await checkGitVersion();
  const r = await gitSafe(['config', '--file', path.join(top, '.git', 'config'), '--no-includes', '--null', '--list']);
  if (r.code !== 0) throw new Error(`spar couldn't read this repo's git config: ${r.err}`);
  for (const entry of r.raw.split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    const key = nl < 0 ? entry : entry.slice(0, nl), value = nl < 0 ? '' : entry.slice(nl + 1);
    if (!configKeyAllowed(key, value)) throw new Error(`This repo's git config sets ${key}, which spar doesn't allow in code matches. Remove it from .git/config, or run without --code.`);
  }
}

module.exports = { IS_WIN, CLAUDE_PROFILE_VARS, CODEX_PROFILE_VARS, CODE_PLATFORMS, which, runCli, cliVersion, gitSafe, checkRepoConfig, findRepoTop, configKeyAllowed, inside, inWritable, pinCli, pinnedFiles, writableConfigDirs, managedClaudeSources, gitLfsBin, agentEnv, geminiEnv, withoutHubDir, killTree };
