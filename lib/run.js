'use strict';
// Running the official agent CLIs (Claude Code, Codex) and small helpers like git.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { randomBytes } = require('crypto');

const { turnProcesses } = require('./turn-processes');
const { createUsage, paidEvent } = require('./usage');
const { codexTelemetry } = require('./codex-telemetry');

const IS_WIN = process.platform === 'win32';

// An absolute path to an executable file, so changing a child's cwd can't change which binary runs.
// PATH takes priority over the Windows WinGet fallback for agy. The current folder is never searched on its own:
// cmd.exe looks there first and a POSIX shell reads an empty PATH entry as it, but spar does neither
// (empty entries are skipped). A relative entry the user wrote on PATH ("tools", ".") is resolved from
// the current folder, as a shell would, and pinned to that absolute path. Where code matches run
// (macOS only today), they refuse any pinned file inside the repo or a temp folder, so that case fails
// loudly there. On Windows code matches don't run yet; a PATH folder written in quotes counts without
// them, and an empty PATHEXT entry is ignored, so the extensionless sh script npm writes beside a .cmd
// shim is never picked.
// A host app (a launch agent, a desktop chat app) can start spar with a short PATH. The player CLIs'
// installers use this folder, so it is searched after PATH for them and for the node they may need.
// null without an absolute home: a relative one would name a folder inside the current folder.
// A code match uses it only under the same rule as every PATH folder (codePath).
const localBin = () => {
  // It can also throw: Node 22 and 24 on Windows do when USERPROFILE is empty.
  let home;
  try { home = os.homedir(); } catch { return null; }
  return path.isAbsolute(home) ? path.resolve(home, '.local', 'bin') : null;
};
const LOCAL_BINS = new Set(['claude', 'codex', 'agy', 'node']);
// What a refused code match is told to do about a program the agents could change.
const WRITABLE_WAY_OUT = 'Install it outside this project, or run the match from a repository that does not contain your home folder.';

// top: the repo of a code match. There node, which spar itself runs while it pins a CLI, and the
// folders spar adds on its own come only from where no turn can write. A CLI found on PATH is still
// returned, so the match can say why it refuses it.
function which(bin, top = null) {
  const sep = IS_WIN ? ';' : ':';
  const exts = IS_WIN ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean).map(e => e.toLowerCase()) : [''];
  const dirs = (process.env.PATH || '').split(sep);
  const search = folders => {
    for (let dir of folders) {
      if (IS_WIN) dir = dir.replace(/^"(.*)"$/, '$1');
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
  };
  // PATH first, then on Windows the newest WinGet agy, then ~/.local/bin.
  if (top && bin === 'node') return search(codePath(top).split(sep));
  const onPath = search(dirs);
  if (onPath) return onPath;
  const winget = IS_WIN && bin === 'agy' && wingetAgy(process.env.LOCALAPPDATA);
  if (winget) {
    const dir = top ? guardedDir(path.dirname(winget), top) : path.dirname(winget);
    if (dir) return path.join(dir, path.basename(winget));
  }
  let local = LOCAL_BINS.has(bin) && localBin();
  if (local && top) {
    // Only as the match's pinned PATH has it: resolved, checked, and there from the start.
    const dir = guardedDir(local, top);
    local = dir && codePath(top).split(sep).includes(dir) ? dir : null;
  }
  return local ? search([local]) : null;
}

function wingetAgy(root) {
  if (!root || !path.isAbsolute(root)) return null;
  const packages = path.join(root, 'Microsoft', 'WinGet', 'Packages');
  let names;
  try { names = fs.readdirSync(packages); } catch { return null; }
  let newest = null, latest = -Infinity;
  for (const name of names) {
    if (!/^Google\.AntigravityCLI_/i.test(name)) continue;
    const dir = path.join(packages, name);
    const exe = path.join(dir, 'agy.exe');
    try {
      const time = fs.statSync(dir).mtimeMs;
      if (time > latest && fs.statSync(exe).isFile()) {
        newest = exe;
        latest = time;
      }
    } catch { /* Missing or inaccessible package. */ }
  }
  return newest;
}

// On Windows spar never starts a CLI through cmd.exe (no shell: true), so no argument is ever read
// for %VAR%, &, |, ^ or quotes. A real .exe is started directly. An npm .cmd shim is read: if it runs
// a Node script, spar starts that script with node; if it runs a native .exe inside its package folder
// (as Claude Code 2.1.300's npm shim does), spar starts that .exe directly. A launch line spar doesn't
// recognise is refused. Node itself refuses to start a .cmd or .bat without a shell (CVE-2024-27980).
// Only the line ending in %* (and the SET "_prog=..." lines) is read. Other lines, such as one that
// sets a variable, exits early or runs another command first, are ignored: spar runs only the target
// named on the launch line.
//
// npm's cmd-shim has written these layouts. For a Node script, the older one:
//   "%~dp0\node.exe"  "%~dp0\node_modules\pkg\cli.js" %*
//   node  "%~dp0\node_modules\pkg\cli.js" %*
// an intermediate one, and the current one, where _prog is set to "%dp0%\node.exe" or "node":
//   "%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*
//   endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*
// and for a package whose bin is a native .exe:
//   "%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*
// Refused on purpose: a shim with Node options before the script (npm copies them from a shebang such
// as "#!/usr/bin/env node --no-warnings"), because spar won't pass options to its own Node, a shim
// that passes extra arguments, a shim that starts a .exe outside its package folder, or any other target.
// The target path may not hold ":" (a drive or an alternate data stream) or "/". Path parts ending in
// a space or dot are refused, and ".." is allowed only as the very first part, once, as in
// node_modules\.bin shims ("%dp0%\..\pkg\cli.js"). For a .exe target, ".." is accepted only when the
// shim itself sits in node_modules\.bin, and the resolved .exe must really live inside that package.
// Returns { kind: 'node' | 'exe', target } relative to the shim's folder (with backslashes), or null.
const SHIM_PREFIX = '(?:endLocal\\s*&\\s*goto\\s+#_undefined_#\\s+2>NUL\\s*\\|\\|\\s*title\\s+%COMSPEC%\\s*&\\s*)?@?';
const SHIM_RUN = new RegExp(`^${SHIM_PREFIX}(?:"%_prog%"|"%~dp0\\\\node\\.exe"|"%dp0%\\\\node\\.exe"|node)\\s+"(?:%~dp0|%dp0%)\\\\([^"%!^&|<>:/\\r\\n]+)"\\s+%\\*\\s*$`, 'i');
const SHIM_EXE = new RegExp(`^${SHIM_PREFIX}"(?:%~dp0|%dp0%)\\\\([^"%!^&|<>:/\\r\\n]+\\.exe)"\\s+%\\*\\s*$`, 'i');
const SHIM_PROG = /^\s*@?SET\s+"_prog=([^"]*)"\s*$/i;
// For a .exe target, the path must sit inside a package folder next to the shim: node_modules\<pkg>\...
// (global npm install) or ..\<pkg>\... (node_modules\.bin). Scoped packages use two parts (@scope\pkg).
function shimPackageParts(parts) {
  const first = parts[0];
  if (first !== '..' && first.toLowerCase() !== 'node_modules') return null;
  const scope = parts[1] && parts[1].startsWith('@');
  if (scope && parts[1].length < 2) return null;
  if (!scope && parts[1]?.toLowerCase() === '.bin') return null;
  const pkgLen = scope ? 3 : 2;
  if (parts.length <= pkgLen) return null;
  return parts.slice(0, pkgLen);
}
function parseCmdShim(text) {
  let found = null, usesProg = false, progs = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const prog = SHIM_PROG.exec(line);
    if (prog) {
      if (!/^(?:%dp0%\\node\.exe|node)$/i.test(prog[1])) return null;   // a shim for sh, python and so on
      progs++;
      continue;
    }
    if (!line.includes('%*')) continue;
    let m = SHIM_RUN.exec(line), kind = 'node';
    if (!m) { m = SHIM_EXE.exec(line); kind = 'exe'; }
    if (!m) return null;                      // a launch line spar can't read: refuse, never guess
    if (kind === 'node' && /%_prog%/i.test(line)) usesProg = true;
    const rel = m[1].replace(/[\\]+$/, '');
    const parts = rel.split('\\').filter(Boolean);
    if (!parts.length || parts.some((part, i) => (part !== '..' || i !== 0) && (/^\.+$/.test(part) || /[\s.]$/.test(part)))) return null;
    // Node scripts can use ..\x.js from any shim folder because PATH already trusts that folder.
    // Only .exe targets must stay inside their package.
    if (kind === 'exe' && !shimPackageParts(parts)) return null;
    if (found !== null && (found.kind !== kind || found.target.toLowerCase() !== rel.toLowerCase())) return null;
    found = { kind, target: rel };
  }
  if (usesProg && !progs) return null;
  return found;
}
// How to start one CLI on Windows without a shell: { command, prefix }, where prefix goes before the
// CLI's own arguments. Throws a plain message when spar can't be sure.
function windowsLaunch(file, node = process.execPath) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.exe') return { command: file, prefix: [] };
  if (ext === '.cmd' || ext === '.bat') {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { text = null; }
    const parsed = text === null ? null : parseCmdShim(text);
    if (parsed) {
      const shimDir = path.dirname(file);
      const parts = parsed.target.split('\\').filter(Boolean);
      const resolved = path.resolve(shimDir, ...parts);
      let isFile = false;
      try { isFile = fs.statSync(resolved).isFile(); } catch { /* missing */ }
      if (isFile && parsed.kind === 'node') return { command: node, prefix: [resolved] };
      if (isFile && parsed.kind === 'exe') {
        const pkgParts = shimPackageParts(parts);
        const inDotBin = parts[0] !== '..' || (path.basename(shimDir).toLowerCase() === '.bin' && path.basename(path.dirname(shimDir)).toLowerCase() === 'node_modules');
        const pkgDir = pkgParts && inDotBin ? path.resolve(shimDir, ...pkgParts) : null;
        let inPkg = false;
        try {
          if (pkgDir && fs.statSync(pkgDir).isDirectory()) {
            const realExe = fs.realpathSync(resolved), realPkg = fs.realpathSync(pkgDir);
            const rel = path.relative(realPkg, realExe);
            inPkg = !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && inside(realExe, realPkg);
          }
        } catch { /* unreadable */ }
        if (inPkg) return { command: resolved, prefix: [] };
      }
    }
    throw Object.assign(new Error(`spar can't tell which program ${file} starts, so it won't run it. spar only starts a .exe, or an npm .cmd shim that runs one Node script (with no Node options) or a .exe inside its package folder, and never goes through cmd.exe. A shim that passes Node options or points outside its package is refused too. If the CLI has its own .exe, put that folder first on your PATH. Otherwise reinstall the CLI with npm.`), { unresolvable: file });
  }
  throw Object.assign(new Error(`spar won't start ${file}: on Windows it only starts a .exe, or an npm .cmd shim for a Node script or package .exe.`), { unresolvable: file });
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
const SYSTEM_PATH = IS_WIN ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
// Whether a file is somewhere a code-match turn can write: the repo or a temp folder.
function inWritable(file, top) {
  const real = d => { try { return fs.realpathSync(d); } catch { return null; } };
  return [top, require('os').tmpdir(), '/tmp', '/var/tmp'].map(real).filter(Boolean).some(w => inside(file, w));
}
// The one answer to "who can write to this folder?" for every folder a code match takes programs
// from: its real path when no turn can write there, otherwise null (also when it isn't there).
function guardedDir(dir, top) {
  let real; try { real = fs.realpathSync(dir); } catch { return null; }
  return inWritable(path.join(real, 'x'), top) ? null : real;
}
const pinnedPath = new Map();
// Marks a code match's environment. Copies made with spread keep it, and no child process sees it.
const CODE_MATCH = Symbol('spar.codeMatch');
function codePath(top) {
  if (pinnedPath.has(top)) return pinnedPath.get(top);
  const sep = IS_WIN ? ';' : ':';
  const keep = [];
  // The real path goes on PATH, not the spelling, so a symlink swapped later changes nothing.
  const add = d => {
    if (!d || !path.isAbsolute(d)) return;
    if (d.split(/[\\/]/).some(part => part === '.' || part === '..')) return;
    const r = guardedDir(d, top);
    // A resolved folder name with ":" would split into extra entries.
    if (r && !r.includes(sep) && !keep.includes(r)) keep.push(r);
  };
  (process.env.PATH || '').split(sep).forEach(add);
  for (const d of SYSTEM_PATH) if (!keep.includes(d)) keep.push(d);
  add(localBin());   // last, so it never comes before a system tool
  const out = keep.join(sep);
  pinnedPath.set(top, out);
  return out;
}
// Variables that make a program load extra code at start, or a shell run a file first. In code mode
// they're dropped: Yarn, for one, points NODE_OPTIONS at the repo's .pnp.cjs, which a turn can edit
// before the next launch. Any DYLD_* or LD_* variable goes too.
const LOADER_VARS = ['NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV', 'CLAUDE_ENV_FILE', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME',
  'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB'];
// Windows variable names ignore case, so there Node_Options counts as NODE_OPTIONS.
function stripLoaders(env, win = IS_WIN) {
  for (const k of Object.keys(env)) {
    const name = win ? k.toUpperCase() : k;
    if (LOADER_VARS.includes(name) || /^(DYLD|LD)_/.test(name)) delete env[k];
  }
  return env;
}

function safeGitPair(key, value, win) {
  if (typeof key !== 'string' || typeof value !== 'string') return false;
  switch (key.toLowerCase()) {
    case 'core.longpaths':
      return /^(?:true|false|yes|no|on|off|0|1)$/i.test(value);
    case 'init.defaultbranch':
      // Git branch syntax, with spar's length limit and ban on @ anywhere in the name.
      return /^.{1,100}$/su.test(value) && value !== 'HEAD' && !value.startsWith('-') &&
        !/[\x00-\x20\x7f@~^:?*\[\\]/.test(value) &&
        !value.includes('..') && !value.endsWith('.') &&
        value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
    case 'safe.directory':
      // An empty value clears the list an earlier config file built. Dropping it would trust more.
      if (value === '*' || value === '') return true;
      // A drive prefix is the only colon allowed. Reject userinfo and URL parameters.
      return (path.posix.isAbsolute(value) || (win && path.win32.isAbsolute(value))) &&
        !value.includes('://') && !/[\x00-\x1f\x7f-\x9f?#:=]/.test(win ? value.replace(/^[a-z]:/i, '') : value);
    default:
      return false;
  }
}

// Only a default-profile chat environment prepared with --use-api-keys may
// carry provider keys. Raw environments and copies have no such permission.
const apiKeyEnvironments = new WeakSet();
function playerEnv(source = process.env, bin, win = IS_WIN, sandboxed = false) {
  const allowed = sandboxed || !apiKeyEnvironments.has(source) ? [] :
    bin === 'claude' ? ANTHROPIC_KEYS : bin === 'codex' ? CODEX_KEYS : [];
  const env = { ...source };
  const git = new Map();
  const own = bin === 'claude' ? [...CLAUDE_PROFILE_VARS, 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE', 'CLAUDE_CODE_SESSION_ACCESS_TOKEN'] : bin === 'codex' ? CODEX_PROFILE_VARS : [];
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (name.startsWith('GIT_CONFIG_') && (win || name === key)) git.set(name, env[key]);
    if ((bin !== 'claude' && CLAUDE_PROFILE_VARS.includes(name)) ||
        (bin !== 'codex' && CODEX_PROFILE_VARS.includes(name)) ||
        /^(?:(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN|SSH_AUTH_SOCK|SSH_AGENT_PID|GOOGLE_APPLICATION_CREDENTIALS|NPM_TOKEN|GIT_TERMINAL_PROMPT)$/.test(name) ||
        /^(?:AWS_|GIT_CREDENTIAL|GCM_|GIT_ASKPASS|SSH_ASKPASS|VSCODE_GIT_ASKPASS|GIT_CONFIG(?:_|$))/.test(name) ||
        /^(?:GIT_SSH|GIT_SSH_COMMAND|GIT_PROXY_COMMAND|GIT_EXTERNAL_DIFF|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_PAGER)$/.test(name) ||
        ((name.endsWith('_API_KEY') || name === 'ANTHROPIC_AUTH_TOKEN') && !allowed.includes(win ? name : key)) ||
        (/_(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|AUTHTOKEN)$/.test(name) && !own.includes(name))) delete env[key];
  }
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
    const file = git.get(key);
    if (file === '' || file === '/dev/null' || (win && /^(?:\\\\\.\\)?nul$/i.test(file))) env[key] = file;
  }
  if (git.has('GIT_CONFIG_NOSYSTEM')) env.GIT_CONFIG_NOSYSTEM = git.get('GIT_CONFIG_NOSYSTEM');
  const count = git.get('GIT_CONFIG_COUNT');
  // Scan present indices only. Git uses a signed int and the reset needs one slot.
  const indices = [];
  if (/^(0|[1-9]\d*)$/.test(count) && Number(count) < 2147483647) {
    for (const name of git.keys()) {
      const match = /^GIT_CONFIG_KEY_(0|[1-9]\d*)$/.exec(name);
      if (match && Number(match[1]) < Number(count)) indices.push(Number(match[1]));
    }
  }
  let index = 0;
  for (const i of indices.sort((a, b) => a - b)) {
    const key = git.get('GIT_CONFIG_KEY_' + i);
    const value = git.get('GIT_CONFIG_VALUE_' + i);
    if (!safeGitPair(key, value, win)) continue;
    env['GIT_CONFIG_KEY_' + index] = key;
    env['GIT_CONFIG_VALUE_' + index] = value;
    index++;
  }
  // An empty helper resets Git's accumulated list, including global and repo helpers.
  return Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: 'credential.helper', [`GIT_CONFIG_VALUE_${index}`]: '',
  });
}

// source and win exist for the tests: a made-up environment, read the way Windows would read it.
function agentEnv(keepKeys, top, config = {}, connector = false, { source = process.env, win = IS_WIN } = {}) {
  const env = { ...source };
  const geminiCredentials = require('./api-providers').getProvider('gemini').shellCredentials;
  const credentials = connector || top || Object.keys(config).length ? CODE_API_KEY_VARS : keepKeys ? [] : API_KEY_VARS;
  const namedClaude = Object.hasOwn(config, 'CLAUDE_CONFIG_DIR');
  const namedCodex = Object.hasOwn(config, 'CODEX_HOME');
  const CODE_TOKEN_VARS = ['CLAUDE_CODE_OAUTH_REFRESH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR','CLAUDE_CODE_GATEWAY_TOKEN','CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR','CLAUDE_CODE_SESSION_ACCESS_TOKEN','ANTHROPIC_CUSTOM_HEADERS','ANTHROPIC_IDENTITY_TOKEN','ANTHROPIC_IDENTITY_TOKEN_FILE','ANTHROPIC_FOUNDRY_API_KEY','ANTHROPIC_FOUNDRY_AUTH_TOKEN','ANTHROPIC_AWS_API_KEY','AWS_BEARER_TOKEN_BEDROCK','CODEX_ACCESS_TOKEN','OPENAI_IDENTITY_TOKEN_FILE'];
  for (const key of Object.keys(env)) {
    const name = win ? key.toUpperCase() : key;
    if ((connector && /(?:API_?KEY|PRIVATE_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION|CUSTOM_HEADERS)/i.test(name)) ||
        geminiCredentials.test(name) || credentials.includes(name) || ((connector || namedClaude) && CLAUDE_PROFILE_VARS.includes(name)) ||
        ((connector || namedCodex) && CODEX_PROFILE_VARS.includes(name)) || Object.hasOwn(config, name) || (top && CODE_TOKEN_VARS.includes(name))) delete env[key];
  }
  Object.assign(env, config);
  if (top) { env.PATH = codePath(top); env[CODE_MATCH] = true; }
  if (top || connector) stripLoaders(env, win);
  else if (keepKeys && !Object.keys(config).length) apiKeyEnvironments.add(env);
  return env;
}
// What every agy launch of a code match (top given) loses, the sign-in check as well as the turn: the
// ssh-agent socket, Google Cloud project and Vertex routing, the person's own proxies (a turn
// reaches only spar's own proxy), also under the names npm gives them (npm_config_https_proxy, whose address can
// hold a password), and GEMINI_CLI_HOME (the sandbox profile's state folder is always under your home
// folder, so every agy launch of the match must use that one too).
const GEMINI_CODE_STRIP_VARS = /^(?:SSH_AUTH_SOCK|SSH_AGENT_PID|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_PROJECT_ID|GOOGLE_CLOUD_LOCATION|GOOGLE_GENAI_USE_VERTEXAI|GEMINI_CLI_HOME|(?:HTTP|HTTPS|ALL|FTP|NO)_PROXY|npm_config_(?:(?:https?[-_])?proxy|no[-_]?proxy))$/i;
function geminiEnv(connector = false, top = null) {
  const env = agentEnv(false, top, undefined, connector);
  for (const key of Object.keys(env)) {
    // agy never needs the ssh agent, so it is removed from every launch (sign-in, usage, chat and code).
    if ((connector && /^GEMINI_CLI_HOME$/i.test(key)) || (top && GEMINI_CODE_STRIP_VARS.test(key)) || /^(?:SSH_AUTH_SOCK|SSH_AGENT_PID)$/i.test(key) ||
        /^(?:GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_OAUTH_ACCESS_TOKEN|GOOGLE_GEMINI_BASE_URL|AGY_ADC_AUTH|AGY_LLM_GATEWAY_.*)$/i.test(key)) delete env[key];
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
const CONFIG_DIR_VARS = ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'XDG_CONFIG_HOME'];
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
function killTree(child, wait = false, until) {
  if (!child?.pid) return;
  const job = windowsConnectorJobs.get(child);
  // Never taskkill a job turn: the guard has to list its processes while they are there, to wait for them.
  // At spar's own exit the guard goes too, and closing the job ends them.
  if (job) return job.stop();
  const tracker = turnTrackers.get(child);
  try {
    if (tracker) {
      // The player stops at once, and parent links stay readable until everything it started is found.
      try { process.kill(-child.pid, 'SIGSTOP'); } catch { /* gone */ }
      // A breached turn asks again for every line it still sends. Once all is gone, only its close looks again.
      if (!tracker.ended) tracker.ended = tracker.end(until);
    }
  } finally { killGroup(child, wait); }
}

function killGroup(child, wait) {
  const direct = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
  try {
    if (!IS_WIN) process.kill(-child.pid, 'SIGKILL');
    else if (child.exitCode === null) {
      const taskkill = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const args = ['/T', '/F', '/PID', String(child.pid)];
      if (!wait) spawn(taskkill, args, { windowsHide: true }).on('error', direct);
      else if (spawnSync(taskkill, args, { windowsHide: true, timeout: 3000 }).error) direct();
    }
  } catch { direct(); }
}

const windowsConnectorJobs = new WeakMap();
const turnTrackers = new WeakMap();
const scopedTurn = new (require('node:async_hooks').AsyncLocalStorage)();
const running = new Set();

function liveMember(stat, group) {
  // comm can contain spaces and even closing parentheses.
  const [state, , pgid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return Number(pgid) === group && state !== 'Z';
}

function remaining(until) {
  const ms = until - Date.now();
  if (ms <= 0) throw new Error('Cleanup timed out after 10 seconds.');
  return ms;
}

function groupHasWriter(pid, until = Infinity) {
  const timeout = Math.min(1000, remaining(until));
  if (process.platform === 'linux') {
    const end = Math.min(until, Date.now() + timeout);
    for (const name of fs.readdirSync('/proc')) {
      if (Date.now() >= end) return true;
      if (!/^\d+$/.test(name)) continue;
      try {
        if (liveMember(fs.readFileSync('/proc/' + name + '/stat', 'utf8'), pid)) return true;
      } catch (error) {
        if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
      }
    }
    return false;
  }
  if (process.platform !== 'darwin') return true;
  const ps = spawnSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
  if (ps.status !== 0) return true;
  return ps.stdout.split('\n').some(line => {
    const [group, state] = line.trim().split(/\s+/);
    return Number(group) === pid && !state?.startsWith('Z');
  });
}

async function confirmGroupExit(pid, turn) {
  const until = turn.cleanupUntil ?? Date.now() + 10000;
  while (true) {
    remaining(until);
    try { process.kill(-pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') { remaining(until); return; }
      if (error.code !== 'EPERM') throw error;
    }
    const writer = groupHasWriter(pid, until);
    const left = remaining(until);
    if (!writer) return;
    await new Promise(resolve => setTimeout(resolve, Math.min(25, left)));
  }
}
const paidTurns = new Set();
function killRunning() {
  const until = Date.now() + 3000;   // shared, so several players still stop within seconds
  for (const c of running) killTree(c, true, until);
  running.clear();
}
process.on('exit', () => {
  killRunning();
  for (const paid of paidTurns) { try { paid.exit(); } catch { /* it stays set aside until the plan limit resets */ } }
});

// The agent CLIs are resolved once, before the match, and every later call uses that same file.
// Otherwise a turn could put a "codex" into a relative PATH folder and spar would run it next turn.
// The pin is the absolute path found on PATH (not its symlink target: shims like Volta pick the tool by
// the name they're started under); callers check where it really lives. A CLI that is a Node script
// (#!/usr/bin/env node, as npm installs are) is started with Node's real binary, worked out once from
// "/", so a version-manager shim can't pick an interpreter from the repo's settings.
// On Windows an npm .cmd shim is pinned as process.execPath plus the script the shim names (script),
// or directly as the package .exe it names (target), and a CLI that can't be resolved that way makes
// pinCli throw instead of pinning anything.
const pinned = {}, interp = {}, script = {}, target = {}, scripted = {};
function pinCli(bin, top = null) {
  const w = which(bin, top);
  delete pinned[bin];
  delete interp[bin];
  delete script[bin];
  delete target[bin];
  delete scripted[bin];
  if (w && IS_WIN) {
    const launch = windowsLaunch(w);   // throws for a CLI spar can't start without cmd.exe
    if (launch.prefix.length) { interp[bin] = launch.command; script[bin] = launch.prefix[0]; }
    else if (launch.command !== w) target[bin] = launch.command;
  }
  pinned[bin] = w;
  if (w && !IS_WIN) {
    let head = '';
    try { const fd = fs.openSync(w, 'r'); const b = Buffer.alloc(200); const n = fs.readSync(fd, b, 0, 200, 0); fs.closeSync(fd); head = b.subarray(0, n).toString('utf8'); } catch { /* unreadable */ }
    scripted[bin] = head.startsWith('#!');
    if (/^#!.*\bnode\b/.test(head.split('\n')[0])) {
      const nodeOnPath = which('node', top);
      // Its folder passed, but the file may be a link to somewhere a turn can write: check before running it.
      if (top && nodeOnPath && inWritable(fs.realpathSync(nodeOnPath), top)) {
        pinned[bin] = null;
        throw Object.assign(new Error(`The node on your PATH (${nodeOnPath}) points into a folder the agents can write to. spar won't run it. ${WRITABLE_WAY_OUT}`),
          { unresolvable: nodeOnPath, writable: true });
      }
      const r = nodeOnPath && require('child_process').spawnSync(nodeOnPath, ['-p', 'process.execPath'], { cwd: '/', env: Object.assign(stripLoaders(playerEnv()), top && { PATH: codePath(top) }), encoding: 'utf8', timeout: 20000 });
      const real = r && r.status === 0 && r.stdout.trim();
      if (real && path.isAbsolute(real)) interp[bin] = fs.realpathSync(real);
    }
  }
  return pinned[bin];
}
// Whether the pinned CLI is a script (a version manager's shim, a wrapper), not the program itself.
const pinnedScript = bin => Boolean(scripted[bin]);
// Every path a pinned launch depends on: the CLI as spelled on PATH (a symlink in a writable folder
// could be swapped), its real file and, for shimmed CLIs, the real node binary, script or package .exe.
function pinnedFiles(bin) {
  const out = [];
  if (pinned[bin]) { out.push(pinned[bin]); try { out.push(fs.realpathSync(pinned[bin])); } catch { /* spelled only */ } }
  if (interp[bin]) out.push(interp[bin]);
  if (script[bin]) { out.push(script[bin]); try { out.push(fs.realpathSync(script[bin])); } catch { /* spelled only */ } }
  if (target[bin]) { out.push(target[bin]); try { out.push(fs.realpathSync(target[bin])); } catch { /* spelled only */ } }
  return out;
}

// What to start for a CLI: { command, prefix }, or null when it isn't installed. Throws on Windows for
// a CLI spar can't start without cmd.exe.
function cliLaunch(bin) {
  if (bin in pinned) {
    const exe = pinned[bin];
    if (!exe) return null;
    if (interp[bin]) return { command: interp[bin], prefix: [script[bin] || exe] };
    return { command: target[bin] || exe, prefix: [] };
  }
  const exe = which(bin);
  if (!exe) return null;
  return IS_WIN ? windowsLaunch(exe) : { command: exe, prefix: [] };
}
// The exact spawn call for a launch. shell is always false: arguments (the persona text, settings,
// model names) reach the CLI unchanged, and nothing passes through cmd.exe or /bin/sh. The prompt
// itself always goes on stdin.
function spawnPlan(launch, args, { cwd, env, bin, guarded = false, sandboxProfile = null, win = IS_WIN } = {}) {
  // A sandbox can keep the matching sign-in. Guarded starts drop all sign-ins. Both drop API keys.
  env = playerEnv(env, guarded ? undefined : bin, win, Boolean(sandboxProfile));
  // A CLI found outside a short PATH may start itself through "env node" from the same folder. A code
  // match's PATH already holds that folder when it may, and is never changed here. The pinned PATH
  // itself counts too, so an environment that lost the mark is left alone as well.
  const own = localBin();
  const codeMatch = env[CODE_MATCH] || [...pinnedPath.values()].includes(env.PATH);
  if (!codeMatch && !win && own && launch.command && path.dirname(launch.command) === own && !(env.PATH || '').split(':').includes(own)) {
    env.PATH = env.PATH ? env.PATH + ':' + own : own;
  }
  const argv = [...launch.prefix, ...args];
  if (sandboxProfile) {
    if (win || process.platform !== 'darwin') throw new Error('macOS sandbox-exec is only supported on macOS.');
    const wrapped = ['/usr/bin/sandbox-exec', '-p', sandboxProfile, launch.command, ...argv];
    if (guarded) {
      return { command: process.execPath, args: [path.join(__dirname, 'connector-child.js'), ...wrapped],
        options: { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] } };
    }
    return { command: wrapped[0], args: wrapped.slice(1), options: { cwd, env, shell: false, detached: true } };
  }
  if (win) return { command: launch.command, args: argv, options: { cwd, env, shell: false, windowsHide: true } };
  if (guarded) {
    return { command: process.execPath, args: [path.join(__dirname, 'connector-child.js'), launch.command, ...argv],
      options: { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] } };
  }
  return { command: launch.command, args: argv, options: { cwd, env, shell: false, detached: true } };
}

const SUPERVISOR = path.join(__dirname, 'connector-child.js');

// Puts --lease-until before the launch arguments, after the optional Windows job flag.
function addLeaseFlag(args, deadline) {
  const at = args.indexOf(SUPERVISOR);
  if (at === -1) return false;
  const launch = at + (args[at + 1] === '--windows-job' ? 2 : 1);
  args.splice(launch, 0, '--lease-until=' + deadline);
  return true;
}

// Runs one program under a sandbox-exec profile with no player CLI involved: the Gemini code probe
// runs its script this way, to test the production profile without a model in the loop.
function runUnderProfile(profile, command, args, { cwd, env, timeoutMs = 60000 } = {}) {
  if (IS_WIN || process.platform !== 'darwin') throw new Error('macOS sandbox-exec is only supported on macOS.');
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, command, ...args], { cwd, env: playerEnv(env), encoding: 'utf8', timeout: timeoutMs });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error?.message };
}

// Before agy runs outside the sandbox (chat, usage, the sign-in check, --version), check the real
// launcher, including redirects left by older spar versions. A wrong launcher is
// repaired and the repair is said in one line. macOS only, where Gemini code turns run. Throws if spar
// cannot check or repair it, so agy is not started.
function checkAgyLauncher(bin, sandboxProfile) {
  if (bin !== 'agy' || sandboxProfile) return;
  if (process.platform !== 'darwin') {
    const held = require('./agents').agyContention();
    if (held) throw Object.assign(new Error(held.message), held, { agyBusy: true });
    return;
  }
  const agy = bin in pinned ? pinned[bin] : which(bin);
  const { lockAgy, ensureAgentapi } = require('./agents');
  const release = lockAgy(undefined, true);
  try {
    const note = ensureAgentapi({ agy });
    if (note) process.stderr.write(`  ${require('./clean').clean(note)}\n`);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

const cliVersions = new Map();

// The CLI's own --version line, or null. Started the same shell-free way as a match turn. top: the repo
// of a code match, whose PATH the check then runs with.
function cliVersion(bin, { throwIfBusy = false, throwIfTimeout = false, cached = false, top = null } = {}) {
  let launch;
  try { launch = cliLaunch(bin); } catch { return null; }
  if (!launch) return null;
  const plan = spawnPlan(launch, ['--version'], { cwd: IS_WIN ? undefined : '/', env: bin === 'agy' ? geminiEnv(true, top) : agentEnv(false, top, undefined, true) });
  let release;
  for (let attempt = 0; ; attempt++) {
    try { release = checkAgyLauncher(bin, null); break; }
    catch (error) {
      if (error.agyBusy) {
        if (throwIfBusy) {
          const { agyContention, geminiBusy } = require('./agents');
          throw Object.assign(error, agyContention() ?? geminiBusy());
        }
        process.stderr.write(require('./clean').clean(error.message) + '\n');
        return null;
      }
      if (error.code === 'EEXIST' && attempt === 0) continue;
      process.stderr.write(require('./clean').clean(error.message) + '\n');
      return null;
    }
  }
  let result, key, identity;
  try {
    // Metadata can miss an in-place rewrite. Only display and recording callers may opt in.
    if (cached) {
      const files = [launch.command, ...launch.prefix];
      key = JSON.stringify(files);
      identity = JSON.stringify(files.map(file => {
        const real = fs.realpathSync(file);
        const { dev, ino, size, mtimeNs, ctimeNs } = fs.statSync(real, { bigint: true });
        return [real, String(dev), String(ino), String(size), String(mtimeNs), String(ctimeNs)];
      }));
      const entry = cliVersions.get(key);
      if (entry?.identity === identity) return entry.version;
    }
    result = spawnSync(plan.command, plan.args, { ...plan.options, detached: false, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL' });
  } catch { return null; } finally { release?.(); }
  if (throwIfTimeout && result.error?.code === 'ETIMEDOUT') {
    throw Object.assign(new Error(bin + ' took too long to report its version.'), { code: 'ETIMEDOUT' });
  }
  if (result.error || result.status !== 0) return null;
  const version = result.stdout.trim().split(/\r?\n/)[0] || null;
  if (version && cached) cliVersions.set(key, { identity, version });
  return version;
}

// info: a version, help, sign-in or usage check that sends no prompt. Every other launch is refused while
// spar is stopped, so a new caller that forgets to say what it starts is refused rather than let through.
function runCli(bin, args, options = {}) {
  if (bin !== 'claude' || !options.playerId) return launchCli(bin, args, options);
  let usage;
  try {
    usage = options.usage ?? createUsage();
    if (usage.stopped || !usage.needsBudget?.(options.playerId)) return launchCli(bin, args, { ...options, usage });
  } catch (error) { return Promise.reject(error); }
  return checkBudgetFlag(options).then(launch => launchCli(bin, args, { ...options, usage, launch }));
}

// A Claude turn on paid extra usage depends on Claude Code stopping itself at the amount that is left. An
// earlier Claude Code has no such option, so it gets no paid turn. Returns the launch that was checked.
const budgetChecked = new Set();
async function checkBudgetFlag({ launch, env, signal }) {
  launch ??= cliLaunch('claude');
  if (!launch) return;
  const key = [launch.command, ...launch.prefix].join('\0');
  if (budgetChecked.has(key)) return launch;
  // Run from the root, so nothing starts in the checkout.
  const refuse = reason => Object.assign(new Error('Your Claude plan limit is used up, and ' + reason), { overage: true, code: 'paid_overage' });
  const unchecked = reason => refuse(`spar could not check whether this Claude Code can keep paid extra usage inside the amount you allowed: claude --help ${reason}. Try again, or wait for the limit to reset.`);
  const help = await launchCli('claude', ['--help'], { launch, env, signal, cwd: path.parse(process.cwd()).root, timeoutMs: 20000, info: true })
    .catch(error => { throw error.timedOut ? unchecked('took too long') : error; });
  signal?.throwIfAborted();
  if (help.code !== 0) throw unchecked(help.code == null ? 'was stopped' : 'failed with exit code ' + help.code);
  if (!/(?:^|\s)--max-budget-usd(?:[=,\s]|$)/.test(help.stdout)) {
    throw refuse('this Claude Code has no --max-budget-usd, so spar cannot keep paid extra usage inside the amount you allowed. Update Claude Code, or wait for the limit to reset.');
  }
  budgetChecked.add(key);
  return launch;
}

function launchCli(bin, args, { input = '', cwd, env, timeoutMs = 30 * 60 * 1000, onData, onStderr, onOutput, watchLease, onChild, signal, guarded = false, sandboxProfile = null, nativeWindows = false, playerId, usage, resume, launch: pinnedLaunch, info = false, lifeline = false } = {}) {
  return new Promise((resolve, reject) => {
    const turn = scopedTurn.getStore();
    if (turn?.stopped) throw turn.stopped;
    signal?.throwIfAborted();
    let launch;
    try { launch = pinnedLaunch ?? cliLaunch(bin); } catch (e) { return reject(e); }
    if (!launch) return reject(Object.assign(new Error(`${bin} isn't installed or isn't on your PATH.`), { missing: bin }));
    if (IS_WIN && nativeWindows && (launch.prefix.length || !/\.exe$/i.test(launch.command))) {
      return reject(new Error(`${bin} requires a native executable for connector runs on Windows.`));
    }
    if (playerId && (bin === 'claude' || bin === 'codex')) {
      usage ??= createUsage();
      const limit = usage.stopped ? { message: usage.stopped, code: 'paid_overage' } : usage.limit(playerId);
      if (limit) throw Object.assign(new Error(limit.message), { overage: true, code: limit.code });
    } else usage = null;
    const started = Date.now();
    let thread = resume, usageTail = '', usageError, paid, moved = false;
    // The turn never ran, so what was set aside for it is free again.
    const unsent = error => {
      paidTurns.delete(paid);
      try { paid?.end({ sent: false }); } catch { /* it stays counted as spent */ }
      reject(error);
    };
    // Saving an event can wait for a lock. It waits until onData has seen the chunk, so a player that must be
    // stopped is stopped first.
    const toSave = [];
    function observeLine(line) {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      // After the stop below only the cost that Claude Code still reports counts.
      const read = !moved;
      if (read) {
        // Stop before either store can wait for its lock.
        if (bin === 'claude' && !paid?.args.length && paidEvent(playerId, event)) {
          moved = true;
          stop();
        }
        if (bin === 'codex' && event?.type === 'thread.started') thread = event.thread_id;
      }
      toSave.push({ event, read });
    }
    function saveEvents() {
      for (const { event, read } of toSave.splice(0)) {
        if (read) {
          try { usage.observe(playerId, event); }
          catch (error) { usageError ??= error; }
        }
        try { paid?.observe(event); } catch (error) { usageError ??= error; }
      }
    }
    // Returns the part of the chunk that counts as output: nothing after the event that stopped the turn.
    function observeChunk(chunk) {
      const text = usageTail + chunk, lines = text.split('\n');
      usageTail = lines.pop();
      let read = 0, end = moved ? 0 : text.length;
      for (const line of lines) {
        read += line.length + 1;
        const before = moved;
        observeLine(line);
        if (moved && !before) end = read;
      }
      return chunk.slice(0, Math.max(0, end - (text.length - chunk.length)));
    }
    let plan;
    // Applies to terminal players and every connector launch, including isolated homes.
    // The copy keeps the --use-api-keys mark of the environment it came from.
    const marked = { ...(env ?? process.env), SPAR_PLAYER: '1' };
    // Appended, never replaced: an outer turn still finds what a spar inside it starts.
    const turnId = lifeline ? null : randomBytes(8).toString('hex');
    if (turnId) marked.SPAR_TURN_ID = (marked.SPAR_TURN_ID ? marked.SPAR_TURN_ID + ',' : '') + turnId;
    if (apiKeyEnvironments.has(env ?? process.env)) apiKeyEnvironments.add(marked);
    env = marked;
    // Claude turns on paid extra usage run only inside the amount the owner allowed.
    if (bin === 'claude') paid = usage?.paidTurn?.(playerId);
    if (paid?.refusal) throw Object.assign(new Error(paid.refusal), { overage: true, code: 'paid_overage' });
    if (paid) { args = [...args, ...paid.args]; paidTurns.add(paid); }
    try { plan = spawnPlan(launch, args, { cwd, env, bin, guarded, sandboxProfile }); } catch (e) { return unsent(e); }
    const windowsJob = IS_WIN && (Boolean(turn) || (guarded && bin === 'agy'));
    if (windowsJob) {
      const { windowsVerbatimArguments, ...options } = plan.options;
      // Give the supervisor the complete launch environment so agy can inherit it.
      const childOptions = JSON.stringify({ windowsHide: options.windowsHide, windowsVerbatimArguments });
      plan = {
        command: process.execPath,
        args: [SUPERVISOR, '--windows-job', childOptions, plan.command, ...plan.args],
        options: { ...options, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] }
      };
    }
    let release, child, job, tracker;
    try {
      release = checkAgyLauncher(bin, sandboxProfile);
    } catch (error) {
      if (error.agyBusy) process.stderr.write(require('./clean').clean(error.message) + '\n');
      return reject(error.agyBusy ? error : new Error(`spar could not check agy's launcher, so it did not start agy: ${error.message}`));
    }
    const unwatch = guarded && (!IS_WIN || windowsJob) && plan.args[0] === SUPERVISOR ? watchLease?.(deadline => {
      if (!child) addLeaseFlag(plan.args, deadline);
      else if (child.connected) child.send({ deadline }, () => { /* the supervisor may have exited */ });
    }) : undefined;
    // Windows process timestamps can be rounded to a system clock tick.
    const spawnStarted = windowsJob ? Date.now() - 32 : undefined;
    try {
      if (!info) require('./stop').check();
      if (!IS_WIN && !info && !lifeline) tracker = turnProcesses(turnId);
      // The same turns that need the proof at the end. Without the first list it can never be given, so
      // nothing is paid for. unlisted tells the caller to try no other turn.
      if (turn && tracker && !tracker.able) {
        throw Object.assign(new Error(`spar could not list running programs, so it could not prove that this turn ended. ${bin} was not started and nothing was sent to it.`), { unlisted: true });
      }
      child = spawn(plan.command, plan.args, plan.options);
    }
    catch (error) { unwatch?.(); release?.(); return unsent(error); }
    if (tracker && child.pid) { tracker.start(child); turnTrackers.set(child, tracker); }
    if (windowsJob && child.pid) {
      try { job = require('./windows-connector-job').guardWindowsConnector(child, cwd, spawnStarted, Date.now()); }
      catch (error) {
        child.on('error', () => {});
        unwatch?.();
        child.kill();
        release?.();
        return unsent(Object.assign(error, { processCleanup: true }));
      }
      windowsConnectorJobs.set(child, job);
      if (turn) {
        turn.job = job;
        // The job's answer ends the output too: a process outside the job could hold it open for ever.
        let closed = false, drain;
        child.once('close', () => { closed = true; clearTimeout(drain); });
        job.done.then(proven => {
          job.proven = proven;
          if (!closed) drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 1000);
        });
      }
    }
    running.add(child);
    if (onChild) onChild(child);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => {
      onOutput?.();
      if (usage) d = observeChunk(d);
      if (d) {
        stdout += d;
        onData?.(d);
      }
      saveEvents();
    });
    child.stderr.on('data', d => { onOutput?.(); onStderr?.(d); stderr += d; if (stderr.length > 200000) stderr = stderr.slice(-100000); });
    let timeoutError;
    // A CT-6c player runs as another user and spar cannot signal it. Closing the lifeline makes the
    // launcher stop the player and everything it started, then exit. Killing the launcher first would
    // skip that cleanup, so the kill is only a last resort if the launcher has not exited 15 s later.
    const stop = () => {
      if (!lifeline) return killTree(child);
      child.stdin.destroy();
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) killTree(child); }, 15000).unref();
    };
    const timer = setTimeout(() => {
      timeoutError = Object.assign(new Error(`${bin} timed out after ${Math.round(timeoutMs / 60000)} minutes.`), { timedOut: true });
      stop();
      if (!job && !turn) reject(timeoutError);
    }, timeoutMs);
    const abort = stop;
    signal?.addEventListener('abort', abort, { once: true });
    if (windowsJob && signal?.aborted) abort();
    // A Windows turn may end only once the job guard has seen its processes end. Nothing is rolled back without that.
    const confirmJob = async () => {
      if (!job || await job.done) return;
      const error = Object.assign(new Error('spar could not verify Windows connector process cleanup.' +
        (turn ? ' A process of the player may still be running.' : '') + (job.reason ? ` ${job.reason}.` : '')), { processCleanup: true });
      if (turn) turn.cleanupError = error;
      throw error;
    };
    child.once('error', async e => {
      clearTimeout(timer); running.delete(child); unwatch?.(); release?.(); signal?.removeEventListener('abort', abort);
      tracker?.close();
      if (!child.pid) return unsent(e);
      // Ending the job can fail to kill the child again. That second error has nothing to add.
      child.on('error', () => {});
      try { job?.stop(); await confirmJob(); reject(e); }
      catch (error) { reject(error); }
    });
    child.on('close', async code => {
      try {
        if (usage && usageTail) { observeLine(usageTail); usageTail = ''; saveEvents(); }
        paidTurns.delete(paid);
        try { paid?.end(); } catch (error) { usageError ??= error; }
        clearTimeout(timer); running.delete(child);
        unwatch?.();
        signal?.removeEventListener('abort', abort);
        // Anything the CLI left running (a turn's background job) ends with it, also outside its process group.
        // Frozen first, so a background job cannot start another program after the list is read.
        if (tracker) { try { process.kill(-child.pid, 'SIGSTOP'); } catch { /* none left */ } }
        tracker?.end();
        if (!IS_WIN) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* none left */ } }
        release?.();
        await confirmJob();
        if (turn && !IS_WIN && child.pid) {
          try {
            await confirmGroupExit(child.pid, turn);
            // A program outside the group could also still write after files are put back.
            const until = turn.cleanupUntil ?? Date.now() + 10000;
            while (tracker?.able && !tracker.end(until)) {
              await new Promise(resolve => setTimeout(resolve, Math.min(25, remaining(until))));
            }
          } catch (error) { turn.cleanupError = error; throw error; }
        }
        tracker?.close();
        if ((turn || windowsJob) && timeoutError) throw timeoutError;
        if (usage) {
          if (bin === 'codex' && thread) {
            const telemetry = {};
            await codexTelemetry(env?.CODEX_HOME || process.env.CODEX_HOME || path.join(require('os').homedir(), '.codex'),
              thread, started, started, Date.now(), telemetry);
            for (const count of telemetry.rollout_token_count ?? []) {
              try { usage.observe(playerId, { ...count, type: 'token_count' }, Date.parse(count.timestamp)); }
              catch (error) { usageError ??= error; }
            }
          }
          // The caller keeps what the turn wrote before it was stopped, and says why it stopped.
          if (moved) {
            const why = usage.stopped || `${playerId}'s plan limit ran out, and this turn had no dollar limit yet. ` +
              'spar stopped it. Start again: the next turn stays inside the amount you allowed.';
            return resolve({ code, stdout, stderr, paidStop: why, ...(usageError && { usageError }) });
          }
          if (usageError) return reject(usageError);
        }
        resolve({ code, stdout, stderr });
      } catch (error) { tracker?.close(); reject(error); }
    });
    child.stdin.on('error', () => { /* exited early */ });
    if (child.pid) paid?.sent();
    // With a lifeline, stdin stays open for the whole run and carries nothing; the prompt is a file.
    if (lifeline) child.once('close', () => child.stdin.destroy());
    else child.stdin.end(input, 'utf8');
  });
}

// Code matches run only where both agents' OS sandboxes have passed the release check.
const CODE_PLATFORMS = ['darwin'];

// spar's own git in code mode: one pinned git binary, no shell, no inherited GIT_* settings, bound to
// the checked repo, and no repo hooks, fsmonitor, signing, submodule worktrees or background
// maintenance. Hooks go to an empty folder in ~/.spar rather than a temp folder, because both sandboxes
// can write to temp folders, and not to /dev/null, which can be an ordinary path on Windows.
let gitPath;
function gitBin() {
  if (gitPath === undefined) { const w = which('git'); gitPath = w ? fs.realpathSync(w) : null; }
  return gitPath;
}
// Windows: only you, SYSTEM and Administrators may own the hooks folder or have access to it. That check starts other
// programs, so it runs again only when the folder changed. A new owner or access list changes its ctime.
let hooksChecked;
function hooksArePrivate(dir, created) {
  const state = () => { const { dev, ino, ctimeNs } = fs.lstatSync(dir, { bigint: true }); return [dev, ino, ctimeNs].join(); };
  const before = state();
  if (before === hooksChecked) return true;
  require('./players').privateWindowsAcl(dir, created, { trustedOwner: true });   // throws when it is not private
  if (state() === before) hooksChecked = before;
  return true;
}
// Git gets a hooks folder that is empty, on every system. It sits in ~/.spar, where no sandbox lets a turn write.
function emptyHooks() {
  const dir = path.join(os.homedir(), '.spar', 'empty-hooks');
  let ok = false;
  try {
    const created = Boolean(fs.mkdirSync(dir, { recursive: true, mode: 0o700 }));
    const stat = fs.lstatSync(dir);
    ok = stat.isDirectory() && (IS_WIN ? hooksArePrivate(dir, created) : stat.uid === process.getuid() && !(stat.mode & 0o022)) && !fs.readdirSync(dir).length;
  } catch { /* refused below */ }
  if (!ok) throw new Error(`spar needs ${dir} to be an empty folder that only you can change. Remove it, then try again.`);
  return fs.realpathSync(dir);
}
// top: in a code match, git gets the same pinned PATH as the agents (git runs helpers such as
// git-lfs from PATH, outside any sandbox) and no loader variables.
// Your global git config is not read either: a .gitattributes a turn writes could otherwise switch on a
// filter you defined globally (nbstripout, git-lfs, an npx tool) and spar's git would run it outside
// the sandbox. The two global settings spar needs to commit the way you would, your global ignore file
// and core.autocrlf, are read once and passed in explicitly.
function gitEnv(top) {
  const env = stripLoaders(playerEnv());
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('GIT_')) delete env[k];
  if (top) env.PATH = codePath(top);
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_LFS_SKIP_SMUDGE = '1';   // spar's git never downloads LFS content
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_OPTIONAL_LOCKS = '0';   // reading the status never rewrites your index
  return env;
}
const GIT_PRE = ['-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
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
  const env = stripLoaders(playerEnv());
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
const checkedDirs = new Map();
// Repo filters are refused by the config audit. Omit the one driver spar
// supplies itself when inspecting or restoring a potentially refused turn.
function gitWithoutFilters(args, top, input, extra) {
  return gitSafe(args, top, input, undefined, false, extra);
}
// extra: more variables for this one call, such as an index of its own.
function gitSafe(args, top, input, dir = checkedDirs.get(top), allowLfs = true, extra = {}) {
  return new Promise(resolve => {
    const exe = gitBin();
    if (!exe) return resolve({ code: 127, out: '', err: "git isn't installed or isn't on your PATH.", raw: '', buf: Buffer.alloc(0) });
    let hooks;
    try { hooks = emptyHooks(); } catch (error) { return resolve({ code: 127, out: '', err: error.message, raw: '', buf: Buffer.alloc(0) }); }
    const bind = top ? [`--git-dir=${dir || path.join(top, '.git')}`, `--work-tree=${top}`] : [];
    const turn = scopedTurn.getStore();
    const child = spawn(exe, ['-c', 'core.hooksPath=' + hooks, ...GIT_PRE, ...globalGitSettings(), ...(allowLfs ? lfsSettings() : []), ...bind, ...args], { cwd: top || '/', env: { ...gitEnv(top), ...extra }, windowsHide: true, detached: Boolean(turn && !IS_WIN) });
    if (turn) {
      turn.git = child;
      child.once('close', () => { if (turn.git === child) turn.git = null; });
    }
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

// brief goes into the saved history. It leaves out what Git said, which can name files.
function gitError(what, detail) {
  return Object.assign(new Error(`${what}: ${detail}`), { brief: what + '.', gitSaid: String(detail ?? '') });
}

// The reason without what Git said. Other errors keep their text, which can name files.
function shortReason(error) {
  return error.gitSaid === undefined ? error.message : error.brief;
}

// For the terminal only: the short reason, then what Git said, on one line and without control characters.
function terminalReason(error, reason = shortReason(error)) {
  const said = (typeof error.gitSaid === 'string' ? error.gitSaid : '').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  return said ? reason.replace(/\.?$/, '. ') + 'Git said: ' + said : reason;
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
  // bigint keeps neighbouring Windows file IDs apart.
  try { d = fs.statSync(dir, { bigint: true }); } catch { return false; }
  let cur = path.dirname(file);
  for (;;) {
    try { const st = fs.statSync(cur, { bigint: true }); if (st.dev === d.dev && st.ino === d.ino) return true; } catch { /* keep going */ }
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
  const os_ = require('os');
  let user;
  try {
    user = os_.userInfo().username;
  } catch (error) {
    if (process.platform !== 'darwin' && error?.code === 'ERR_SYSTEM_ERROR' && error?.info?.code === 'ENOENT') user = null;
    else throw error;
  }
  const configDir = profileDir || process.env.CLAUDE_CONFIG_DIR || path.join(os_.homedir(), '.claude');
  const list = [
    '/Library/Application Support/ClaudeCode/managed-settings.json',
    '/Library/Application Support/ClaudeCode/managed-settings.d',
    '/Library/Application Support/ClaudeCode/managed-mcp.json',
    '/Library/Managed Preferences/com.anthropic.claudecode.plist',
    ...(user === null ? [] : [`/Library/Managed Preferences/${user}/com.anthropic.claudecode.plist`]),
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

function invalidGit(reason) {
  throw new Error('Code matches need a normal git repository with its own .git folder or a linked worktree. ' + reason);
}

function plainPart(file, directory = false, optional = false) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st && optional) return false;
  if (!(directory ? st?.isDirectory() : st?.isFile())) invalidGit(`${file} isn't a plain ${directory ? 'directory' : 'file'}.`);
  return true;
}

function pointer(file, prefix = '') {
  plainPart(file);
  const bytes = fs.readFileSync(file), raw = bytes.toString();
  const line = raw.replace(/\r?\n$/, '');
  if (!Buffer.from(raw).equals(bytes) || !line.startsWith(prefix) || line.length === prefix.length || /[\0\r\n]/.test(line)) {
    invalidGit(`Invalid gitfile or gitdir pointer in ${file}. Expected one line.`);
  }
  const target = line.slice(prefix.length);
  const absolute = path.resolve(path.dirname(file), target);
  // Resolve components before collapsing ".." so a symlink cannot redirect Git.
  let current = path.isAbsolute(target) ? path.parse(target).root : path.dirname(file);
  for (const part of target.split(path.sep)) {
    if (!part || part === '.') continue;
    current = path.resolve(current, part);
    const st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) invalidGit(`Missing or symlinked gitdir component in ${file}.`);
  }
  if (fs.realpathSync(absolute) !== absolute) invalidGit(`Noncanonical gitdir in ${file}.`);
  return absolute;
}

function gitLayout(top) {
  const dot = path.join(top, '.git');
  const linked = !fs.lstatSync(dot, { throwIfNoEntry: false })?.isDirectory();
  const dir = linked ? pointer(dot, 'gitdir: ') : dot;
  const common = linked ? path.dirname(path.dirname(dir)) : dir;
  if (linked) {
    plainPart(dir, true);
    if (path.basename(common) !== '.git' || path.dirname(dir) !== path.join(common, 'worktrees')) invalidGit('The gitdir is outside .git/worktrees.');
    if (pointer(path.join(dir, 'commondir')) !== common) invalidGit('The commondir does not match the gitdir.');
    if (pointer(path.join(dir, 'gitdir')) !== dot) invalidGit('The gitdir does not point back to this worktree.');
    if (inside(path.join(common, 'HEAD'), top) || inside(path.join(dir, 'HEAD'), top)) {
      invalidGit('The shared .git directory cannot be inside the linked worktree.');
    }
    if (inside(path.join(top, 'HEAD'), common) || inside(path.join(top, 'HEAD'), dir)) {
      invalidGit('The linked worktree cannot be inside the shared .git directory.');
    }
  }
  if (fs.lstatSync(path.join(common, 'commondir'), { throwIfNoEntry: false })) invalidGit('Unexpected .git/commondir.');
  for (const name of ['refs', 'objects']) plainPart(path.join(common, name), true);
  for (const name of ['hooks', 'info']) plainPart(path.join(common, name), true, true);
  plainPart(path.join(common, 'info', 'attributes'), false, true);
  plainPart(path.join(common, 'HEAD'));
  plainPart(path.join(dir, 'HEAD'));
  plainPart(path.join(dir, 'index'), false, true);
  return { dir, common, gitDeny: linked ? [dot, dir, common] : [] };
}

async function auditConfig(file, layout, top, shared) {
  plainPart(file);
  const r = await gitSafe(['config', '--file', file, '--no-includes', '--null', '--list']);
  if (r.code !== 0) throw gitError("spar couldn't read this repo's git config", r.err);
  for (const entry of r.raw.split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    const key = nl < 0 ? entry : entry.slice(0, nl), value = nl < 0 ? '' : entry.slice(nl + 1);
    if (shared && key.toLowerCase() === 'extensions.worktreeconfig') {
      if (nl >= 0 && !/^(true|false|yes|no|on|off|0|1|)$/i.test(value)) invalidGit('Invalid extensions.worktreeConfig value.');
      layout.perTree = nl < 0 || /^(true|yes|on|1)$/i.test(value);
      continue;
    }
    if (!configKeyAllowed(key, value)) throw new Error(`This repo's git config sets ${key}, which spar doesn't allow in code matches. Remove it from ${file}, or run without --code.`);
    if (key.toLowerCase() === 'core.hookspath') {
      const hooks = value.replace(/^~(?=\/|$)/, require('os').homedir());
      layout.hooks = path.resolve(top, hooks);
      if (layout.hooks !== '/dev/null') plainPart(layout.hooks, true, true);
    }
  }
}

// Audit the files without asking Git to discover a possibly hostile repository.
async function checkRepoConfig(top, previous) {
  const layout = gitLayout(top);
  const { dir, common } = layout;
  if (previous && (previous.dir !== dir || previous.common !== common)) invalidGit('The gitdir changed during the match.');
  const exe = gitBin();
  if (!exe) throw new Error("git isn't installed or isn't on your PATH.");
  if (inside(exe, top)) throw new Error(`The git on your PATH (${exe}) is inside this repository. spar won't run it.`);
  if (inWritable(exe, top)) throw new Error(`The git on your PATH (${exe}) is in a temp folder the agents can write to. spar won't run it.`);
  const lfs = gitLfsBin();
  if (lfs && inWritable(lfs, top)) throw new Error(`The git-lfs on your PATH (${lfs}) is inside this repository or a temp folder. spar won't run it.`);
  // Before the version check, which would report a bad hooks folder as an old git.
  if (inWritable(path.join(emptyHooks(), 'x'), top)) throw new Error('The ~/.spar folder is inside this project or a temp folder. Code matches need it outside this project.');
  await checkGitVersion();
  await auditConfig(path.join(common, 'config'), layout, top, true);
  const local = path.join(dir, 'config.worktree');
  if (layout.perTree && plainPart(local, false, true)) await auditConfig(local, layout, top, false);
  if (dir !== common) {
    // With worktreeConfig Git can move core.bare to the main checkout's
    // config.worktree. The linked checkout's --work-tree would mask it.
    const main = path.join(common, 'config.worktree');
    if (layout.perTree && plainPart(main, false, true)) await auditConfig(main, {}, path.dirname(common), false);
    const result = await gitSafe(['rev-parse', '--git-dir', '--git-common-dir', '--is-bare-repository'], top, null, path.join(top, '.git'));
    const [actual, shared, bare] = result.raw.split(/\r?\n/);
    const real = p => { try { return p ? fs.realpathSync(path.resolve(top, p)) : null; } catch { return null; } };
    if (result.code || bare !== 'false' || real(actual) !== dir || real(shared) !== common) {
      invalidGit('Git could not confirm the non-bare gitdir and commondir.');
    }
    checkedDirs.set(top, dir);
  } else checkedDirs.delete(top);
  return layout;
}

// Default per-turn deadlines for relay and terminal runs (seconds): 30m offline (matching runCli's
// default timeout) and 40m with web on (adding the 10m web-silent allowance).
const TURN_DEADLINE_SECONDS = Object.freeze({ offline: 30 * 60, online: 40 * 60 });
const turnDeadlineSeconds = web => web ? TURN_DEADLINE_SECONDS.online : TURN_DEADLINE_SECONDS.offline;
const formatDeadline = seconds => seconds >= 600 && seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
const markDeadlineCutoff = (text, seconds) => `${text.trimEnd()}\n\n[Cut off at the ${formatDeadline(seconds)} deadline.]`;

module.exports = { WRITABLE_WAY_OUT, groupHasWriter, liveMember, scopedTurn, killRunning, IS_WIN, CLAUDE_PROFILE_VARS, CODEX_PROFILE_VARS, CODE_PLATFORMS, TURN_DEADLINE_SECONDS, turnDeadlineSeconds, formatDeadline, markDeadlineCutoff, which, runCli, cliLaunch, cliVersion, checkAgyLauncher, parseCmdShim, windowsLaunch, spawnPlan, addLeaseFlag, runUnderProfile, stripLoaders, gitSafe, gitWithoutFilters, checkRepoConfig, findRepoTop, configKeyAllowed, inside, inWritable, pinCli, pinnedFiles, writableConfigDirs, managedClaudeSources, gitLfsBin, agentEnv, geminiEnv, GEMINI_CODE_STRIP_VARS, withoutHubDir, killTree, playerEnv, gitError, shortReason, terminalReason, pinnedScript };
