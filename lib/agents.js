'use strict';
// The built-in players. Each one is the provider's own official CLI, signed in with your own plan.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { randomBytes, createHash } = require('node:crypto');
const { codexTelemetry } = require('./codex-telemetry');
const { howLong, resetText } = require('./reset-time');
const { IS_WIN, runCli, cliVersion, agentEnv, geminiEnv, killTree, withoutHubDir, inside } = require('./run');

const { readCodexAuth, saveCodexAuth } = require('./codex-auth');
const { fileRule, toolRule, breachKind, recipes, claudeConnectorPrompt, claudeTextGuard, claudeConnectorArgs, claudeConnectorCheck, connectorRefusal, probeStatus, watchWebSearch, isCodexUnsupportedCodeMode, codexUsageLimit, codexImageCheck, requireNoTools, claudeRenewBag, claudeRenewSee, claudeRenewBegun, claudeRenewJudge } = require('./connector-recipes');
const renewing = require('./claude-renewing');

const { hasValidGeminiToken } = require('./connector-gemini');

const TEST_COMMANDS = ['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)'];

// Claude Code writes an absolute path in rules as //path, and a Windows drive path as //c/..., without the colon.
const claudeRulePath = p => `//${p.split(path.sep).join('/').replace(/^([a-z]):/i, (_, d) => d.toLowerCase()).replace(/^\/+/, '')}`;

// A turn that spar stopped on paid extra usage before it wrote anything.
const paidStopError = ({ paidStop, usageError }) => Object.assign(new Error(paidStop + (usageError ? ' ' + usageError.message : '')),
  { overage: true, code: 'paid_overage' });

function claudeCredentialDenies() {
  const credentials = ['.spar/profiles', '.claude/.credentials.json', '.codex/auth.json'].flatMap(rel => {
    const suffixes = rel === '.spar/profiles' ? ['', '/**'] : [''];
    const spelled = path.join(os.homedir(), rel);
    // Also deny the resolved path: spar launches profiles by it, and a ~ rule doesn't name it when HOME
    // or a folder under it is a symlink.
    let real = spelled;
    try { real = fs.realpathSync(spelled); }
    catch { try { real = path.join(fs.realpathSync(os.homedir()), rel); } catch { /* spelled only */ } }
    const paths = [`~/${rel}`];
    if (real !== spelled) paths.push(claudeRulePath(real));
    return paths.flatMap(file => suffixes.map(suffix => file + suffix));
  });
  return ['Read', 'Glob', 'Grep', 'Write', 'Edit'].flatMap(tool => credentials.map(file => `${tool}(${file})`));
}

// spar's own folder with everything in it: the stop switch, the used-up plan limits and what paid extra
// usage has cost. By the absolute path lib/stop.js reads (a ~ rule is expanded by the Claude child, whose
// HOME can differ), and by the resolved path when the home folder is a link.
function claudeStopPaths() {
  const { directory, files } = require('./stop').paths();
  let real = directory;
  try { real = path.join(fs.realpathSync(path.dirname(directory)), path.basename(directory)); } catch { /* spelled only */ }
  return [...new Set([directory, real])]
    .flatMap(dir => [dir, path.join(dir, '**'), ...files.map(file => path.join(dir, path.basename(file)))]).map(claudeRulePath);
}

// Claude Code settings for code matches: Bash runs in Claude Code's OS sandbox with no network and no
// way to run unsandboxed, and the file tools can't write inside .git. root is the real repo path.
function claudeCodeSettings(root, gitDeny = []) {
  const r = String(root).replace(/^\/+/, '');
  const deny = [`Edit(//${r}/.git)`, `Edit(//${r}/.git/**)`, ...claudeCredentialDenies()];
  const sandbox = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false, excludedCommands: [], network: { allowedDomains: [] } };
  const stop = claudeStopPaths();
  deny.push(...['Edit', 'Write'].flatMap(tool => stop.map(p => `${tool}(${p})`)));
  const denyWrite = [...stop];
  if (gitDeny.length) {
    for (const dir of gitDenyVariants(gitDeny)) {
      const d = dir.replace(/^\/+/, '');
      for (const rule of [`Edit(//${d})`, `Edit(//${d}/**)`, `Write(//${d})`, `Write(//${d}/**)`]) {
        if (!deny.includes(rule)) deny.push(rule);
      }
      for (const p of [`//${d}`, `//${d}/**`]) if (!denyWrite.includes(p)) denyWrite.push(p);
    }
  }
  sandbox.filesystem = { denyWrite };
  return JSON.stringify({ permissions: { deny }, sandbox });
}

function codexAuthArgs(store) {
  return store ? ['-c', `cli_auth_credentials_store=${store}`] : [];
}

const short = (x, n = 60) => { x = String(x || '').replace(/\s+/g, ' ').trim(); return require('./pong-anim').truncateWidth(x, n); };
const base = f => String(f || '').split(/[\\/]/).pop();
// What each agent is doing right now, in the words its own app would use.
const recallStep = input => (typeof input?.query === 'string' ? `searching the project archive for ${short(input.query, 40)}` : 'reading the project archive');
function claudeToolDir(name) {
  if (String(name).startsWith('mcp__spar_recall__')) return 'in';
  return ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'LS', 'NotebookRead', 'ListMcpResourcesTool', 'ReadMcpResourceTool'].includes(name) ? 'in' : 'out';
}
function geminiToolDir(name) {
  return /^(?:read_file|read_url|search_web|grep|glob|find|list_dir|ls|view_file|find_by_name|grep_search)/i.test(String(name || '')) ? 'in' : 'out';
}
function claudeStep(b) {
  const i = b.input || {};
  if (String(b.name).startsWith('mcp__spar_recall__')) return recallStep(i);
  return ({ WebSearch: `searching the web for ${short(i.query, 40)}`, WebFetch: `reading ${short(i.url, 40)}`, Read: `reading ${base(i.file_path)}`, Edit: `editing ${base(i.file_path)}`,
    Write: `writing ${base(i.file_path)}`, Bash: `running ${short(i.command, 40)}`, Grep: 'searching files', Glob: 'looking through files', TodoWrite: 'making a plan' })[b.name] || `using ${b.name}`;
}
function codexStep(e) {
  const it = e.item || {};
  if (e.type !== 'item.started') return null;
  if (it.type === 'command_execution') return `running ${short(it.command, 40)}`;
  if (it.type === 'web_search') return `searching the web for ${short(it.query, 40)}`;
  if (it.type === 'file_change') return 'editing files';
  if (it.type === 'reasoning') return 'thinking';
  return null;
}
// onUnread, when given, is told about every line that is not a JSON event the handler could read.
function lines(onJson, onUnread, onInvalidLine) {
  let buf = '';
  const parse = chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!l) { onInvalidLine?.(); continue; }
      try {
        const event = l.startsWith('{') ? JSON.parse(l) : null;
        if (event && (!onUnread || typeof event.type === 'string')) {
          onJson(event);
          continue;
        }
      } catch { /* unreadable */ }
      onInvalidLine?.();
      onUnread?.();
    }
  };
  parse.hasTail = () => buf.length > 0;
  return parse;
}

// Outside code matches, each side gets the brief of its own chat app, so it answers, formats, searches
// and asks questions the way it does there (Claude Code and Codex are coding agents by default).
const PERSONA = {
  claude: 'You are Claude, an AI assistant made by Anthropic, chatting with the user the way you would in the Claude app. Answer naturally, use Markdown where it helps, search the web when current facts matter and cite what you used. If the request is ambiguous and the answer depends on details only the user knows, ask them first. The user is also asking ChatGPT and will share its replies: judge them on their merits.',
  codex: 'You are ChatGPT, a helpful assistant made by OpenAI, chatting with the user the way you would in the ChatGPT app. Answer naturally, use Markdown where it helps, search the web when current facts matter and cite what you used. If the request is ambiguous and the answer depends on details only the user knows, ask them first. The user is also asking Claude and will share its replies: judge them on their merits.',
};
function chatPersona(bin, web) {
  const persona = PERSONA[bin];
  return web ? persona : persona?.replace(', search the web when current facts matter and cite what you used.',
    '. You have no web access in this match, so say when an answer may be out of date.');
}

// spar's own scratch files live in a fresh private folder made for this run (random name, mode 0700),
// created with exclusive-create, so a symlink planted in the temp folder by an earlier code match can
// never be followed to overwrite one of your files.
let scratch = null;
function scratchDir() {
  if (scratch) return scratch;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-'));
  fs.chmodSync(scratch, 0o700);
  process.on('exit', () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ } });
  return scratch;
}
function claudeChatSettings() {
  const settings = JSON.stringify({ permissions: { deny: claudeCredentialDenies() } });
  if (!IS_WIN) return settings;
  // On Windows the settings go in a private file. Launches there no longer use cmd.exe, but a file
  // keeps the command line short and the same as earlier releases.
  const file = path.join(scratchDir(), 'claude-chat-settings.json');
  if (!fs.existsSync(file)) fs.writeFileSync(file, settings, { flag: 'wx', mode: 0o600 });
  return file;
}

// Recall adds one MCP server to a chat launch: spar's own, read-only and held to one project. It is
// named on the command line for that launch only, so nothing is saved to your CLI's configuration.
function claudeMcpConfig(recall) {
  const config = JSON.stringify({ mcpServers: { [recall.server]: { command: recall.command, args: recall.args } } });
  if (!IS_WIN) return config;
  const file = path.join(scratchDir(), `claude-recall-${recall.key}-${process.pid}-${randomBytes(8).toString('hex')}.json`);
  fs.writeFileSync(file, config, { flag: 'wx', mode: 0o600 });
  require('./players').privateWindowsAcl(file);
  return file;
}
// With recall search on, Claude Code gets none of the built-in tools that read files or run commands,
// so its only way to the hub is spar's server. Named here as a second layer under --tools.
const RECALL_DENIED_TOOLS = ['Bash', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'LS', 'MultiEdit',
  'NotebookRead', 'NotebookEdit', 'Agent', 'Task', 'Skill', 'SlashCommand', 'LSP', 'PowerShell', 'Monitor',
  'REPL', 'EnterWorktree', 'ExitWorktree', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'WebFetch'];
// In a recall match no player launch is told where the hub is.
const playEnv = (env, recalling) => (recalling ? withoutHubDir(env) : env);

function personaFile(web, persona, kind) {
  const f = path.join(scratchDir(), `persona-chatgpt${web ? '' : '-offline'}${kind}.md`);
  if (!fs.existsSync(f)) fs.writeFileSync(f, persona, { flag: 'wx', mode: 0o600 });
  return f;
}

const GEMINI_CODE_REFUSAL = 'Gemini has no code-mode sandbox probe pass for this Mac. Run spar runs probe gemini-code first.';
// Shown at the start of every Gemini code match. Each sentence is a real limit of the profile below
// (docs/DECISIONS.md entry 42).
const GEMINI_CODE_NOTICE = "Gemini code sandbox limits (not parity with Claude's sandbox): only agy itself has a network. It reaches four Google hosts (Gemini's model service, Google sign-in and the account check) through a proxy spar runs for the turn, and nothing else on the internet, your local network or this Mac. spar allows www.googleapis.com because agy checks your account there at every start. That host also serves Google Drive and other upload services, so agy itself could send readable data to storage controlled by someone else if it has suitable authorization. spar checks the listed CONNECT host, its public address and the matching clear outer TLS name, not the encrypted requests or any hidden TLS name. Under decision 42 an allowed tunnel already reached the Google API discovery service using a different HTTP host name; we did not establish whether uploads were possible that way. Allowing this fourth host directly, including with ECH, may expose additional services. Commands run by agy still have no network. The macOS certificate services can contact certificate hosts for agy. The commands and tests it runs have no network, no DNS and no listening port. agy must listen to start, and the macOS sandbox cannot hold agy to localhost, so agy itself could open a port other devices can reach. Most of your home folder is readable, except the denied list (other players' sign-ins, SSH, cloud, browser and credential files). A turn cannot write or run agy's real launcher (~/.gemini/antigravity-cli/bin/agentapi). agy writes its launcher in a private home folder that spar removes after the turn. That home links to agy's state and your login Keychain, so it adds reads, never writes. spar checks and repairs the real launcher for its own agy launches, at startup after a crash, and in spar doctor. A turn can read agy's Google sign-in token (antigravity-oauth-token), which agy needs. What agy reads goes to Google with the turn. The security tool, credential helpers and gh are blocked, but the Keychain services stay reachable because agy signs in with the Keychain.";
const GEMINI_CODE_BARE_COMMANDS = [
  'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'wc', 'pwd', 'mkdir',
  'node', 'echo', 'printf', 'sed', 'awk', 'sort', 'uniq', 'diff', 'cut',
  'tr', 'test', 'true', 'basename', 'dirname', 'stat', 'date',
];
const GEMINI_CODE_EXACT_COMMANDS = [
  'npm test', 'npm run test', 'node --test',
  'git diff', 'git status', 'git log', 'git show', 'git branch',
  'git rev-parse', 'git ls-files', 'git grep',
];
const GEMINI_CODE_DENY_TOOLS = ['mcp(*)', 'execute_url(*)', 'download_url(*)', 'read_url(*)'];
// Home paths a Gemini code turn can neither read nor write. A repo inside one is refused up front.
const GEMINI_CODE_DENY_HOME_DIRS = [
  '.codex', '.claude', '.claude.json', '.ssh', '.spar', '.aws',
  '.config/gh', '.config/gcloud', '.gnupg', '.git-credentials', '.netrc', '.npmrc', '.docker', '.kube',
  'Library/CloudStorage', 'Library/Mobile Documents', 'Dropbox', 'Downloads',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/BraveSoftware',
  'Library/Application Support/Firefox', 'Library/Cookies', 'Library/Safari', 'Library/Containers/com.apple.Safari',
];
// agy's state folder, relative to the home folder. Not all of it is writable: see GEMINI_CODE_STATE_WRITES.
const GEMINI_STATE_DIR = '.gemini/antigravity-cli';
// The only home paths a Gemini code turn can write, relative to GEMINI_STATE_DIR. An entry ending in / is a
// folder (with everything in it); any other entry is that one file. Taken from a live listing of the folder
// on agy 1.5.25. agy 1.5.27 also uses a temporary launcher file in its private bin. The real bin,
// builtin, mcp, settings.json, and anything else are left out because agy outside the sandbox loads them.
// If a probe failure shows agy writes another file or folder during a turn, extend this
// list with that exact entry, never a parent.
const GEMINI_CODE_STATE_WRITES = [
  'brain/', 'cache/', 'conversations/', 'crashes/', 'daemon/', 'implicit/', 'log/', 'persistent_terminals/', 'presence/',
  'cli.log', 'conversation_summaries.db', 'conversation_summaries.db-journal', 'conversation_summaries.db-wal',
  'conversation_summaries.db-shm', 'jetbox_summaries_proto.pb', 'jetski_state.pbtxt', 'last_check.timestamp',
  // agy refreshes its Google sign-in token in place.
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified',
  'antigravity-oauth-token-unified-session',
];
// Files and folders agy reads as settings or instructions. Never writable; denied after the allows as a
// second layer, since none of them is in GEMINI_CODE_STATE_WRITES.
const GEMINI_CODE_SETTINGS_FILES = [
  '.gemini/settings.json', '.gemini/mcp_config.json', '.gemini/config', '.gemini/GEMINI.md', '.gemini/AGENTS.md',
  '.gemini/antigravity-cli/settings.json', '.gemini/antigravity-cli/mcp_config.json', '.gemini/antigravity-cli/config',
  '.gemini/antigravity-cli/GEMINI.md', '.gemini/antigravity-cli/AGENTS.md', '.gemini/antigravity-cli/builtin',
  '.gemini/antigravity-cli/mcp',
];
// agy rewrites a two-line launcher before running a command. Starting with 1.5.27 it writes a
// temporary file and renames it over agentapi. spar validates the real launcher for pinned agy launches.
const GEMINI_AGENTAPI = path.posix.join(GEMINI_STATE_DIR, 'bin/agentapi');
const AGENTAPI_QUOTE_ESCAPE = "'\\''";
const agentapiText = agy => "#!/bin/sh\nexec '" + agy.replaceAll("'", AGENTAPI_QUOTE_ESCAPE) + "' agentapi \"$@\"\n";
const AGENTAPI_SHAPE = /^#!\/bin\/sh\nexec (?:'(\/(?:[^'\0]|'\\'')*)'|"(\/[^"$\x60\\!\n\0]*)") agentapi "\$@"\n?(?![\s\S])/;
const agentapiFolderError = file => new Error("Agy's launcher path is a folder (" + file + '). Move the folder and try again.');
// The pinned agy as spelled on PATH and as resolved: a launcher may name either.
function agySpellings(agy) {
  if (typeof agy !== 'string' || !path.isAbsolute(agy)) return [];
  const out = [agy];
  try { const real = fs.realpathSync(agy); if (!out.includes(real)) out.push(real); } catch { /* spelled only */ }
  return out;
}
// What is at the launcher path, never following a symlink: { ok: true }, { absent: true } or { why }.
function inspectAgentapi(file, agy) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) {
    if (error.code === 'ENOENT') return { absent: true };
    if (error.code === 'ELOOP') return { why: 'is a symlink' };
    return { why: `could not be opened (${error.code || 'unknown error'})` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) return { why: 'is a folder' };
    if (!stat.isFile()) return { why: 'is not a regular file' };
    if (stat.nlink !== 1) return { why: `has ${stat.nlink} hard links` };
    if (stat.size > 4096) return { why: "is not agy's launcher" };
    const match = AGENTAPI_SHAPE.exec(fs.readFileSync(fd, 'utf8'));
    if (!match) return { why: "is not agy's launcher" };
    const starts = match[1]?.replaceAll(AGENTAPI_QUOTE_ESCAPE, "'") ?? match[2];
    if (!agySpellings(agy).includes(starts)) return { why: `starts ${starts}, not the agy on your PATH` };
    return { ok: true };
  } finally { fs.closeSync(fd); }
}
// Unlinks the launcher without following symlinks. Directories require the owner to move them.
function removeAgentapi(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isDirectory()) throw agentapiFolderError(file);
  fs.unlinkSync(file);
  return true;
}
// A fresh launcher file (new inode, mode 0755) with the canonical text for the pinned agy. Its folder must
// be a real folder; a file that reappears in between is removed once more, then spar gives up.
function writeAgentapi(file, agy) {
  const dir = path.dirname(file);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${dir} is not a real folder.`);
  for (let attempt = 0; ; attempt++) {
    removeAgentapi(file);
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o755); }
    catch (error) { if (error.code === 'EEXIST' && attempt < 1) continue; throw error; }
    try { fs.writeSync(fd, agentapiText(agy)); fs.fchmodSync(fd, 0o755); } finally { fs.closeSync(fd); }
    return;
  }
}
const agyBusy = () => Object.assign(new Error('Another spar command is using agy. Try again when it finishes.'), { agyBusy: true });
const agyLocks = new Map();

const agyLockWait = new Int32Array(new SharedArrayBuffer(4));
let agyLockOwner;

function agyProcessStart(pid) {
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 1000,
  });
  return result.status === 0 ? result.stdout.trim() : '';
}

function agyOwnerIsStale(owner) {
  let record;
  try { record = JSON.parse(owner); } catch { return false; }
  const { pid, start } = record || {};
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff || typeof start !== 'string' || !start) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  if (record.estimated) return false;
  const actualStart = agyProcessStart(pid);
  return Boolean(actualStart && actualStart !== start);
}

function readAgyLock(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function geminiBusy(id) {
  // Match and run IDs are UUIDs. Never echo arbitrary lock contents.
  const known = typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
  return { code: 'busy', ...(known && { match_id: id }),
    message: 'Gemini is busy in another match' + (known ? ' (' + id + ')' : '') + '; it will be free when that ends.' };
}

function agyContention() {
  const file = path.join(os.homedir(), GEMINI_STATE_DIR, 'agy-launcher.lock');
  let owner;
  try { owner = readAgyLock(file); } catch { return null; }
  if (owner === null || agyOwnerIsStale(owner)) return null;
  let record;
  try { record = JSON.parse(owner); } catch { /* A lock without readable metadata is still busy. */ }
  return geminiBusy(record?.match_id ?? record?.run_id ?? record?.matchId ?? record?.runId);
}

// Who holds Gemini, for the terminal only, because it can show a path.
function agyHolder() {
  const file = path.join(os.homedir(), GEMINI_STATE_DIR, 'agy-launcher.lock');
  let owner;
  try { owner = readAgyLock(file); } catch { return ''; }
  if (owner === null) return '';
  let pid;
  try { pid = JSON.parse(owner)?.pid; } catch { /* named below */ }
  return Number.isSafeInteger(pid) && pid > 0 ? `Held by process ${pid}.`
    : `Its lock file names no process: ${file}. Delete it only if no other spar is running.`;
}

async function waitForGemini({ check = agyContention, progress, sleep = require('node:timers/promises').setTimeout,
  timeout = 30 * 60 * 1000 } = {}) {
  const deadline = performance.now() + timeout;
  let current = check();
  if (!current) return;
  if (timeout > 0) progress?.('waiting for Gemini to finish another match' + (current.match_id ? ` (${current.match_id})` : ''));
  while (current) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw Object.assign(new Error(current.message), { agyBusy: true });
    await sleep(Math.min(500, remaining));
    current = check();
  }
}

// A reaper checks the owner again under its own lock so it cannot unlink a replacement.
function agyLockIsBusy(file) {
  const owner = readAgyLock(file);
  if (owner === null) return false;
  if (!agyOwnerIsStale(owner)) return true;
  const release = claimAgyLock(file + '.reap');
  try {
    const current = readAgyLock(file);
    if (current === null) return false;
    if (current !== owner) return true;
    fs.unlinkSync(file);
    return false;
  } finally { release(); }
}

function claimAgyLock(file, matchId) {
  if (!agyLockOwner) {
    // Restricted hosts can deny process inspection. Preserve the lock while its PID is live
    // when either start time cannot be verified by ps.
    const start = agyProcessStart(process.pid);
    agyLockOwner = JSON.stringify({
      pid: process.pid,
      start: start || new Date(Date.now() - process.uptime() * 1000).toISOString(),
      ...(!start && { estimated: true }),
    });
  }
  // Publish a complete owner record atomically.
  const pending = file + '.pending-' + randomBytes(8).toString('hex');
  const owner = matchId ? JSON.stringify({ ...JSON.parse(agyLockOwner), match_id: matchId }) : agyLockOwner;
  fs.writeFileSync(pending, owner, { flag: 'wx', mode: 0o600 });
  try {
    try { fs.linkSync(pending, file); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (agyLockIsBusy(file)) throw agyBusy();
      try { fs.linkSync(pending, file); }
      catch (retryError) { if (retryError.code === 'EEXIST') throw agyBusy(); throw retryError; }
    }
  } finally { fs.unlinkSync(pending); }
  return () => fs.unlinkSync(file);
}

function retryAgyLock(take, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { return take(); }
    catch (error) {
      const remaining = deadline - Date.now();
      if (!error.agyBusy || remaining <= 0) throw error;
      Atomics.wait(agyLockWait, 0, 0, Math.min(50, remaining));
    }
  }
}

function lockAgy(home = os.homedir(), shared = false, waitMs = 1000, matchId) {
  const state = path.join(home, GEMINI_STATE_DIR);
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const dir = fs.realpathSync(state);
  const exclusive = path.join(dir, 'agy-launcher.lock');
  let lock = agyLocks.get(exclusive);
  if (lock) {
    // A synchronous wait cannot let a holder in this process finish.
    if (!lock.shared || !shared) throw agyBusy();
  } else {
    const file = shared ? path.join(dir, 'agy-launcher.shared-' + process.pid) : exclusive;
    const release = retryAgyLock(() => {
      const unclaim = claimAgyLock(file, matchId);
      try {
        // Publish first so two opposing takers cannot both miss each other.
        const conflict = shared ? agyLockIsBusy(exclusive) : fs.readdirSync(dir)
          .some(name => /^agy-launcher\.shared-[1-9][0-9]*$/.test(name) && agyLockIsBusy(path.join(dir, name)));
        if (conflict) throw agyBusy();
        return unclaim;
      } catch (error) {
        unclaim();
        throw error;
      }
    }, waitMs);
    const onExit = () => {
      if (agyLocks.get(exclusive) !== lock) return;
      try { release(); } catch { /* a stale record can be reaped on the next launch */ }
    };
    if (shared) process.on('exit', onExit);
    lock = { shared, count: 0, release, onExit };
    agyLocks.set(exclusive, lock);
  }
  lock.count++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--lock.count === 0) {
      agyLocks.delete(exclusive);
      process.off('exit', lock.onExit);
      lock.release();
    }
  };
}

// Before a turn: the launcher must be absent, or a regular file with one link that starts the pinned agy.
function snapshotAgentapi(home, agy) {
  const file = path.join(home, GEMINI_AGENTAPI);
  const dir = path.dirname(file);
  const bin = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (bin && !bin.isDirectory()) throw new Error(`Refusing Gemini code turn: ${dir} is not a real folder.`);
  const state = inspectAgentapi(file, agy);
  if (state.why === 'is a folder') throw agentapiFolderError(file);
  if (state.why) throw new Error(`Refusing Gemini code turn: agy's launcher (${file}) ${state.why}. Run spar doctor to repair it.`);
  return { file, had: Boolean(state.ok), ...(state.ok && { identity: agentapiIdentity(file) }) };
}
// The same inode, size and change and modify times: a launcher nothing touched (a write, rename, link or
// chmod changes at least one of them).
function agentapiIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() ? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':') : null;
}
// Restore the real launcher from spar's template. A launcher that was valid before the turn and is
// untouched and still valid is left alone. Remove an unexpected launcher if the path was absent before
// the turn. Returns 'restored', 'removed' or 'unchanged'.
function restoreAgentapi({ file, had, identity }, agy) {
  if (had && identity && agentapiIdentity(file) === identity && inspectAgentapi(file, agy).ok) return 'unchanged';
  const wroteValid = !had && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && inspectAgentapi(file, agy).ok;
  if (agySpellings(agy).length && (had || wroteValid)) { writeAgentapi(file, agy); return 'restored'; }
  return removeAgentapi(file) ? 'removed' : 'unchanged';
}
// Hold the same launcher guard for the direct probe and for a normal code turn.
function beginAgentapiGuard(home, agy, matchId) {
  const release = lockAgy(home, false, 1000, matchId);
  let launcher;
  try { launcher = snapshotAgentapi(home, agy); }
  catch (error) { release(); throw error; }
  const scoped = require('./run').scopedTurn.getStore();
  const hangup = require('./hangup');
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  const handlers = Object.entries(signals).map(([signal, code]) => [signal, () => {
    if (signal === 'SIGHUP') hangup.closeTerminal();
    const otherwiseHandled = process.listenerCount(signal) > 1;
    if (otherwiseHandled && scoped) return;
    onExit();
    if (!otherwiseHandled) hangup.exit(code);
  }]);
  let restored = false;
  function restore() {
    if (restored) return;
    restored = true;
    try { restoreAgentapi(launcher, agy); }
    catch (error) { throw new Error(`spar could not put back agy's launcher. Run spar doctor before using agy again. ${error.message}`); }
    finally {
      process.off('exit', onExit);
      for (const [signal, handler] of handlers) process.off(signal, handler);
      release();
    }
  }
  function onExit() {
    try { restore(); } catch (error) { hangup.report(require('./clean').clean(error.message)); }
  }
  process.prependListener('exit', onExit);
  for (const [signal, handler] of handlers) process.prependListener(signal, handler);
  return restore;
}

// Before agy runs outside the sandbox and in spar doctor, repair invalid launchers and refuse folders.
// Returns a one-line note, or null.
function ensureAgentapi({ home = os.homedir(), agy, waitMs = 1000 } = {}) {
  const release = lockAgy(home, true, waitMs);
  try {
    const file = path.join(home, GEMINI_AGENTAPI);
    const state = inspectAgentapi(file, agy);
    const repairLock = path.join(home, GEMINI_STATE_DIR, 'agy-launcher.repair');
    if (state.ok || (state.absent && !fs.existsSync(repairLock))) return null;
    // Shared holders can discover the same broken launcher. Let one repair it at a time.
    const finishRepair = retryAgyLock(() => claimAgyLock(repairLock), waitMs);
    try { return repairAgentapi(home, agy); } finally { finishRepair(); }
  } finally { release(); }
}

function repairAgentapi(home, agy) {
  const file = path.join(home, GEMINI_AGENTAPI);
  const state = inspectAgentapi(file, agy);
  if (!state.why) return null;
  if (agySpellings(agy).length) {
    writeAgentapi(file, agy);
    return `Repaired agy's launcher (${file}): it ${state.why}. spar rewrote it to start ${agy}.`;
  }
  removeAgentapi(file);
  return `Removed agy's launcher (${file}): it ${state.why}.`;
}

// Folders a turn may start programs from (process-exec, matched as subpaths). Added per turn: the pinned
// agy files and their install folder, the allowlisted commands as found on the pinned PATH (as literals),
// and the install folders of node, git, npm and rg only. Homebrew and /usr/local are never allowed
// wholesale. Nothing a turn can write is ever allowed, so a copied tool can't run. To allow a tool after a
// probe failure, add its folder here.
const GEMINI_CODE_EXEC_PATHS = [
  '/bin', '/usr/bin', '/usr/libexec/path_helper',
  '/Library/Developer/CommandLineTools/usr/bin', '/Library/Developer/CommandLineTools/usr/libexec',
  '/Applications/Xcode.app/Contents/Developer/usr/bin', '/Applications/Xcode.app/Contents/Developer/usr/libexec',
];
// Commands whose whole install folder may run (npm runs its own scripts, git its helpers).
const GEMINI_CODE_INSTALL_TOOLS = ['node', 'git', 'npm', 'rg'];
// Programs that ask a process outside the sandbox to act (LaunchServices, AppleEvents, launchd) or read
// other apps' Keychain items. Denied after every allow, so no exec path above can re-allow them.
const GEMINI_CODE_DENY_EXEC = [
  '/usr/bin/open', '/usr/bin/osascript', '/usr/bin/osacompile', '/bin/launchctl', '/usr/bin/security',
  '/usr/bin/automator', '/usr/bin/shortcuts',
  // The rule for starting agy trusts sandbox-exec, so a command must not run it. The turn's own is already running.
  '/usr/bin/sandbox-exec',
];
// Keychain-backed credential helpers anywhere (git-credential-osxkeychain sits inside git's install
// folder), and any program named gh (gh auth token). Matched by regex on the full path, after every allow.
const GEMINI_CODE_DENY_EXEC_REGEX = ['^.*/(git|docker)-credential-[^/]*$', '^.*/gh$'];
// Mach services a turn may look up: directory lookups, logging, preferences, DNS and network
// configuration, TLS trust and Keychain (agy keeps its Google sign-in there). A name ending in * is a
// prefix. To allow a service after a probe failure, add its name here.
const GEMINI_CODE_MACH_SERVICES = [
  'com.apple.system.opendirectoryd.libinfo', 'com.apple.system.opendirectoryd.membership',
  'com.apple.system.logger', 'com.apple.logd', 'com.apple.system.notification_center',
  'com.apple.bsd.dirhelper', 'com.apple.cfprefsd.daemon', 'com.apple.cfprefsd.agent',
  'com.apple.SystemConfiguration.configd', 'com.apple.SystemConfiguration.DNSConfiguration',
  'com.apple.networkd', 'com.apple.nehelper',
  'com.apple.trustd', 'com.apple.trustd.agent', 'com.apple.ocspd',
  'com.apple.SecurityServer', 'com.apple.securityd.xpc', 'com.apple.PowerManagement.control',
];
// Services that use the network for their caller (trustd fetches the addresses named in a certificate). Only
// agy reaches them: a command could use one to send data out past the rules below.
const GEMINI_CODE_NETWORK_MACH = ['com.apple.networkd', 'com.apple.nehelper', 'com.apple.trustd', 'com.apple.trustd.agent', 'com.apple.ocspd'];
// Never reachable, even if a name above would match: LaunchServices (open), AppleEvents (osascript).
const GEMINI_CODE_DENY_MACH = ['com.apple.coreservices.launchservicesd', 'com.apple.lsd.*', 'com.apple.coreservices.appleevents'];
// Commands besides the bare allowlist that agy and the allowed commands start through PATH.
const GEMINI_CODE_PATH_TOOLS = ['git', 'npm', 'sh', 'bash', 'zsh', 'env', 'xcrun'];
const GEMINI_CODE_PRINT_TIMEOUT_SEC = 1740;
// Bump when the probe's checks change, so earlier passes stop counting.
const GEMINI_CODE_PROBE_REVISION = 11;

// Gemini code-match settings: allow workspace file tools plus a bounded command allowlist, and deny
// MCP and URL-fetch tools. Never allow bare git, npm, npx, curl, wget or ssh, and never set
// toolPermission: 'strict' (agy 1.5.25 denies even allowlisted tools in headless strict mode).
function geminiCodeSettings(web = false) {
  const allow = [
    'read_file(*)',
    'write_file(*)',
    ...GEMINI_CODE_BARE_COMMANDS.map(cmd => `command(${cmd})`),
    ...GEMINI_CODE_EXACT_COMMANDS.map(cmd => `command(${cmd})`),
  ];
  const deny = [...GEMINI_CODE_DENY_TOOLS, ...(!web ? ['search_web(*)', 'web_search(*)'] : [])];
  return JSON.stringify({ allowNonWorkspaceAccess: false, permissions: { allow, deny } });
}

const UNSAFE_SBPL = /[\x00-\x1f\x7f\u2028\u2029]/;
// A quoted SBPL string: backslash, then double quote, escaped. Control and line-separator characters
// are refused rather than escaped.
function sbplString(s) {
  if (typeof s !== 'string' || UNSAFE_SBPL.test(s)) {
    throw new Error('Refusing Gemini code match: path contains characters that cannot be safely escaped in the sandbox profile.');
  }
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function sbplEscape(p) {
  if (typeof p !== 'string' || !p || !path.posix.isAbsolute(p)) {
    throw new Error('Sandbox profile paths must be non-empty absolute paths.');
  }
  return sbplString(p);
}

const regexEscape = s => s.replace(/[.^$*+?()[\]{}|\\]/g, '\\$&');

function pathVariants(p) {
  if (typeof p !== 'string' || !p || !path.posix.isAbsolute(p)) {
    throw new Error('Sandbox profile paths must be non-empty absolute paths.');
  }
  if (/[\x00-\x1f\x7f\u2028\u2029]/.test(p)) {
    throw new Error('Refusing Gemini code match: path contains characters that cannot be safely escaped in the sandbox profile.');
  }
  const out = [];
  const add = v => {
    const clean = v.length > 1 ? v.replace(/\/+$/, '') : v;
    if (!out.includes(clean)) out.push(clean);
  };
  add(p);
  if (!IS_WIN) {
    try {
      const real = fs.realpathSync(p);
      if (/[\x00-\x1f\x7f\u2028\u2029]/.test(real)) {
        throw new Error('Refusing Gemini code match: resolved path contains characters that cannot be safely escaped in the sandbox profile.');
      }
      add(real);
    } catch (err) {
      if (err && /cannot be safely escaped/.test(err.message)) throw err;
    }
  }
  return out;
}

// Whether p is dir or inside it, by spelling. Letter case is ignored (macOS folders are usually
// case-insensitive), which can only make a check refuse more.
function underPath(p, dir) {
  const a = p.toLowerCase(), b = dir.toLowerCase().replace(/\/+$/, '');
  return a === b || a.startsWith(b + '/');
}
const variantsOf = list => [...new Set(list.flatMap(p => pathVariants(p)))];

// Resolve the state folder too, since bin may not exist yet.
function geminiCodeRealBins(homes) {
  const state = variantsOf(homes.map(h => path.posix.join(h, GEMINI_STATE_DIR)));
  return variantsOf(state.map(dir => path.posix.join(dir, 'bin')));
}

// The home paths a Gemini code turn can write, from GEMINI_CODE_STATE_WRITES: folders and single files.
function geminiCodeStateWrites(home = os.homedir()) {
  const subpaths = [], literals = [];
  for (const h of pathVariants(home)) {
    for (const entry of GEMINI_CODE_STATE_WRITES) {
      (entry.endsWith('/') ? subpaths : literals).push(path.posix.join(h, GEMINI_STATE_DIR, entry.replace(/\/$/, '')));
    }
  }
  return { subpaths: variantsOf(subpaths), literals: variantsOf(literals) };
}

// Every path a Gemini code turn can write: the repo, the per-turn TMPDIR and agy's state entries above.
function geminiCodeWritablePaths(root, { home = os.homedir(), tmpdir = null } = {}) {
  const state = geminiCodeStateWrites(home);
  return [...new Set([...variantsOf([root, ...(tmpdir ? [tmpdir] : [])]), ...state.subpaths, ...state.literals])];
}

// Where the pinned agy may not live: every writable path, and all of agy's state folder.
function geminiCodeAgyGuarded(writable, home = os.homedir()) {
  return [...new Set([...writable, ...variantsOf(pathVariants(home).map(h => path.posix.join(h, GEMINI_STATE_DIR)))])];
}

// The folder a command is installed in, from its resolved path: a Homebrew keg (…/Cellar/<name>/<version>),
// an npm package (…/node_modules/<pkg>), or the folder holding its bin folder. Never a shallow folder such
// as /usr or /usr/local: those give null.
function installFolder(real) {
  const parts = String(real).split('/').filter(Boolean);
  const cellar = parts.indexOf('Cellar');
  if (cellar >= 0 && parts.length > cellar + 3) return '/' + parts.slice(0, cellar + 3).join('/');
  const modules = parts.lastIndexOf('node_modules');
  if (modules >= 0) {
    const end = modules + (parts[modules + 1]?.startsWith('@') ? 3 : 2);
    if (parts.length > end) return '/' + parts.slice(0, end).join('/');
  }
  const dir = parts.slice(0, -1);
  if (dir.at(-1) === 'bin') dir.pop();
  return dir.length >= 4 ? '/' + dir.join('/') : null;
}

// Every path a Gemini code turn can neither read nor write. denyHomes lets the probe apply the same
// home rules to a synthetic home holding markers.
function geminiCodeDeniedPaths({ home = os.homedir(), denyHomes, extraDeny = [] } = {}) {
  const homes = variantsOf(denyHomes || [home]);
  return variantsOf([...homes.flatMap(h => GEMINI_CODE_DENY_HOME_DIRS.map(rel => path.posix.join(h, rel))), ...extraDeny]);
}

// Why a repo can't host a Gemini code match, or null. Checked before any player starts and again for
// every turn.
function geminiCodeRepoRefusal(root, { home = os.homedir(), denyHomes, extraDeny = [] } = {}) {
  const repos = pathVariants(root);
  if (repos.includes('/')) return 'Refusing Gemini code match: repository path cannot be the filesystem root.';
  const homes = pathVariants(home);
  if (homes.includes('/')) return 'Refusing Gemini code match: home directory cannot be the filesystem root.';
  if (homes.some(h => repos.some(r => underPath(h, r)))) {
    return `Refusing Gemini code match: the repository (${root}) contains your home folder, so a Gemini turn could write anywhere in it. Run the match in a project folder.`;
  }
  const launcherFolders = geminiCodeRealBins(homes);
  if (launcherFolders.some(bin => repos.some(repo => underPath(bin, repo)))) {
    return `Refusing Gemini code match: the repository (${root}) contains agy's launcher folder.`;
  }
  const hit = geminiCodeDeniedPaths({ home, denyHomes, extraDeny }).find(d => repos.some(r => underPath(r, d)));
  if (hit) {
    return `Refusing Gemini code match: the repository (${root}) is inside ${hit}, which the Gemini sandbox hides from agy (sign-in, credential, cloud, browser and download folders are denied). Move or clone the repo somewhere else, such as ~/code, and run the match there.`;
  }
  return null;
}

// A pinned agy file inside any folder a turn can write could be replaced before the next launch.
function geminiCodeBinaryRefusal(files, writable) {
  for (const file of files) {
    const dir = writable.find(w => underPath(file, w) || inside(file, w));
    if (dir) return `The agy on your PATH (${file}) is inside ${dir}, which Gemini code turns can write. spar won't run it. Install agy somewhere else.`;
  }
  return null;
}
// The network rule names one program file. A script starts another program, which would have no network.
function geminiCodeScriptRefusal() {
  const { pinnedFiles, pinnedScript } = require('./run');
  if (!pinnedScript('agy')) return null;
  return `The agy on your PATH (${pinnedFiles('agy')[0]}) is a script that starts agy, not agy itself. In a Gemini code turn spar gives the network to one program file only, so agy could not reach Google. Put the folder of the real agy program first on your PATH.`;
}

// The per-turn exec allowances: the pinned agy files (and node for a Node-script agy), agy's install
// folder, and each allowlisted command as found on the turn's PATH, spelled and resolved. Anything
// inside a writable path is left out.
function geminiCodeExecPaths({ env = process.env, agyFiles = [], writable = [], extra = [] } = {}) {
  const literals = [], subpaths = [];
  const add = (list, p) => {
    if (typeof p !== 'string' || !path.posix.isAbsolute(p) || UNSAFE_SBPL.test(p)) return;
    if (writable.some(w => underPath(p, w)) || list.includes(p)) return;
    list.push(p);
  };
  const withReal = (list, p) => { add(list, p); try { add(list, fs.realpathSync(p)); } catch { /* spelled only */ } };
  for (const file of [...agyFiles, ...extra]) withReal(literals, file);
  for (const file of agyFiles) {
    let real;
    try { real = fs.realpathSync(file); } catch { continue; }
    const dir = path.dirname(real);
    // Never a folder that holds something a turn can write (agy installed straight into the home folder).
    if (dir !== '/' && !writable.some(w => underPath(w, dir))) add(subpaths, dir);
  }
  const dirs = String(env.PATH || '').split(':').filter(d => path.posix.isAbsolute(d));
  for (const name of [...GEMINI_CODE_BARE_COMMANDS, ...GEMINI_CODE_PATH_TOOLS]) {
    let first = true;
    for (const dir of dirs) {
      const file = path.posix.join(dir, name);
      try { if (!fs.statSync(file).isFile()) continue; } catch { continue; }
      withReal(literals, file);
      // The install folder of the copy that runs (the first on PATH), for node, git, npm and rg only.
      if (first && GEMINI_CODE_INSTALL_TOOLS.includes(name)) {
        let folder = null;
        try { folder = installFolder(fs.realpathSync(file)); } catch { /* unresolvable */ }
        if (folder && !writable.some(w => underPath(w, folder))) add(subpaths, folder);
      }
      first = false;
    }
  }
  return { literals, subpaths };
}

// Canonical and macOS /private-stripped path variants for linked Git metadata denies.
function gitDenyVariants(gitDeny = []) {
  const out = [];
  const add = p => {
    const clean = String(p).length > 1 ? String(p).replace(/\/+$/, '') : String(p);
    if (clean && !out.includes(clean)) out.push(clean);
  };
  for (const dir of gitDeny) {
    for (const v of pathVariants(dir)) {
      add(v);
      if (process.platform === 'darwin' && /^\/private\/(?:tmp|var)(?:\/|$)/.test(v)) add(v.slice('/private'.length));
    }
  }
  return out;
}

// macOS Seatbelt profile for Gemini code matches. Everything is denied unless allowed below, and later
// rules win over earlier ones, so each deny comes after the allows it narrows. File reads are allowed
// except the denied list; writes only to the repo, agy's state entries (GEMINI_CODE_STATE_WRITES) and the
// per-turn TMPDIR (never nested .git or agy's settings); exec only from GEMINI_CODE_EXEC_PATHS and the
// per-turn allowances, with the denied tools and credential helpers last of all; mach lookups only from
// GEMINI_CODE_MACH_SERVICES; the syslog socket. The network belongs to the agy program alone (network names
// its real path and the port of spar's proxy): agy connects to that one port on this Mac and may listen.
// Every other process in the turn has no network, no DNS and no listening port. No unix socket in /private/tmp, /private/var/folders or a home folder is reachable
// (ssh-agent lives there). If agy needs a local socket of its own, allow it under the per-turn TMPDIR only.
function geminiCodeProfile(root, { gitDeny = [], home = os.homedir(), denyHomes, extraDeny = [], tmpdir = null, execLiterals = [], execSubpaths = [], network = null } = {}) {
  if (network && (!Number.isInteger(network.port) || network.port < 1 || network.port > 65535)) throw new Error('Invalid proxy port.');
  const refusal = geminiCodeRepoRefusal(root, { home, denyHomes, extraDeny });
  if (refusal) throw new Error(refusal);
  const repoPaths = pathVariants(root);
  const homePaths = pathVariants(home);
  const state = geminiCodeStateWrites(home);
  const lit = p => `(literal ${sbplEscape(p)})`;
  const sub = p => `(subpath ${sbplEscape(p)})`;
  // A rule with no filters would apply to everything, so an empty list emits no rule at all.
  const rule = (head, filters) => (filters.length ? `(${head} ${[...new Set(filters)].join(' ')})` : null);
  const mach = name => (name.endsWith('*') ? `(global-name-prefix ${sbplString(name.slice(0, -1))})` : `(global-name ${sbplString(name)})`);
  // A turn's scratch folder holds tmp (the writable TMPDIR) and home (the private home) side by side.
  const scratches = tmpdir ? variantsOf(pathVariants(tmpdir).map(dir => path.posix.dirname(dir))) : [];
  const privateHomes = variantsOf(scratches.map(dir => path.posix.join(dir, 'home')));
  const privateLaunchers = privateHomes.map(h => path.posix.join(h, GEMINI_AGENTAPI));
  const realBins = geminiCodeRealBins(homePaths);
  const agy = network && `(process-path ${sbplEscape(network.agy)})`;
  const nestedGit = r => `(regex ${sbplString('^' + regexEscape(r) + '/(.*/)?\\.[Gg][Ii][Tt](/.*)?$')})`;
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow user-preference-read)',
    '(allow ipc-posix-sem)',
    '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))',
    '(allow pseudo-tty)',
    '(allow file-read*)',
    rule('allow process-exec', [...variantsOf([...GEMINI_CODE_EXEC_PATHS, ...execSubpaths]).map(sub), ...execLiterals.map(lit)]),
    rule('allow mach-lookup', GEMINI_CODE_MACH_SERVICES.map(mach)),
    rule('deny mach-lookup', GEMINI_CODE_DENY_MACH.map(mach)),
    ...GEMINI_CODE_NETWORK_MACH.map(name => (agy ? `(deny mach-lookup (require-all ${mach(name)} (require-not ${agy})))` : `(deny mach-lookup ${mach(name)})`)),
    rule('allow file-write*', [...variantsOf([root, ...(tmpdir ? [tmpdir] : [])]).map(sub), ...state.subpaths.map(sub), ...state.literals.map(lit)]),
    rule('allow file-write* file-ioctl', [...['/dev/null', '/dev/zero', '/dev/tty', '/dev/dtracehelper', '/dev/ptmx'].map(lit),
      sub('/dev/fd'), `(regex ${sbplString('^/dev/ttys[0-9]+$')})`]),
    // The private home is a real folder of links to agy's state. The sandbox checks a write through a link
    // against the real path it resolves to, so the links add reads, never writes. The scratch folder
    // itself and the private home stay unwritable, except agy's private launcher and its staging files
    // (agy 1.5.27 writes .agentapi.<16 hex digits>.tmp and renames it over agentapi). A crash cannot
    // expose the turn's launcher to a normal agy session. The macOS sandbox regex has no {n} repeat, so
    // the 16 hex digits are spelled out.
    rule('deny file-write*', [...scratches.map(lit), ...privateHomes.map(sub)]),
    rule('allow file-write*', privateLaunchers.flatMap(file => [
      lit(file), `(regex ${sbplString('^' + regexEscape(path.posix.dirname(file)) + '/\\.agentapi\\.' + '[0-9a-f]'.repeat(16) + '\\.tmp$')})`,
    ])),
    rule('deny file-write*', realBins.map(sub)),
    rule('deny file-write*', gitDenyVariants(gitDeny).map(sub)),
    rule('deny file-write*', repoPaths.flatMap(r => [sub(path.posix.join(r, '.git')), nestedGit(r)])),
    rule('deny file-write*', variantsOf(homePaths.flatMap(h => GEMINI_CODE_SETTINGS_FILES.map(rel => path.posix.join(h, rel)))).map(sub)),
    rule('deny file-read* file-write*', geminiCodeDeniedPaths({ home, denyHomes, extraDeny }).map(sub)),
    '(allow system-socket)',
    // agy must listen at startup. macOS cannot hold a listener to localhost: these two rules also permit
    // one on every address (tested on macOS 26). So the rules name the program: nothing else can listen.
    ...(agy ? [
      `(allow network-outbound (require-all (remote ip "localhost:${network.port}") ${agy}))`,
      `(allow network-bind (require-all (local ip "localhost:*") ${agy}))`,
      `(allow network-inbound (require-all (local ip "localhost:*") ${agy}))`,
    ] : []),
    rule('allow network-outbound', ['/private/var/run/syslog'].map(lit)),
    // Last of all, after every allow: the denied tools, credential helpers and gh.
    rule('deny process-exec', [...realBins.map(sub), ...privateHomes.map(sub), ...variantsOf(GEMINI_CODE_DENY_EXEC).map(lit), ...GEMINI_CODE_DENY_EXEC_REGEX.map(r => `(regex ${sbplString(r)})`)]),
    // Only the turn's own sandbox-exec and agy itself can start agy.
    agy && rule('deny process-exec', [
      `(require-all ${lit(network.agy)} (require-not ${agy}) (require-not (process-path "/usr/bin/sandbox-exec")))`,
    ]),
  ].filter(Boolean).join('\n');
}

// The recipe a gemini-code probe pass is recorded under: a hash of the profile template (fixed paths,
// no per-machine allowances), both settings variants, the launch arguments, the probe revision and the
// Darwin major version (one per macOS major). Any edit to the profile, its lists or the settings makes
// earlier passes stop counting.
function geminiCodeRecipeId({ release = os.release(), platform = process.platform } = {}) {
  const template = geminiCodeProfile('/__spar_repo__', { home: '/__spar_home__', tmpdir: '/__spar_tmp__', extraDeny: ['/__spar_extra__'],
    network: { agy: '/__spar_agy__', port: 1 } });
  const system = platform === 'darwin' ? `darwin-${String(release).split('.')[0]}` : String(platform);
  const digest = createHash('sha256').update(JSON.stringify({
    template, settings: [geminiCodeSettings(false), geminiCodeSettings(true)], args: geminiCodeArgs(), hosts: require('./egress-proxy').manifest.gemini,
    probe: GEMINI_CODE_PROBE_REVISION, system,
  })).digest('hex').slice(0, 16);
  return `gemini-code-${digest}`;
}

// Config folders of both players (named profiles, CLAUDE_CONFIG_DIR, CODEX_HOME). They join the denied
// list, since their sign-ins can live outside the default ~/.claude and ~/.codex.
function geminiCodeExtraDeny(players = [], env = process.env) {
  const out = [];
  for (const dir of [...players.map(p => p?.configDir), env.CLAUDE_CONFIG_DIR, env.CODEX_HOME]) {
    if (typeof dir === 'string' && path.posix.isAbsolute(dir) && !out.includes(dir)) out.push(dir);
  }
  return out;
}

// The prompt goes on stdin as one stream-json user event (agy needs --output-format stream-json with
// --input-format stream-json), never in argv: argv shows in ps and is limited in size.
const geminiStreamInput = prompt => JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';

function geminiCodeArgs({ web = false, model, effort, resume, timeoutSec = GEMINI_CODE_PRINT_TIMEOUT_SEC } = {}) {
  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--mode', 'accept-edits',
    '--disable-slash-commands',
    '--settings', geminiCodeSettings(web),
    '--print-timeout', `${timeoutSec}s`,
  ];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (geminiSession(resume)) args.push('--conversation', resume);
  return args;
}

// agy's own --print-timeout always ends before spar's process timeout, so agy reports its result first.
function geminiCodeTimeouts(timeoutMs) {
  if (!timeoutMs) return { printSec: GEMINI_CODE_PRINT_TIMEOUT_SEC, runMs: 30 * 60 * 1000 };
  const total = Math.max(2, Math.floor(timeoutMs / 1000));
  const printSec = Math.max(1, total - Math.min(60, Math.max(1, Math.floor(total / 10))));
  return { printSec, runMs: Math.max(timeoutMs, (printSec + 1) * 1000) };
}

// A fresh scratch folder for one turn, inside spar's own private scratch folder: tmp is the turn's
// writable TMPDIR, home its private home. owner names the home whose agy lock guards the turn, for
// sweepGeminiTurns.
function geminiTurnScratch(home) {
  const dir = fs.mkdtempSync(path.join(scratchDir(), 'gemini-turn-'));
  try {
    fs.chmodSync(dir, 0o700);
    for (const name of ['tmp', 'home']) fs.mkdirSync(path.join(dir, name), { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'owner'), fs.realpathSync(home), { flag: 'wx', mode: 0o600 });
    return fs.realpathSync(dir);
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// Removes turn scratch folders a force-killed spar left behind. A turn holds the exclusive agy lock from
// before its scratch folder exists until after it is removed, so under that lock every folder owned by
// this home is stale. Folders of another home are left to that home. Returns how many were removed.
function sweepGeminiTurns(home = os.homedir(), tmp = os.tmpdir()) {
  if (IS_WIN) return 0;
  const list = dir => { try { return fs.readdirSync(dir); } catch { return []; } };
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const ownedByMe = stat => uid === undefined || stat.uid === uid;
  const ownedFolder = dir => {
    try {
      const stat = fs.lstatSync(dir);
      return stat.isDirectory() && ownedByMe(stat);
    } catch { return false; }
  };
  let real;
  try { real = fs.realpathSync(home); } catch { return 0; }
  const owned = list(tmp).filter(name => name.startsWith('spar-'))
    .map(name => path.join(tmp, name)).filter(ownedFolder)
    .flatMap(parent => list(parent).filter(turn => turn.startsWith('gemini-turn-')).map(turn => path.join(parent, turn)))
    .filter(ownedFolder)
    .filter(dir => {
      try {
        const file = path.join(dir, 'owner');
        const stat = fs.lstatSync(file);
        return stat.isFile() && stat.size <= 4096 && ownedByMe(stat) && fs.readFileSync(file, 'utf8') === real;
      }
      catch { return false; }
    });
  if (!owned.length) return 0;
  const release = lockAgy(home, false, 0);
  try { for (const dir of owned) fs.rmSync(dir, { recursive: true, force: true }); }
  finally { release(); }
  return owned.length;
}

// The private home links what exists in the real one: agy's state entries except bin and spar's locks,
// each top-level entry of ~/.gemini, and the login Keychain (macOS finds it through $HOME/Library).
// Only links are made, only to entries that exist, and nothing is created in the real
// folders. An absent entry gets no link: agy's attempt to create it in the private home is denied.
function linkGeminiHome(home, privateHome) {
  const turnState = path.join(privateHome, GEMINI_STATE_DIR);
  fs.mkdirSync(path.join(turnState, 'bin'), { recursive: true, mode: 0o700 });
  const link = (from, to) => {
    if (!fs.existsSync(from) || fs.lstatSync(to, { throwIfNoEntry: false })) return;
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    fs.symlinkSync(from, to);
  };
  const mirror = (from, to, skip) => {
    let names = [];
    try { names = fs.readdirSync(from); } catch { return; }
    for (const name of names) if (!skip(name)) link(path.join(from, name), path.join(to, name));
  };
  mirror(path.join(home, GEMINI_STATE_DIR), turnState, name => name === 'bin' || name.startsWith('agy-launcher.'));
  mirror(path.join(home, '.gemini'), path.dirname(turnState), name => name === path.basename(GEMINI_STATE_DIR));
  for (const rel of ['Library/Keychains', 'Library/Preferences/com.apple.security.plist']) {
    link(path.join(home, rel), path.join(privateHome, rel));
  }
}

// spar's own proxy for one turn, the only thing agy can connect to. It passes on connections to the hosts in
// lib/egress-proxy.js and nothing else, and keeps no header or content. asked holds the host names agy
// wanted, for the probe's evidence and for a failed turn's message, and ech those of tunnels passed with ECH.
// The manifest entry goes to the proxy itself: only that list lets agy's ECH through.
async function openGeminiNetwork(lost) {
  const { start, target, manifest } = require('./egress-proxy');
  const asked = new Set(), nowhere = new Set(), ech = new Set();
  let proxy;
  try {
    proxy = await start(manifest.gemini, lost, authority => {
      if (asked.size < 50) asked.add(/^[a-z0-9.-]{1,253}:\d{1,5}$/i.test(authority) ? authority.toLowerCase() : 'an invalid address');
    }, { token: require('node:crypto').randomBytes(24).toString('hex'), nowhere: name => nowhere.add(name), echPassed: host => ech.add(host) });
  } catch { throw new Error("spar could not start its local proxy, so Gemini's code turn did not start. Try again."); }
  return { port: proxy.port, url: proxy.url, close: proxy.close, ech: () => [...ech], nowhere: () => [...nowhere], asked: () => [...asked], refused: () => [...asked].filter(host => !target(host, manifest.gemini)) };
}

// Variables a Gemini code turn never gets: the ssh-agent socket, Google Cloud project and Vertex
// routing (agy signs in with your Google account, not a Cloud project), the person's own proxies (only
// spar's proxy is reachable, see openGeminiNetwork), and GEMINI_CLI_HOME (spar sets the turn's home through HOME, since
// it has not confirmed that agy reads GEMINI_CLI_HOME).
const GEMINI_CODE_STRIP_ENV = /^(?:SSH_AUTH_SOCK|SSH_AGENT_PID|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_PROJECT_ID|GOOGLE_CLOUD_LOCATION|GOOGLE_GENAI_USE_VERTEXAI|GEMINI_CLI_HOME|(?:HTTP|HTTPS|ALL|FTP|NO)_PROXY|NODE_USE_ENV_PROXY|TMPDIR|npm_config_(?:cache|userconfig|update_notifier))$/i;

// The environment of a Gemini code turn: geminiEnv's code-mode stripping, the variables above removed,
// the turn's own TMPDIR and private home (a sibling of the TMPDIR in the turn's scratch folder), and npm
// kept off ~/.npmrc (denied) and ~/.npm (not writable).
function geminiCodeEnv(root, tmpdir, proxy) {
  const env = geminiEnv(false, root);
  for (const key of Object.keys(env)) {
    if (GEMINI_CODE_STRIP_ENV.test(key)) delete env[key];
  }
  return { ...env, HOME: path.join(path.dirname(tmpdir), 'home'), TMPDIR: tmpdir, npm_config_cache: path.join(tmpdir, 'npm-cache'), npm_config_userconfig: '/dev/null', npm_config_update_notifier: 'false',
    ...(proxy && { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy }) };
}

// Everything one sandboxed Gemini code launch needs: the profile, the environment and the TMPDIR it
// names. Refuses a repo inside a denied folder and an agy inside any writable path. The probe uses
// the same function, so it tests the production profile. Call it while holding beginAgentapiGuard.
// cleanup removes the turn's scratch folder.
// network is spar's proxy (openGeminiNetwork). Without it nothing in the turn has a network. networkProgram
// lets the probe check the rules for agy with a program of its own.
function prepareGeminiCodeTurn({ root, gitDeny, home = os.homedir(), denyHomes, extraDeny = [], recalling = false, extraExec = [], network, networkProgram }) {
  if (!root) throw new Error('Code matches need the repository path.');
  const deny = [...new Set([...geminiCodeExtraDeny([], process.env), ...(extraDeny || [])])];
  const refusal = geminiCodeRepoRefusal(root, { home, denyHomes, extraDeny: deny });
  if (refusal) throw new Error(refusal);
  const scratch = geminiTurnScratch(home);
  const tmpdir = path.join(scratch, 'tmp');
  const cleanup = () => fs.rmSync(scratch, { recursive: true, force: true });
  try {
    const repos = variantsOf([root, path.resolve(root)]);
    // The OS follows a symlink before resolving a following "..".
    try { repos.push(fs.realpathSync.native(root)); } catch { /* no resolved spelling */ }
    if (repos.some(repo => underPath(scratch, repo))) {
      throw new Error(`Refusing Gemini code turn: the scratch folder (${scratch}) is inside the repository (${root}).`);
    }
    const writable = geminiCodeWritablePaths(root, { home, tmpdir });
    const agyFiles = require('./run').pinnedFiles('agy');
    const binary = geminiCodeBinaryRefusal(agyFiles, geminiCodeAgyGuarded(writable, home));
    if (binary) throw new Error(binary);
    const script = geminiCodeScriptRefusal();
    if (script) throw new Error(script);
    const env = playEnv(geminiCodeEnv(root, tmpdir, network?.url), recalling);
    linkGeminiHome(home, env.HOME);
    const exec = geminiCodeExecPaths({ env, agyFiles, writable, extra: extraExec });
    const program = networkProgram || agyFiles[0];
    const profile = geminiCodeProfile(root, { gitDeny, home, denyHomes, extraDeny: deny, tmpdir, execLiterals: exec.literals, execSubpaths: exec.subpaths,
      network: network && program ? { agy: fs.realpathSync(program), port: network.port } : null });
    return { profile, env, scratch, tmpdir, cleanup };
  } catch (error) { cleanup(); throw error; }
}

// The up-front check for a match: the repo and the pinned agy, before any player starts.
function geminiCodePreflight(root, { home = os.homedir(), extraDeny = [] } = {}) {
  return geminiCodeRepoRefusal(root, { home, extraDeny: [...geminiCodeExtraDeny([], process.env), ...extraDeny] }) ||
    geminiCodeBinaryRefusal(require('./run').pinnedFiles('agy'), geminiCodeAgyGuarded(geminiCodeWritablePaths(root, { home }), home)) ||
    geminiCodeScriptRefusal();
}

function geminiCodeRefusal(version, platform = process.platform, passes, top = null) {
  if (platform !== 'darwin') return 'Gemini code matches are supported on macOS only.';
  const status = probeStatus('gemini-code', version, platform, passes, false, top);
  if (status === 'current') return null;
  if (status === 'version_timeout') return 'agy took too long to report its version.';
  if (status === 'no_version') return 'spar could not read the installed agy version for Gemini code matches.';
  if (status === 'stale') {
    const installed = version === undefined ? cliVersion('agy', { top }) : version;
    return `Gemini${installed ? ` (agy ${installed})` : ''} does not match its code-mode probe pass. Run spar runs probe gemini-code on this Mac.`;
  }
  return GEMINI_CODE_REFUSAL;
}

function createGeminiStreamParser({ provenance, onStep, onText, onMode, onSearch } = {}) {
  let session = null, result, live = '';
  const steps = new Map();
  const stepDenials = [];
  // What each permission-denied tool step tried: the tool and its argument (the command line for a command).
  const stepCommands = [];
  const search = watchWebSearch('gemini', onSearch);
  const parse = lines(e => {
    search?.(e);
    const payload = e[e.event];
    if (!payload || !['init', 'step_update', 'result'].includes(e.event)) return;
    const id = payload.conversation_id || e.conversation_id;
    if (geminiSession(id)) {
      session = id;
      if (provenance) provenance.conversation_id = id;
    }
    if (provenance && typeof payload.model === 'string') provenance.model = payload.model;
    if (e.event === 'result') result = payload;
    if (e.event !== 'step_update') return;
    if (payload.step_type === 'agent_response' && typeof payload.text_delta === 'string') {
      live += payload.text_delta;
      onText?.(live);
    }
    if (payload.step_type === 'tool') {
      const name = short(payload.tool_info?.name || payload.tool_name || 'tool');
      const err = payload.tool_info?.error ?? payload.error;
      const errMsg = typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : '';
      // A denied step's error quotes the command it tried, so it is redacted like the command itself.
      const errText = errMsg ? geminiDeniedText(errMsg, 160) : '';
      if (errMsg && /^permission check failed(?:$| for )/i.test(errMsg.trim())) {
        stepDenials.push(errText);
        const said = /^permission check failed for ([\w.-]+) "([\s\S]*?)"(?=:|$)/i.exec(errMsg.trim());
        const info = payload.tool_info || {};
        stepCommands.push({
          tool: said?.[1] || name,
          argument: geminiArgText(info.args ?? info.arguments ?? info.input ?? payload.args ?? payload.input) || said?.[2] || '',
        });
      }
      if (!steps.has(payload.step_index)) {
        onMode?.('tool', { dir: geminiToolDir(name) });
        onStep?.(`using ${name}`);
      }
      steps.set(payload.step_index, {
        step_index: payload.step_index, name, state: payload.state,
        duration_seconds: payload.duration_seconds,
        ...(errMsg ? { error: errText } : {}),
      });
    }
  });
  return { parse, state: () => ({ session, result, live, steps, stepDenials, stepCommands }) };
}

const GEMINI_NETWORK_LOST = "spar's local proxy stopped, so it stopped Gemini's code turn. Try again.";
async function runGeminiCodeTurn({
  prompt, root, gitDeny, web = false, model, effort, resume, provenance, onStep, onText, onMode, onSearch,
  signal, recalling = false, timeoutMs, matchId, home, denyHomes, extraDeny, onData, onStderr,
  login = 'agy (sign in to Google AI)', network: shared,
}) {
  if (process.platform !== 'darwin') throw new Error('Gemini code matches are supported on macOS only.');
  if (!root) throw new Error('Code matches need the repository path.');
  const agy = require('./run').pinnedFiles('agy')[0];
  // agy cannot go on without the proxy, so losing it stops the turn. shared is the probe's own network.
  const halt = new AbortController();
  let lostNetwork = false;
  const network = shared ?? await openGeminiNetwork(() => { lostNetwork = true; halt.abort(); });
  const onAbort = () => halt.abort(signal.reason);
  let restore, turn;
  try {
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    // The guard comes first, so a turn's scratch folder only exists while its lock is held.
    restore = beginAgentapiGuard(home || os.homedir(), agy, matchId);
    turn = prepareGeminiCodeTurn({ root, gitDeny, home, denyHomes, extraDeny, recalling, network });
  } catch (error) {
    signal?.removeEventListener('abort', onAbort);
    if (!shared) network.close();
    try { restore?.(); } catch (restoreError) { error.message += ' ' + restoreError.message; }
    throw error;
  }
  let r, stream;
  try {
    const { printSec, runMs } = geminiCodeTimeouts(timeoutMs);
    const args = geminiCodeArgs({ web, model, effort, resume, timeoutSec: printSec });
    stream = createGeminiStreamParser({ provenance, onStep, onText, onMode, onSearch: web ? onSearch : undefined });
    try {
      r = await runCli('agy', args, {
        cwd: root,
        input: geminiStreamInput(prompt),
        signal: halt.signal,
        timeoutMs: runMs,
        sandboxProfile: turn.profile,
        env: turn.env,
        onData: chunk => { onData?.(chunk); stream.parse(chunk); },
        onStderr,
      });
    } catch (error) {
      if (error?.timedOut) {
        const { result: res, live: partial } = stream.state();
        const kept = (typeof res?.response === 'string' && res.response.trim()) || partial.trim();
        if (kept) error.partialText = kept;
      }
      // discardReply keeps the turn deadline from accepting partial text or turning this into a timeout.
      if (lostNetwork) Object.assign(error, { message: GEMINI_NETWORK_LOST, interrupted: true, discardReply: true });
      throw error;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!shared) network.close();
    try {
      try { turn.cleanup(); } finally { restore(); }
    } catch (error) {
      // A failed clean-up replaces the turn's own error, so a lost proxy is marked on it again.
      if (lostNetwork) Object.assign(error, { message: `${GEMINI_NETWORK_LOST} ${error.message}`, interrupted: true, discardReply: true });
      throw error;
    }
  }
  stream.parse('\n');
  const { session, result, live, steps, stepDenials, stepCommands } = stream.state();
  if (provenance) {
    provenance.usage = result?.usage;
    provenance.tool_steps = [...steps.values()];
    if (stepDenials.length) provenance.denied_steps = stepDenials;
    if (typeof result?.response === 'string') provenance.reply = result.response;
  }
  const denied = Array.isArray(result?.denied_actions) && result.denied_actions.length ? result.denied_actions : null;
  let actions = null, commands = null;
  if (denied) {
    actions = denied.map(geminiDeniedAction);
    commands = geminiDeniedCommands(denied, stepCommands);
    if (provenance) {
      provenance.denied_actions = actions;
      provenance.denied_commands = commands;
    }
  }
  const rawText = typeof result?.response === 'string' && result.response.trim() ? result.response : live;
  // A failure of the launch itself (exit code, status, finish reason) is classified before a denial, so a
  // denial never makes a failed launch resumable or hides a stop. A denial alone may have an empty reply.
  // A lost proxy stopped the turn, so its result does not count even when agy still exited normally.
  const launchFailed = lostNetwork || r.code !== 0 || !result || (result.status !== undefined && result.status !== 'SUCCESS') || result.finished_reason;
  if (launchFailed || (!denied && !rawText.trim())) {
    const details = result?.error || result?.finished_reason;
    const message = tidyError('Gemini (Antigravity)', {
      ...r, stdout: typeof details === 'string' ? details : '', stderr: r.stderr,
    }, login);
    const refused = network.refused(), nowhere = network.nowhere();
    const err = new Error(lostNetwork ? GEMINI_NETWORK_LOST : message +
      (refused.length ? ` agy also asked for ${refused.join(', ')}, which spar does not let a Gemini code turn reach.` : '') +
      (nowhere.length ? ` There is no public address for ${nowhere.join(', ')}. Check the DNS, VPN or filter settings of this Mac.` : ''));
    // What kind of failure this is, for a caller that resumes after a denial: only agyFailed is a plain
    // agy failure. agy ended by a signal (code null), an aborted turn or a lost proxy is an interrupt.
    if (lostNetwork) err.discardReply = true;
    if (lostNetwork || r.code === null || signal?.aborted) err.interrupted = true;
    else if (message.startsWith(GEMINI_SIGNED_OUT_PREFIX)) err.signedOut = true;
    else if (message.startsWith(GEMINI_USAGE_LIMIT_PREFIX)) err.usageLimit = true;
    else err.agyFailed = true;
    if (stepDenials.length) err.stepDenials = stepDenials;
    if (actions) err.deniedActions = actions;
    if (signal?.aborted && rawText.trim()) err.partialText = rawText.trim();
    // A lost proxy stops the match, so it is never also a lost session, which would be tried again.
    if (!lostNetwork && resume && /conversation .{1,170} not found/i.test([details, r.stderr].join(' '))) err.lostSession = true;
    throw err;
  }
  if (denied) {
    // The denial stays a denial: the caller may resume the conversation, never widen what is allowed.
    throw Object.assign(new Error(`Gemini action denied: ${actions.join(', ')}.`), {
      deniedActions: actions,
      deniedCommands: commands,
      session: session || resume || null,
      result,
      exitCode: r.code,
      stepDenials,
    });
  }
  return { text: rawText.trim(), rawText, session: session || resume || null, result, stepDenials, exitCode: r.code };
}

function geminiChatSettings(web) {
  // Explicit denies take precedence over saved grants. The command allowlist is empty.
  const deny = ['command(*)', 'read_file(*)', 'write_file(*)', 'mcp(*)', 'execute_url(*)', 'download_url(*)'];
  if (!web) deny.push('read_url(*)');
  const settings = JSON.stringify({
    allowNonWorkspaceAccess: false, toolPermission: 'strict', permissions: { allow: [], deny },
  });
  if (!IS_WIN) return settings;
  const file = path.join(scratchDir(), `gemini-chat-settings-${web ? 'web' : 'offline'}.json`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, settings, { flag: 'wx', mode: 0o600 });
  return file;
}

const geminiSignedOut = /authentication required|not authenticated|not logged in|not signed in|please sign in/i;
// How tidyError starts its message for an expired sign-in and for a usage limit on a Gemini code turn.
const GEMINI_SIGNED_OUT_PREFIX = "Gemini (Antigravity)'s sign-in on this computer";
const GEMINI_USAGE_LIMIT_PREFIX = "Gemini (Antigravity) hit your plan's usage limit";
const geminiSession = id => typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id);
const geminiDeniedAction = action => {
  const label = typeof action === 'string' ? action :
    action?.command || [action?.action, action?.target].filter(Boolean).join(' ') || JSON.stringify(action);
  return geminiDeniedText(label, 160);
};
// Text from a denied tool call as spar records or prints it: control characters removed, then redacted,
// then cut to max characters. Redaction comes first, so the cut never leaves part of a secret behind.
function geminiDeniedText(text, max) {
  const { redactor } = require('./hub/redact');
  return short(redactor()(String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')), max);
}
// How many denied commands spar names in one line, follow-up or warning.
const GEMINI_DENIED_SHOWN = 5;
// Denied commands as one line: the first GEMINI_DENIED_SHOWN in backticks, then "and N more".
function geminiDeniedList(commands) {
  const shown = commands.slice(0, GEMINI_DENIED_SHOWN).map(text => `\`${text}\``).join(', ');
  return commands.length > GEMINI_DENIED_SHOWN ? `${shown} and ${commands.length - GEMINI_DENIED_SHOWN} more` : shown;
}

// The longest denied command text spar records or prints.
const GEMINI_DENIED_TEXT_MAX = 200;
// The argument of a tool call as agy reports it: a string, a list of words, or an object holding one.
function geminiArgText(value, depth = 0) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.every(item => typeof item === 'string') ? value.join(' ') : '';
  if (!value || typeof value !== 'object' || depth > 2) return '';
  for (const key of ['CommandLine', 'command_line', 'commandLine', 'command', 'cmd', 'argv', 'args', 'arguments',
    'argument', 'target', 'path', 'url', 'query']) {
    const text = value[key] == null ? '' : geminiArgText(value[key], depth + 1);
    if (text) return text;
  }
  return '';
}
// One denied action as { tool, argument }: "command(npm ci)", "command", or an object such as
// { action: 'command', target: 'npm ci' }.
function geminiDeniedEntry(action) {
  if (typeof action === 'string') {
    const call = /^([\w.-]+)\(([\s\S]*)\)$/.exec(action.trim());
    return call ? { tool: call[1], argument: call[2] } : { tool: action.trim(), argument: '' };
  }
  if (!action || typeof action !== 'object') return { tool: '', argument: '' };
  const tool = [action.action, action.tool, action.tool_name, action.name, action.type].find(t => typeof t === 'string') || '';
  return { tool, argument: geminiArgText(action) };
}
// What Gemini tried, one line each: the command string for a command, otherwise the tool and its argument.
// Redacted, then cut to GEMINI_DENIED_TEXT_MAX characters. An action agy reported without its argument
// takes the argument of a permission-denied tool step: the first one for the same tool, otherwise the
// next one in order. A step whose argument an explicit action already names is never used for a bare one.
function geminiDeniedCommands(denied, stepCommands = []) {
  const { redactor } = require('./hub/redact');
  const redact = redactor();
  const isCommand = tool => !tool || /^(?:run_)?(?:shell_)?command$|^shell$/i.test(tool);
  const sameTool = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase() || (isCommand(a) && isCommand(b));
  const entries = denied.map(geminiDeniedEntry);
  const spare = stepCommands.filter(step => step.argument);
  for (const { argument } of entries) {
    const named = String(argument || '').trim();
    if (!named) continue;
    const taken = spare.findIndex(step => String(step.argument).trim() === named);
    if (taken >= 0) spare.splice(taken, 1);
  }
  return entries.map(entry => {
    let { tool, argument } = entry;
    if (!argument && spare.length) {
      const match = tool ? spare.findIndex(step => sameTool(step.tool, tool)) : -1;
      const [step] = spare.splice(match < 0 ? 0 : match, 1);
      tool ||= step.tool;
      argument = step.argument;
    }
    const command = isCommand(tool);
    const text = argument ? (command ? argument : `${tool} ${argument}`) : `${tool || 'action'} (agy did not say which)`;
    return short(redact(String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim()), GEMINI_DENIED_TEXT_MAX);
  });
}
// The message that resumes a Gemini code turn after a denial. It names what code mode allows; it never
// asks for, or grants, anything more.
function geminiDeniedFollowUp(commands) {
  return `spar's code mode did not allow ${geminiDeniedList(commands)}. That stays blocked: do not run it again or look for a way around it.\n\n` +
    `The commands you can run are: ${GEMINI_CODE_BARE_COMMANDS.join(', ')}, and these exact commands: ` +
    `${GEMINI_CODE_EXACT_COMMANDS.join(', ')}. You can still read and edit files in the repository.\n\n` +
    'Continue the task without the blocked command, then finish your turn with the reply the task asked for ' +
    '(with the VERDICT line if it asked for one).';
}

// Codex features a chat match never needs (names checked with `codex features list`, codex-cli 0.173).
const CODEX_CHAT_FEATURES_OFF = ['apps', 'plugins', 'remote_plugin', 'in_app_browser', 'computer_use',
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access'];

const CODEX_IMAGE_FEATURES_OFF = [...CODEX_CHAT_FEATURES_OFF, 'shell_tool', 'unified_exec', 'view_image'];
const imageSupport = new Map();

function playWithConnectorRecipe(agent, options) {
  const use = options.noHistory && !options.noTools ? 'turns with no history' : undefined;
  let busy = false;
  const refusal = connectorRefusal(agent.id, options.web, null, use, () => { busy = true; });
  // A player alone exits 42 for a busy agy and 44 for a pass that went stale. Other connector turns are reported as before.
  if (refusal) throw Object.assign(new Error(refusal), use && { code: busy ? 'busy' : 'history_not_off' });
  return recipes[agent.id.split('@')[0]].play(agent, options);
}

// Launches whose installed Codex was seen to list exec --ignore-user-config. Only a yes is kept, so
// a Codex updated while spar runs is looked at again.
const ignoreUserConfigSeen = new Set();
// Per match, the ChatGPT players that showed they cannot search with the code-mode host off. The next match
// looks again, so nothing carries over to another account or a Codex update.
const codexCannotSearch = new WeakMap();

// Claude's own message counts, unless the ID after its colon is that of another chat.
// Any other wording must name this chat.
function lostConversation(text, id) {
  const own = /\bno conversation found with (?:session id|the provided id)\b(?::[ \t]*["']?([\w-]+))?/i.exec(text);
  if (own) return !own[1] || own[1].toLowerCase() === String(id).toLowerCase();
  const safe = String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\bconversation (?:with )?(?:session )?(?:id:? )?["']?${safe}["']? (?:was )?not found\\b`, 'i').test(text);
}

const AGENTS = {
  claude: {
    id: 'claude', name: 'Claude', bin: 'claude', install: 'npm i -g @anthropic-ai/claude-code', login: 'claude  (then /login)',
    color: 'orange',
    async play(options) {
      const onText = options.onText;
      const say = options.onRenewing ?? options.onWarning ?? options.onStep;
      let first = true;
      return renewing.twice(this, {
        allowance: options.renewal ?? renewing.allowance(),
        signal: options.renewalSignal ? AbortSignal.any([options.signal, options.renewalSignal].filter(Boolean)) : options.signal,
        deadlineAt: options.deadlineAt,
        say,
        tick: options.onOutput,
        beforeAgain: options.beforeAgain,
        connector: options.connector,
        subscription: !options.keepKeys && !require('./usage').apiKeySignIn(this.id),
      }, async () => {
        try {
          return await this.playOnce(options);
        } catch (error) {
          if (first && error.renewing && error.again && !error.begun) onText?.('');
          first = false;
          throw error;
        }
      });
    },
    async playOnce({ prompt, onPrompt, hasFiles, cwd, reviewDir, root, gitDeny, testRules = [], code, web, model, effort, keepKeys, onStep, onText, onMode, onSearch, resume, provenance, connector, noTools, signal, timeoutMs, recall, recalling, onLockdownIgnored, onToolError, usage, onOutput, watchLease, solo, noHistory, onBoundary }) {
      if (noTools) requireNoTools(this);
      const refusal = connector && connectorRefusal('claude');
      if (refusal) throw new Error(refusal);
      const args = [...recipes.claude.streamArgs, ...(noHistory ? ['--no-session-persistence'] : [])];
      if (resume) args.push('--resume', resume);
      else if (!code) {
        const persona = chatPersona('claude', web);
        args.push('--system-prompt', persona);
        if (provenance) provenance.system_prompt = persona;
      }
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      if (connector) args.push(...claudeConnectorArgs(web));
      else if (code) {
        if (!root) throw new Error('Code matches need the repository path.');
        const webTool = web ? ['WebSearch'] : [];
        // No settings sources at all: your user, project and local settings could otherwise add sandbox
        // exclusions, writable paths or network domains. Sign-in isn't a setting, so it still works.
        args.push('--setting-sources', '', '--strict-mcp-config', '--permission-mode', 'acceptEdits',
          '--tools', ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', ...webTool].join(','),
          '--disallowedTools', 'WebFetch,mcp__*', '--settings', claudeCodeSettings(root, gitDeny),
          // testRules: the project's own test command (lib/test-command.js), in the same sandbox as the rest.
          '--allowedTools', [...new Set(['Read', 'Glob', 'Grep', 'Edit', 'Write', ...TEST_COMMANDS, ...testRules, ...webTool])].join(','));
      } else {
        args.push('--permission-mode', 'dontAsk', '--settings', claudeChatSettings());
        const webTools = web ? ['WebSearch'] : [];
        if (recall) {
          // Recall search, chat matches only. This launch is held to spar's own server: none of your Claude
          // settings (they could allow Bash or add hooks), no MCP server but spar's, and no built-in tool that
          // reads files or runs commands, so the hub's files cannot be read around the server. Every flag is
          // spelled as claude --help prints it.
          const search = web ? ['WebSearch'] : [];
          const denied = web ? RECALL_DENIED_TOOLS : [...RECALL_DENIED_TOOLS, 'WebSearch'];
          args.push('--setting-sources', '', '--mcp-config', claudeMcpConfig(recall), '--strict-mcp-config',
            '--tools', search.join(','), '--disallowedTools', denied.join(','),
            '--allowedTools', [...recall.tools.map(tool => `mcp__${recall.server}__${tool}`), ...search].join(','));
        } else {
          const tools = ['Read', 'Glob', 'Grep', ...webTools].join(',');
          args.push('--setting-sources', '', '--strict-mcp-config', '--tools', tools, '--allowedTools', tools);
        }
      }
      let result = '', live = '', assistantText = '', session = null, child = null, breach = null;
      let incomplete = false; // the last message was refused or cut off at its length limit
      let finished = false; // the CLI reported the end of the turn
      let limited = false; // the plan refused the request for its limit
      let before = ''; // text from before the last tool use
      let blocks = []; // the text blocks since then
      let errorText; // the text of a result that reports an error
      let reported = ''; // every field of such a result that can say what went wrong
      const renewBag = claudeRenewBag();
      const seen = new Set();
      const ignored = kind => onLockdownIgnored?.(kind);
      const check = connector ? claudeConnectorCheck(web, ignored, onToolError, { noTools }) : null;
      const guard = connector ? claudeTextGuard() : null;
      let guardedStop = false;
      if (connector) prompt = claudeConnectorPrompt(prompt, web, hasFiles);
      else if (!code && hasFiles) prompt += '\n\n' + fileRule(!recall);
      onPrompt?.(prompt);
      // The first breach stops the player's whole process group. Nothing after it is read.
      const stop = what => { if (!breach) { breach = what; killTree(child); } };
      let kind;
      const lockdown = () => Object.assign(new Error(`Claude Code reported ${breach} (${kind}), which spar does not allow in connector runs. The turn was stopped and its reply discarded.`), { lockdown: true, kind });
      const search = web ? watchWebSearch('claude', onSearch) : undefined;
      const parse = lines(e => {
        claudeRenewSee(renewBag, e);
        if (breach || guardedStop) return;
        const verdict = check?.(e);
        if (verdict?.breach) { kind = verdict.kind || 'MCP server'; stop(verdict.breach); return; }
        if (guard?.(e)) { guardedStop = true; killTree(child); return; }
        if (verdict?.skip || (check && !check.reported())) return;
        search?.(e);
        if (e.session_id) session = e.session_id;
        if (provenance) {
          if (e.session_id) provenance.session_id = e.session_id;
          const reported = e.type === 'assistant' ? e.message?.model : e.type === 'system' && e.subtype === 'init' ? e.model : null;
          if (typeof reported === 'string') provenance.model = reported;
          if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
            const blocks = e.message.content.filter(block => block?.type === 'text' && typeof block.text === 'string');
            if (blocks.length) (provenance.assistant_messages ||= []).push(blocks.map(block => block.text).join(''));
          }
          if (e.type === 'result') {
            provenance.usage = e.usage;
            provenance.model_usage = e.modelUsage;
            provenance.total_cost_usd = e.total_cost_usd;
            if (typeof e.model === 'string') provenance.model = e.model;
            // The text of an error is never recorded as what the player answered.
            if (typeof e.result === 'string' && !e.is_error && !e.subtype?.startsWith('error')) provenance.reply = e.result;
          }
        }
        if (e.type === 'rate_limit_event' && e.rate_limit_info?.status === 'rejected') {
          limited = true;
          const resetsAt = Number(e.rate_limit_info.resetsAt);
          onMode?.('limit', { resumeAt: Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt * 1000 : null });
        }
        if (e.type === 'stream_event' && e.event && e.event.type === 'content_block_start' && e.event.content_block?.type === 'text' && typeof e.event.content_block.text === 'string' && e.event.content_block.text) {
          live += e.event.content_block.text;
          if (onText) onText(live);
        }
        if (e.type === 'stream_event' && e.event && e.event.type === 'content_block_delta' && e.event.delta) {
          if (e.event.delta.type === 'text_delta') { live += e.event.delta.text; if (onText) onText(live); }
          if (e.event.delta.type === 'thinking_delta') { onMode?.('think'); if (onStep) onStep('thinking'); }
        }
        if (e.type === 'stream_event' && typeof e.event?.delta?.stop_reason === 'string') {
          incomplete = ['refusal', 'max_tokens'].includes(e.event.delta.stop_reason) && e.event.delta.stop_reason;
        }
        if (e.type === 'assistant' && e.message && Array.isArray(e.message.content)) {
          const textBlocks = e.message.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('');
          if (textBlocks) blocks.push(assistantText = textBlocks);
          for (const b of e.message.content) if (b?.type === 'tool_use' && !seen.has(b.id)) { seen.add(b.id); onMode?.('tool', { dir: claudeToolDir(b.name) }); if (onStep) onStep(claudeStep(b)); before = written() || before; live = ''; assistantText = ''; blocks = []; onBoundary?.(); }
        }
        if (e.type === 'result') finished = true;
        if (e.type === 'result' && (e.is_error || e.subtype?.startsWith('error'))) incomplete ||= 'error';
        if (e.type === 'result' && typeof e.result === 'string') result = e.result;
        if (e.type === 'result' && (e.is_error || e.subtype?.startsWith('error'))) {
          errorText = result.trim();
          // terminal_reason is a plain status such as "completed", so it counts only when it names the fault.
          const reason = promptTooLong.test(e.terminal_reason) && e.terminal_reason;
          const said = [e.result, ...(Array.isArray(e.errors) ? e.errors : []), e.error, e.error?.message, e.api_error, reason];
          reported = [...new Set(said.filter(value => typeof value === 'string' && value))].join('\n');
        }
        // The error can have streamed like an answer. A stop from here on must not print it.
        if (solo && errorText && live.trim().endsWith(errorText)) onText?.(written());
      }, check ? () => ignored('unreadable_line') : undefined);
      // What the player wrote in its last message. Claude Code can stream the text of an error, or repeat it
      // as a block. What was streamed runs over several blocks, so the error is cut from its end.
      const written = () => {
        let streamed = live.trim();
        if (errorText && streamed.endsWith(errorText)) streamed = streamed.slice(0, -errorText.length).trim();
        return streamed || blocks.map(block => block.trim()).filter(block => block && block !== errorText).at(-1) || '';
      };
      // A turn that was stopped or failed never keeps the text of an error as its answer.
      // Without text since the last tool use, the text from before it is the newest.
      const kept = () => (errorText === undefined ? partialReply() : written()) || before;
      const partialReply = () => result.trim() || live.trim() || assistantText.trim();
      let r;
      try {
        r = await runCli('claude', args, { playerId: this.id, usage, input: prompt, cwd: connector ? reviewDir || scratchDir() : cwd, signal, ...(timeoutMs && { timeoutMs }), guarded: connector, env: playEnv(agentEnv(keepKeys, code ? root : null, this.configDir ? { CLAUDE_CONFIG_DIR: this.configDir } : undefined, connector), recalling), onChild: c => { child = c; }, onData: parse, onOutput, watchLease });
      } catch (error) {
        // A breach is reported as a breach even if the stopped player then timed out or failed.
        if (breach) throw Object.assign(lockdown(), { processCleanup: error.processCleanup });
        if (limited) error.usageLimit = true;
        if (error?.timedOut && !guardedStop && (!check || check.reported())) {
          const partial = kept();
          // After an error result the streamed text can hold the error, so the caller takes this text, also none.
          if (errorText !== undefined) Object.assign(error, { partialText: partial, errorText });
          else if (partial) error.partialText = partial;
        }
        throw error;
      }
      if (breach) throw lockdown();
      if (guardedStop) throw Object.assign(new Error('player produced no answer'), { guardedStop: true });
      // spar stopped the turn when it moved onto paid extra usage. A finished answer is an answer as usual, and
      // what an unfinished turn wrote until then is kept. Events that fail the connector check are never in it.
      // An error result is never an answer, so the history does not keep it either.
      if (r.paidStop && errorText !== undefined) { result = ''; delete provenance?.reply; }
      if (r.paidStop && !result.trim()) {
        const partial = kept();
        if (!partial) throw paidStopError(r);
        const text = partial + '\n\n[Stopped here: this turn moved onto paid extra usage.]';
        const warning = `${this.id}'s turn moved onto paid extra usage, so spar stopped it. Its partial reply was kept.` +
          (r.usageError ? ' ' + r.usageError.message : usage?.stopped ? '' : ' The next turn stays inside the amount you allowed.');
        // paidStop tells the caller to end the run. usage.stopped stays unset while money is left.
        return { text, session, rawText: text, cutShort: true, paidStop: r.paidStop, warnings: [warning] };
      }
      if (r.usageError) throw r.usageError;
      if (check && parse.hasTail()) ignored('unterminated_line');
      if (check && signal?.aborted) {
        const error = Object.assign(new Error('The turn was stopped before it finished.'), limited && { usageLimit: true });
        const partial = check.reported() ? kept() : '';
        if (partial) error.partialText = partial;
        throw error;
      }
      if (!limited) {
        const hit = claudeRenewJudge(renewBag, r);
        if (hit) {
          const error = renewing.failure(hit);
          if (hit.begun) {
            const partial = written() || before;
            if (partial) error.partialText = partial;
          }
          throw error;
        }
      }
      if (check && !check.reported()) {
        throw Object.assign(new Error('Claude Code did not report its starting tools and MCP servers.'), { lockdownUnverified: true });
      }
      // A connector reply comes only from events that passed the check, never from raw output.
      // Text the player wrote comes before the text of an error result. Alone, that error is never the answer;
      // in a match it stands when there is no other text.
      const own = errorText === undefined ? '' : written() || before;
      const failedAlone = solo && errorText !== undefined;
      const text = own || (failedAlone ? '' : partialReply() || (check || r.stdout.trim().startsWith('{') ? '' : r.stdout.trim()));
      // A paid stop is handed on whatever the exit code, so the caller ends the run and offers no retry.
      // An error that says the prompt is too long is no answer in a match either.
      const tooLong = promptTooLong.test(reported);
      if ((r.code !== 0 && !r.paidStop) || !text || (tooLong && !own && !r.paidStop)) {
        const who = this.profile ? this.id : 'Claude';
        // With exit 0 the output holds only events, so the text of the error result says what happened.
        const err = new Error(failedAlone && !r.code && !tooLong ? `${who} reported an error${errorText ? ':\n' + errorText : '.'}`
          : tidyError(who, { ...r, reported, stdout: notEvents(r.stdout) }, this.profile ? this.login : 'claude auth login'));
        if (resume && lostConversation([reported, r.stderr, notEvents(r.stdout)].join('\n'), resume)) err.lostSession = true;
        if (limited) err.usageLimit = true;
        const spoken = errorText === undefined ? live : written();
        if (provenance && !provenance.reply && spoken) provenance.reply = spoken;
        if (errorText !== undefined) err.errorText = errorText;
        const partial = errorText === undefined ? text : written();
        if (signal?.aborted && partial) err.partialText = partial;
        // Alone, the text of the player is kept. An error that comes as the result is not part of the answer.
        // No text is said too, so the caller does not fall back on what was streamed.
        else if (solo) err.partialText = written() || before;
        throw err;
      }
      // Alone, nobody else would notice a turn that ended early.
      if (solo && !finished) incomplete ||= 'unfinished';
      return { text, session, rawText: own || (result.trim() ? result : live.trim() ? live : assistantText.trim() ? assistantText : r.stdout),
        ...(r.paidStop && { paidStop: r.paidStop }), ...(incomplete && { incomplete }), ...(incomplete && limited && { limited: true }) };
    },
    // true / false, or null when we can't tell (an older Claude Code, or API keys in use).
    async reviewImage(options) {
      const { prompt: given, onPrompt, bytes, mime, cwd, signal, launch, usage } = options;
      let prompt = given + '\n\nThe attached image is already included in full in this message and you cannot open its path.';
      onPrompt?.(prompt);
      const args = ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--setting-sources', '', '--strict-mcp-config', '--tools', ''];
      const input = JSON.stringify({ type: 'user', message: { role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image', source: { type: 'base64', media_type: mime, data: bytes.toString('base64') } },
      ] }, parent_tool_use_id: null, session_id: '' }) + '\n';
      return renewing.twice(this, {
        allowance: options.renewal ?? renewing.allowance(),
        signal,
        deadlineAt: options.deadlineAt,
        say: options.onRenewing ?? options.onWarning ?? options.onStep,
        tick: options.onOutput,
        beforeAgain: options.beforeAgain,
        connector: true,
        subscription: !options.keepKeys && !require('./usage').apiKeySignIn(this.id),
      }, async () => {
        let result;
        const renewBag = claudeRenewBag();
        const r = await runCli(this.bin, args, { launch, cwd, signal, usage, playerId: this.id, input,
          env: agentEnv(false, null, this.configDir ? { CLAUDE_CONFIG_DIR: this.configDir } : undefined, true),
          onData: lines(event => { claudeRenewSee(renewBag, event); if (event.type === 'result' && !event.is_error) result = event; }),
        });
        if (r.paidStop && !result?.result) throw paidStopError(r);
        if (r.usageError) throw r.usageError;
        const hit = claudeRenewJudge(renewBag, r);
        if (hit) throw renewing.failure(hit);
        if ((r.code !== 0 && !r.paidStop) || !result?.result) throw new Error(`${this.id} could not review the image.`);
        return { rawText: result.result, session: result.session_id };
      });
    },
    async signedIn(keepKeys, cwd, top, onMethod, connector, signal, { renewal, onRenewing } = {}) {
      const { claudeAccount, isApiKey } = require('./usage');
      const apiKey = require('./usage').apiKeySignIn(this.id);
      claudeAccount(this.id);
      if (renewal && !keepKeys && !apiKey) await renewing.queue(this, renewal);
      const r = await runCli('claude', ['auth', 'status'], { cwd, env: agentEnv(keepKeys, top, this.configDir ? { CLAUDE_CONFIG_DIR: this.configDir } : undefined, connector), signal, guarded: connector, timeoutMs: 20000, info: true }).catch(() => null);
      if (!r) return null;
      if (r.code !== 0 && renewing.said(`${r.stdout || ''}${r.stderr || ''}`)) {
        if (onRenewing) onRenewing(); else renewing.markSeen(this);
        if (apiKey) {
          claudeAccount(this.id, { loggedIn: true, authMethod: 'api_key' });
          onMethod?.('api_key');
        } else if (!keepKeys) {
          // Only a claude.ai sign-in has an OAuth token to renew.
          onMethod?.('subscription');
        }
        return true;
      }
      try {
        const j = JSON.parse(r.stdout);
        if (r.code === 0) claudeAccount(this.id, j);
        if (onMethod && j.loggedIn && typeof j.authMethod === 'string') {
          if (isApiKey(j.authMethod)) onMethod('api_key');
          else if (/claude\.ai|oauth|subscription/i.test(j.authMethod)) onMethod('subscription');
        }
        if (typeof j.loggedIn === 'boolean') return j.loggedIn;
      } catch { /* not JSON */ }
      if (/not logged in|not signed in/i.test(r.stdout + r.stderr)) return false;
      return null;
    },
  },
  gemini: {
    id: 'gemini', name: 'Gemini', bin: 'agy', optional: true,
    install: 'https://antigravity.google/docs/cli/tutorial/', login: 'agy (sign in to Google AI)', color: 'blue',
    preparePrompt(prompt, web, code) {
      if (code) return prompt;
      const webRule = web ? '' : ' Do not search the web.';
      return 'Answer as Gemini in a chat. No terminal commands are allowed.' + webRule +
        ' Answer using the information already provided if a tool is unavailable.\n\n' + prompt;
    },
    async signedIn(_keepKeys, cwd, top, onMethod, connector, signal) {
      const { geminiAccount } = require('./usage');
      geminiAccount();
      if (connector) {
        signal?.throwIfAborted();
        if (!hasValidGeminiToken()) return false;
        onMethod?.('subscription');
        return true;
      }
      const r = await runCli('agy', ['usage', '--json'], { cwd: cwd ?? os.homedir(), env: geminiEnv(false, top), signal, timeoutMs: 20000, info: true }).catch(() => null);
      if (!r) return null;
      if (geminiSignedOut.test(r.stdout + r.stderr)) return false;
      if (r.code !== 0) return null;
      try {
        const quota = JSON.parse(r.stdout);
        if (!quota || typeof quota !== 'object' || quota.error || quota.status === 'ERROR') return null;
        geminiAccount(quota);
        if (onMethod) onMethod('subscription');
        return true;
      } catch { return null; }
    },
    async play(options) {
      const finish = async result => {
        // agy reports quota separately from the token counts in its reply.
        if (options.usage?.refresh && !options.signal?.aborted) {
          await require('./players').playerUsageFallback(this, options.usage, 0, options.code ? options.root : null);
        }
        return result;
      };
      const { prompt, code, web, model, effort, resume, provenance, onStep, onText, onMode, onSearch, connector, signal, timeoutMs, recalling } = options;
      // The code branch comes first: a code turn never takes the connector route around the sandbox.
      if (code) {
        if (connector) throw new Error('Gemini code turns cannot run as connector runs.');
        const refusal = geminiCodeRefusal(undefined, process.platform, undefined, options.root);
        if (refusal) throw new Error(refusal);
        const extraDeny = [...geminiCodeExtraDeny(options.players || []), ...(options.extraDeny || [])];
        return finish(await runGeminiCodeTurn({ ...options, extraDeny, login: this.login }));
      }
      if (connector) {
        if (options.noTools) requireNoTools(this);
        try { return finish(await playWithConnectorRecipe(this, options)); }
        catch (error) {
          if (error.lockdown && !error.processCleanup) await finish();
          throw error;
        }
      }
      const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'plan',
        '--print-timeout', '29m', '--disable-slash-commands', '--settings', geminiChatSettings(web)];
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      if (geminiSession(resume)) args.push('--conversation', resume);
      const message = options.hasFiles ? prompt + '\n\n' + fileRule() : prompt;
      options.onPrompt?.(message);
      const input = geminiStreamInput(message);
      const stream = createGeminiStreamParser({ provenance, onStep, onText, onMode, onSearch: web ? onSearch : undefined });
      // Keep project-local Antigravity customizations out of chat launches.
      let r;
      try {
        r = await runCli('agy', args, { cwd: scratchDir(), input, signal, ...(timeoutMs && { timeoutMs }), env: playEnv(geminiEnv(), recalling), onData: stream.parse });
      } catch (error) {
        if (error?.timedOut) {
          const { result: res, live: partial } = stream.state();
          const kept = (typeof res?.response === 'string' && res.response.trim()) || partial.trim();
          if (kept) error.partialText = kept;
        }
        throw error;
      }
      stream.parse('\n');
      const { session, result, live, steps } = stream.state();
      if (provenance) {
        provenance.usage = result?.usage;
        provenance.tool_steps = [...steps.values()];
        if (typeof result?.response === 'string') provenance.reply = result.response;
      }
      const denied = result?.denied_actions;
      if (Array.isArray(denied) && denied.length) {
        const actions = denied.map(geminiDeniedAction);
        if (provenance) provenance.denied_actions = actions;
        throw Object.assign(new Error(`Gemini action denied: ${actions.join(', ')}.`), { deniedSession: session || resume });
      }
      const rawText = typeof result?.response === 'string' ? result.response : '';
      if (r.code !== 0 || result?.status !== 'SUCCESS' || result.finished_reason || !rawText.trim()) {
        const details = result?.error || result?.finished_reason;
        const err = new Error(tidyError('Gemini (Antigravity)', {
          ...r, stdout: typeof details === 'string' ? details : '', stderr: r.stderr,
        }, this.login));
        if (resume && /conversation .{1,170} not found/i.test([details, r.stderr].join(' '))) err.lostSession = true;
        const partial = rawText.trim() || live.trim();
        if (signal?.aborted && partial) err.partialText = partial;
        throw err;
      }
      return finish({ text: rawText.trim(), rawText, session: session || resume || null });
    },
  },
  codex: {
    id: 'codex', name: 'ChatGPT', bin: 'codex', install: 'npm i -g @openai/codex', login: 'codex login',
    color: 'green',
    async imageSupported({ launch, version, cwd, signal, env }) {
      if (!version) return false;
      const key = JSON.stringify([launch.command, launch.prefix, version]);
      if (imageSupport.has(key)) return imageSupport.get(key);
      const probe = async args => runCli(this.bin, args, { launch, env, cwd, signal, timeoutMs: 5000, info: true }).catch(() => null);
      const features = await probe(['features', 'list']);
      if (features?.code !== 0) return false;
      const names = new Set(features.stdout.split(/\r?\n/).map(line => line.trim().split(/\s+/)[0]));
      const help = await probe(['exec', '--help']);
      if (help?.code !== 0) return false;
      const supported = [...CODEX_IMAGE_FEATURES_OFF, 'image_generation'].every(name => names.has(name)) &&
        /--ignore-user-config\b/.test(help.stdout);
      imageSupport.set(key, supported);
      return supported;
    },
    // A chat turn must start without your own Codex MCP servers (spar's connector among them). Codex merges
    // -c mcp_servers={} into your config instead of replacing it, so only exec --ignore-user-config keeps them
    // out. A Codex without that flag is refused: an isolated CODEX_HOME (as connector runs use) would lose
    // the saved conversation that a resumed turn needs, and the keyring sign-in of a named profile.
    async requireIgnoreUserConfig({ launch, cwd, signal }) {
      const key = JSON.stringify([launch?.command, launch?.prefix]);
      if (ignoreUserConfigSeen.has(key)) return;
      const who = this.profile ? this.id : 'ChatGPT (Codex)';
      const help = await runCli(this.bin, ['exec', '--help'], { launch, cwd, signal, timeoutMs: 5000, info: true,
        env: agentEnv(false, null, undefined, true) }).catch(error => {
        if (error.missing || signal?.aborted) throw error;
        return null;
      });
      if (!help || help.code !== 0 || !/--ignore-user-config\b/.test(help.stdout)) {
        throw new Error(`${who} is too old to start a chat turn without your own MCP servers (its exec has no --ignore-user-config). Update it with ${this.install}, then try again.`);
      }
      ignoreUserConfigSeen.add(key);
    },
    async generateImage(options) {
      const home = this.configDir || Object.entries(process.env).find(([key]) =>
        (IS_WIN ? key.toUpperCase() : key) === 'CODEX_HOME')?.[1] || path.join(os.homedir(), '.codex');
      const auth = path.resolve(home, 'auth.json');
      const isolated = fs.mkdtempSync(path.join(path.dirname(options.cwd), 'codex-home-'));
      try {
        fs.chmodSync(isolated, 0o700);
        const env = agentEnv(false, null, { CODEX_HOME: isolated }, true);
        if (!await this.imageSupported({ ...options, env })) {
          options.signal?.throwIfAborted();
          throw new Error(`Update ${this.id}'s CLI to use image generation. Required image safety features are unavailable.`);
        }
        const original = readCodexAuth(auth);
        if (!original) throw Object.assign(new Error(`${this.id} needs a file-backed Codex subscription sign-in to generate images.`), { code: 'IMAGE_SIGN_IN' });
        const copy = path.join(isolated, 'auth.json');
        fs.writeFileSync(copy, original, { mode: 0o600, flag: 'wx' });
        try {
          let method;
          const signed = await this.signedIn(false, options.cwd, undefined, value => { method = value; }, true,
            options.signal, { env, launch: options.launch, store: 'file' });
          options.signal?.throwIfAborted();
          if (signed !== true || method !== 'subscription') {
            throw Object.assign(new Error(`${this.id} is not signed in with a subscription. Run ${this.login}.`), { code: 'IMAGE_SIGN_IN' });
          }
          const result = await this.runTurn({ ...options, imageEnv: env }, true);
          return options.collect(result);
        } finally { saveCodexAuth(auth, copy, original); }
      } finally { fs.rmSync(isolated, { recursive: true, force: true }); }
    },
    reviewImage(options) {
      return this.runTurn(options);
    },
    // Current ChatGPT models search only through Codex's code-mode host, which chat turns keep off. Such a
    // turn says so and reports no search. Play it again with web off, and say it, instead of stopping the match.
    async play(options) {
      if (!options.web || options.code || options.connector) return this.runTurn(options);
      const { usage } = options;
      const key = JSON.stringify([options.matchStartedAt, this.id, options.model]);
      if (!usage || !codexCannotSearch.get(usage)?.has(key)) {
        try { return await this.runTurn(options); }
        catch (error) {
          if (!error?.webUnavailable) throw error;
          if (usage) codexCannotSearch.set(usage, (codexCannotSearch.get(usage) || new Set()).add(key));
          if (options.signal?.aborted) throw error;
          // A resumed thread already holds the discarded turn. The match starts a new one with everything said so far.
          if (options.resume) throw Object.assign(error, { lostSession: true });
        }
      }
      const result = await this.runTurn({ ...options, web: false });
      return { ...result, warnings: [...(result.warnings || []), recipes.codex.playedOffline],
        warningKeys: [...(result.warningKeys || []), 'codex-offline'] };
    },
    async runTurn(options, image = false) {
      let { cwd } = options;
      const { prompt, root, code, web, model, effort, keepKeys, onStep, onText, onMode, onSearch, resume, provenance, matchStartedAt, launch, attachment, connector, signal, timeoutMs, recalling, usage } = options;
      if (connector) {
        if (options.noTools) requireNoTools(this);
        // A terminal turn keeps its persona. A connector run brings its own prompt.
        if (!options.chat) return playWithConnectorRecipe(this, options);
        const persona = chatPersona('codex', false);
        if (provenance) provenance.system_prompt = persona;
        return playWithConnectorRecipe(this, { ...options, instructions: personaFile(false, persona, '-no-tools') });
      }
      const out = path.join(scratchDir(), `reply-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
      const args = codexAuthArgs(image ? 'file' : this.codexAuthStore);
      // Code matches: never ask for approval, web off unless --web, and none of your Codex config.
      // --ignore-user-config also drops saved project trust, so the repo's own .codex/config.toml
      // is never loaded (a -c projects.<root>.trust_level override did not stop that in Codex 0.171).
      // The image tool uses code_mode_host. Keep the host enabled and disable its other tools.
      if (image) {
        args.push('exec', '--json', '--skip-git-repo-check', '--ignore-user-config',
          '--disable', 'hooks', '-s', 'read-only', '-c', 'approval_policy=never', '-c', 'web_search=disabled',
          ...CODEX_IMAGE_FEATURES_OFF.flatMap(f => ['-c', `features.${f}=false`]),
          '--enable', 'image_generation');
      } else {
        // Without features.apps=false, Codex reaches your ChatGPT connected apps even with
        // --ignore-user-config, so chat and code turns both switch the same features off.
        const featuresOff = CODEX_CHAT_FEATURES_OFF.flatMap(f => ['-c', `features.${f}=false`]);
        if (code) args.push('-c', 'approval_policy=never', '-c', `web_search="${web ? 'live' : 'disabled'}"`, ...featuresOff);
        else {
          await this.requireIgnoreUserConfig({ launch, cwd, signal });
          args.push(...(web ? ['--search'] : ['-c', 'web_search=disabled', '-c', 'features.code_mode_host=false']), ...featuresOff);
        }
        const sandbox = code ? 'workspace-write' : 'read-only';
        // Every match turn ignores your config.toml: its MCP servers (spar's connector too), model and
        // profile layers. Sign-in comes from CODEX_HOME's auth, not from the config, and stays.
        args.push('exec', ...(resume ? ['resume'] : []), '--json', '--skip-git-repo-check',
          '--ignore-user-config', ...(options.noHistory ? ['--ephemeral'] : []), '-o', out, ...(resume ? ['-c', `sandbox_mode=${sandbox}`] : ['--sandbox', sandbox]));
        if (code) {
          args.push('-c', 'sandbox_workspace_write.network_access=false', '-c', 'sandbox_workspace_write.writable_roots=[]');
          const dir = cwd || process.cwd();
          const refuse = () => new Error('Codex needs a working folder that is not a link and stays inside the repository, separate from its Git storage.');
          if (fs.lstatSync(dir).isSymbolicLink()) throw refuse();
          cwd = fs.realpathSync(dir);
          if (!inside(path.join(cwd, 'HEAD'), root)) throw refuse();
          if (options.gitDeny?.length) {
            // A subfolder used to launch spar can be replaced between turns.
            // Pin its physical location before granting workspace write access.
            if (!inside(path.join(cwd, 'HEAD'), root) || options.gitDeny.slice(1).some(dir => inside(path.join(dir, 'HEAD'), cwd) || inside(path.join(cwd, 'HEAD'), dir))) {
              throw new Error('Codex needs a working folder inside the linked worktree and separate from its Git storage.');
            }
            args.push('-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true');
          }
        }
        else {
          args.push('--disable', 'shell_tool', '--disable', 'unified_exec',
            '--disable', 'code_mode', '--disable', 'code_mode_only', '--disable', 'plugins', '--disable', 'apps',
            '--disable', 'browser_use', '--disable', 'computer_use', '--disable', 'code_mode_host', '-c', 'skills.include_instructions=false');
          const kind = attachment ? '-image' : options.hasFiles ? '-files' : '';
          const rule = attachment
            ? (web ? toolRule(web) : 'You have no tools and cannot run commands.') + ' The image is already attached via --image and you cannot open its path.'
            : toolRule(web) + (options.hasFiles ? " The attached files are already included in full in the user's message and you cannot open their paths." : '');
          const persona = chatPersona('codex', web) + ' ' + rule;
          args.push('-c', `model_instructions_file='${personaFile(web, persona, kind)}'`);
          if (provenance) provenance.system_prompt = persona;
        }
        // A flag ends the attachment argument before the stdin marker.
        if (attachment) args.push('--image', attachment, '--ignore-rules', '--disable', 'hooks');
      }
      if (model) args.push('-m', model);
      if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
      if (resume) args.push(resume);
      args.push('-');
      const started = Date.now();
      let session = resume || null;
      // Codex retries quietly when it can't reach OpenAI. Show that, and give up with a clear message
      // instead of looking frozen.
      const STALL = +process.env.SPAR_STALL_MS || 120000;
      let child = null, troubleSince = 0, stalled = false, limitError = null, inLimit = false;
      let limited = false; // the plan refused the turn for its limit
      let failed = false, completed = false, imageText = '', live = '', messageId, imageThreadSeen = false;
      let turnError = '', lastError = ''; // what Codex said went wrong: with the failed turn, or in its last error event
      const env = image ? options.imageEnv : playEnv(agentEnv(keepKeys, code ? root : null,
        this.configDir ? { CODEX_HOME: this.configDir } : undefined, Boolean(attachment)), recalling);
      const search = web ? watchWebSearch('codex', onSearch) : undefined;
      const check = !code && !image ? recipes.codex.checker(web) : null;
      const imageCheck = image ? codexImageCheck() : null;
      const warnings = () => check?.warnings().length ? { warnings: check.warnings(), warningKeys: check.warningKeys() } : {};
      let breach, kind;
      // Ctrl-C can persist history before the child closes. Keep unchecked text outside history.
      const pending = check ? {} : provenance;
      // A refused web turn keeps no reply: discardReply tells the caller to drop any text it streamed.
      const discarded = message => Object.assign(new Error(message), { discardReply: true });
      // A breach is a lockdown error, so no caller keeps text from it, even when the deadline came at the same moment.
      const breached = () => Object.assign(discarded(`Codex reported ${breach}. The reply was discarded. Item: ${kind || 'restricted item'}.`), { lockdown: true, kind });
      const parse = lines(e => {
        if (breach) return;
        if (check) {
          // A bare null or non-object event is unreadable, so it is a breach, never a crash.
          breach = (e !== null && typeof e === 'object' ? check(e) : { breach: 'an unreadable event' }).breach;
          if (breach) { kind = breachKind(e); killTree(child); return; }
        }
        if (image) {
          imageCheck.see(e);
          if (e === null || typeof e !== 'object' || typeof e.type !== 'string') return;
          if (e.type === 'thread.started' && !imageThreadSeen && typeof e.thread_id === 'string' &&
              /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(e.thread_id)) {
            imageThreadSeen = true;
            options.imageThread(path.join(env.CODEX_HOME, 'generated_images', e.thread_id));
          }
          if (e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') {
            imageText = e.item.text;
          }
        }
        if (e.type === 'turn.failed') {
          failed = true;
          turnError = [e.error?.code, e.error?.message].filter(value => typeof value === 'string' && value).join(': ');
        }
        if (e.type === 'error' && typeof e.message === 'string') lastError = e.message;
        if (e.type === 'turn.completed') completed = true;
        limited ||= codexUsageLimit(e);
        if (e.type === 'thread.started' && e.thread_id) session = e.thread_id;
        if (provenance) {
          if (e.type === 'thread.started' && e.thread_id) provenance.thread_id = e.thread_id;
          if (e.type === 'thread.started' || e.type === 'turn.started' || e.type === 'turn.completed') {
            if (typeof e.model === 'string') provenance.model = e.model;
            if (e.type === 'turn.completed') provenance.usage = e.usage;
          }
          const count = e.type === 'event_msg' && e.payload?.type === 'token_count' ? e.payload : e;
          if (count.type === 'token_count') {
            (provenance.token_count ||= []).push({ info: count.info, rate_limits: count.rate_limits, usage: count.usage });
          }
          if (!image && e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') {
            (pending.assistant_messages ||= []).push(e.item.text);
            pending.reply = e.item.text;
          }
        }
        if (image && (e.type === 'error' || e.type === 'turn.failed')) {
          limitError ||= imageLimit(this.id, e.error ?? e);
        }
        if (e.type === 'error' && e.message) {
          const lim = imageLimit(this.id, e);
          if (lim) {
            inLimit = true;
            const parsedReset = lim.resetAt ? Date.parse(lim.resetAt) : NaN;
            onMode?.('limit', { resumeAt: Number.isFinite(parsedReset) ? parsedReset : null });
          }
          if (onStep) onStep(/waiting for network|connection failed|error sending request/i.test(e.message) ? 'waiting for the network' : 'reconnecting to OpenAI');
          if (!troubleSince) troubleSince = Date.now();
          else if (Date.now() - troubleSince > STALL && !stalled) { stalled = true; killTree(child); }
          return;
        }
        search?.(e);
        troubleSince = 0;
        if (inLimit && e.type === 'turn.started') {
          inLimit = false;
          onMode?.('think');
        }
        if (e.type === 'item.started' && e.item) {
          const t = e.item.type;
          if (t === 'command_execution' || t === 'file_change') { inLimit = false; onMode?.('tool', { dir: 'out' }); }
          else if (t === 'web_search') { inLimit = false; onMode?.('tool', { dir: 'in' }); }
          else if (t === 'mcp_tool_call') {
            inLimit = false;
            const dir = e.item.server === 'spar_recall' || /^(?:read|get|list|search|find|fetch|query|lookup)/i.test(String(e.item.tool || '')) ? 'in' : 'out';
            onMode?.('tool', { dir });
          } else if (t === 'reasoning' || t === 'agent_message') { inLimit = false; onMode?.('think'); }
          else if (t === 'image_generation' || t === 'image_generation_call') { inLimit = false; onMode?.('image'); }
        } else if (e.type === 'item.updated' && ['reasoning', 'agent_message'].includes(e.item?.type)) {
          inLimit = false;
          onMode?.('think');
        } else if (e.type === 'item.completed' && e.item) {
          const t = e.item.type;
          if (t === 'command_execution' || t === 'file_change' || t === 'web_search' || t === 'mcp_tool_call' || t === 'reasoning' || t === 'agent_message' || t === 'image_generation' || t === 'image_generation_call') {
            inLimit = false;
            onMode?.('think');
          }
        }
        if (!image && (e.type === 'item.updated' || e.type === 'item.completed') && e.item?.type === 'agent_message' && typeof e.item.text === 'string') {
          // Each message has its own ID.
          if (live && e.item.id !== messageId) options.onBoundary?.();
          messageId = e.item.id;
          live = e.item.text;
          // The second value is true while the reply would still be discarded for not searching the web.
          onText?.(live, Boolean(check?.searchFailure()));
        }
        const st = codexStep(e); if (st && onStep) onStep(st);
      }, image ? () => imageCheck.unread() : undefined, check?.onUnread);
      const finishStream = () => {
        if (check && parse.hasTail()) {
          check.onUnread();
          parse('\n');
        }
        breach ??= check?.endBreach();
      };
      try {
        let r;
        try {
          r = await runCli('codex', args, { launch, playerId: this.id, usage, resume, input: prompt, cwd, signal, ...(timeoutMs && { timeoutMs }),
            env, onChild: c => { child = c; }, onData: parse, onStderr: check?.onStderr });
        } catch (error) {
          finishStream();
          // A lockdown breach discards everything, partial text included.
          if (breach) throw Object.assign(breached(), { processCleanup: error.processCleanup });
          if (image && signal?.aborted) {
            const reason = signal.reason;
            if (error.processCleanup && reason && typeof reason === 'object') throw Object.assign(reason, { processCleanup: error.processCleanup });
            throw reason;
          }
          if (image && imageCheck.forbidden()) {
            throw Object.assign(new Error(`The image turn reported unexpected activity (${imageCheck.forbidden()}). The image was discarded.`), { processCleanup: error.processCleanup });
          }
          if (image && limitError) {
            throw Object.assign(limitError, { processCleanup: error.processCleanup });
          }
          // A web turn that never searched keeps nothing, like the connector path.
          const noSearch = !image && (error?.timedOut || signal?.aborted) && check?.searchFailure?.();
          if (noSearch) throw discarded(noSearch);
          if (limited) error.usageLimit = true;
          if (!image && error?.timedOut && live.trim()) error.partialText = live.trim();
          throw error;
        }
        child = null;
        finishStream();
        if (breach) throw breached();
        // A stopped image turn must throw here, not fall through as a success.
        if (image) signal?.throwIfAborted();
        if (image) {
          const phrase = imageCheck.forbidden() || (r.code === 0 && completed && !failed ? imageCheck.incomplete(parse.hasTail()) : undefined);
          if (phrase) throw new Error(`The image turn reported unexpected activity (${phrase}). The image was discarded.`);
        }
        if (stalled) throw new Error(`ChatGPT (Codex) couldn't reach OpenAI and kept reconnecting for ${Math.round(STALL / 1000)} seconds. Check your internet connection (or VPN / proxy), then try again.`);
        let text = imageText;
        if (!image) try { text = fs.readFileSync(out, 'utf8'); } catch { /* none */ }
        if (image && (r.code !== 0 || failed)) {
          const limited = limitError ?? imageLimit(this.id, { message: r.stderr });
          if (limited) throw limited;
          if (/unknown (?:flag|option|feature)|unexpected argument|unrecognized (?:option|feature)/i.test(r.stderr)) {
            throw new Error(`Update ${this.id}'s CLI to use image generation.`);
          }
        }
        if (!code && !image && r.code !== 0 && isCodexUnsupportedCodeMode(r.stderr)) {
          throw new Error('Update Codex to disable Code Mode, then try again.');
        }
        if (r.code !== 0 || (image ? failed || !session || !completed : !text.trim())) {
          if (!image && provenance && text) provenance.reply = text;
          // A reconnect notice says that Codex tried again, not why it failed, so stderr goes before it.
          const retryOnly = /^reconnecting/i.test(lastError) && r.stderr.trim();
          const err = new Error(tidyError(image || this.profile ? this.id : 'ChatGPT (Codex)',
            { ...r, reported: turnError || (retryOnly ? '' : lastError), stdout: image ? '' : notEvents(r.stdout) }, this.login));
          if (resume) err.lostSession = true;
          if (limited) err.usageLimit = true;
          const partial = !image && (text.trim() || live.trim());
          // A web turn stopped before any search keeps nothing, the same rule as the catch above.
          const noSearch = !image && signal?.aborted && check?.searchFailure?.();
          if (noSearch) throw discarded(noSearch);
          if (signal?.aborted && partial) err.partialText = partial;
          throw err;
        }
        const searchFailure = check?.searchFailure();
        if (searchFailure) {
          const webUnavailable = searchFailure === recipes.codex.noSearch && check.hostDisabled();
          throw Object.assign(discarded(webUnavailable ? recipes.codex.cannotSearch : searchFailure), webUnavailable && { webUnavailable });
        }
        // Alone, only turn.completed says that the answer is whole. Exit code 0 does not.
        const cut = options.solo && (failed ? 'error' : !completed && 'unfinished');
        return { text: text.trim(), session, rawText: text, ...(image && { limitError }), ...(cut && { incomplete: cut }), ...(cut && limited && { limited: true }), ...warnings() };
      } catch (error) {
        // Pages flagged before the turn failed or breached are still the owner's to see, so the error carries them.
        if (error !== null && typeof error === 'object') Object.assign(error, warnings());
        throw error;
      } finally {
        if (!image) fs.rmSync(out, { force: true });
        // Match history normally keeps partial replies after a failure. Discard unchecked web replies.
        if (provenance && check && (breach || check.searchFailure())) {
          delete provenance.reply;
          delete provenance.assistant_messages;
        } else if (provenance && check && pending.assistant_messages) {
          provenance.assistant_messages = pending.assistant_messages;
          provenance.reply ??= pending.reply;
        }
        if (provenance && session && (!image || !imageCheck.forbidden())) {
          await codexTelemetry((image && env.CODEX_HOME) || this.configDir || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
            session, matchStartedAt ?? started, started, Date.now(), provenance);
        }
      }
    },
    async signedIn(keepKeys, cwd, top, onMethod, connector, signal, { env, launch, store = this.codexAuthStore } = {}) {
      const r = await runCli('codex', [...codexAuthArgs(store), 'login', 'status'], {
        cwd, env: env ?? agentEnv(keepKeys, top, this.configDir ? { CODEX_HOME: this.configDir } : undefined, connector),
        launch, signal, guarded: connector, timeoutMs: 20000, info: true
      }).catch(() => null);
      if (!r) return null;
      const said = r.stdout + r.stderr;
      if (/not logged in|not signed in/i.test(said)) return false;
      if (r.code === 0 && /logged in/i.test(said)) {
        if (onMethod && /using (an? )?api key/i.test(said)) onMethod('api_key');
        else if (onMethod && /using chatgpt/i.test(said)) onMethod('subscription');
        return true;
      }
      return null;
    },
  },
};

function imageLimit(id, detail) {
  const message = detail.message ?? '';
  const usage = /usage[ _-]limit|insufficient[_ ]quota|quota (?:exceeded|exhausted)/i.test(message + ' ' + (detail.code ?? ''));
  const rate = /rate[ _-]limit/i.test(message + ' ' + (detail.code ?? ''));
  if (!usage && !rate) return null;
  const resetAt = detail.resets_at ?? detail.reset_at ?? message.match(/\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?/)?.[0] ?? null;
  // A number is seconds. A time the CLI wrote with its zone is kept, with how long it is added.
  const at = typeof resetAt === 'number' ? resetAt * 1000 : Date.parse(resetAt);
  const when = !resetAt ? 'Try again later.'
    : !Number.isFinite(at) || Math.abs(at) > 8.64e15 ? `Resets at ${resetAt}.`
      : typeof resetAt === 'number' ? `It ${resetText(at)}.`
        : `Resets at ${resetAt} (${howLong(at)}).`;
  return Object.assign(new Error(`${id} hit a ${usage ? 'usage' : 'rate'} limit. ${when}`),
    { code: usage ? 'USAGE_LIMIT' : 'RATE_LIMIT', playerId: id, resetAt });
}

const promptTooLong = /prompt[ _]is[ _]too[ _]long|prompt_too_long|context_length_exceeded|maximum context length|input is too long|exceeds? (?:the )?context limit|token count .{0,40}exceeds the maximum|(?:exceeds?|ran out of room in) .{0,40}context (?:window|length)/i;
const signInFailed = /not (?:logged|signed) in|not authenticated|\/login\b|(?:log|sign)[ -]?in (?:again|required|expired)|(?:signing|logging) in again|(?:run|please|must|need to) .{0,30}\b(?:log|sign)[ -]?in\b|unauthori[sz]ed|unauthenticated|authenticat\w*[ _](?:required|failed|error)|failed to authenticate|invalid (?:api key|authentication)|(?:session|token) (?:(?:has|is) )?expired|could not be refreshed/i;
// Events are not an error message: they hold paths, tool calls and the player's own text.
const notEvents = text => (text || '').split('\n').filter(line => !line.trim().startsWith('{')).join('\n');

function tidyError(who, r, login) {
  const lines = (r.reported || r.stderr || r.stdout || '').trim().split('\n').filter(Boolean);
  const msg = lines.slice(-6).join('\n');
  // Looked for in every line: a long error list can name it before the last six.
  const long = lines.findLast(line => promptTooLong.test(line));
  if (long) {
    const shown = lines.slice(-6).includes(long) ? msg : [long, ...lines.slice(-5)].join('\n');
    return `${who} could not take this turn: the prompt is too long for its model.\n${shown}`;
  }
  if (/usage limit|rate limit|quota/i.test(msg)) return `${who} hit your plan's usage limit. Try again later, or swap in the other side.\n${msg}`;
  if (signInFailed.test(msg)) {
    return `${who}'s sign-in on this computer has expired or is missing. Run: ${login}, then try again.\n${msg}`;
  }
  return `${who} stopped with an error (exit ${r.code}).\n${msg}`;
}

module.exports = { agyContention, agyHolder, geminiBusy, waitForGemini, lockAgy, beginAgentapiGuard, inspectAgentapi, snapshotAgentapi, restoreAgentapi, ensureAgentapi, sweepGeminiTurns, agentapiText, GEMINI_AGENTAPI,
  AGENTS, PERSONA, chatPersona, TEST_COMMANDS, claudeCodeSettings,
  GEMINI_CODE_REFUSAL, GEMINI_CODE_NOTICE, GEMINI_CODE_BARE_COMMANDS, GEMINI_CODE_EXACT_COMMANDS,
  GEMINI_CODE_DENY_TOOLS, GEMINI_CODE_DENY_HOME_DIRS, GEMINI_CODE_PRINT_TIMEOUT_SEC,
  GEMINI_STATE_DIR, GEMINI_CODE_STATE_WRITES, GEMINI_CODE_SETTINGS_FILES, GEMINI_CODE_EXEC_PATHS, GEMINI_CODE_DENY_EXEC,
  GEMINI_CODE_DENY_EXEC_REGEX, GEMINI_CODE_INSTALL_TOOLS, installFolder, geminiCodeStateWrites, geminiCodeAgyGuarded,
  GEMINI_CODE_MACH_SERVICES, GEMINI_CODE_DENY_MACH, GEMINI_CODE_STRIP_ENV,
  geminiCodeSettings, geminiCodeProfile, geminiCodeArgs, geminiCodeRefusal, runGeminiCodeTurn,
  geminiCodeWritablePaths, geminiCodeDeniedPaths, geminiCodeRepoRefusal, geminiCodeBinaryRefusal, geminiCodeScriptRefusal,
  geminiCodeExecPaths, geminiCodeRecipeId, geminiCodeExtraDeny, geminiStreamInput, geminiCodeTimeouts,
  geminiCodeEnv, openGeminiNetwork, prepareGeminiCodeTurn, geminiCodePreflight, sbplString,
  geminiDeniedCommands, geminiDeniedFollowUp, geminiDeniedList, geminiDeniedText, GEMINI_DENIED_TEXT_MAX, GEMINI_DENIED_SHOWN,
  connectorRefusal, claudeConnectorArgs,
};
