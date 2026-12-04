'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { AGENTS } = require('./agents');
const { makePlayer } = require('./openrouter');
const { IS_WIN, pinCli } = require('./run');

const PROFILE = /^(claude|codex)@([a-z0-9-]+)$/;
const ROUTER = /^openrouter:[^\s,]+\/[^\s,]+$/;
const home = () => path.join(os.homedir(), '.spar');
const profiles = () => path.join(home(), 'profiles');
const configVar = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
const validPlayer = id => typeof id === 'string' && (Object.hasOwn(AGENTS, id) || PROFILE.test(id) || ROUTER.test(id));

function directory(dir, create = false, privateMode = false) {
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) throw new Error(`${dir} must be a directory without a symlink.`);
  if (privateMode && !IS_WIN && (stat.mode & 0o077)) throw new Error(`${dir} must be private. Set its permissions to 0700.`);
}

function profileDir(provider, profile, create) {
  directory(home(), create);
  directory(profiles(), create, true);
  const dir = path.join(profiles(), `${provider}-${profile}`);
  directory(dir, create, true);
  return dir;
}

function loginCommand(provider, dir) {
  const command = provider === 'claude' ? 'claude' : 'codex login';
  if (IS_WIN) return `$env:${configVar[provider]} = '${dir.replace(/'/g, "''")}'; ${command}`;
  return `${configVar[provider]}='${dir.replace(/'/g, "'\\''")}' ${command}`;
}

function player(id) {
  if (Object.hasOwn(AGENTS, id)) return { ...AGENTS[id] };
  if (ROUTER.test(id)) return { ...makePlayer(id.slice('openrouter:'.length)), id };
  const [, provider, profile] = PROFILE.exec(id);
  let configDir;
  try { configDir = profileDir(provider, profile); }
  catch (e) {
    const why = e.code === 'ENOENT' ? `profile folder is missing. Run spar players add ${provider} ${profile}.` : e.message;
    throw new Error(`${id} is unavailable. ${why}`);
  }
  return {
    ...AGENTS[provider], id, profile, configDir, name: id,
    login: loginCommand(provider, configDir) + (provider === 'claude' ? ' (then /login)' : ''),
  };
}

const preferenceFile = () => path.join(home(), 'players.json');
function preferences() {
  try {
    directory(home());
    const file = preferenceFile();
    if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular file.');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        Object.values(data).some(ids => !Array.isArray(ids) || !ids.length || !ids.every(validPlayer) || new Set(ids).size !== ids.length)) {
      throw new Error('Expected project names mapped to lists of distinct player IDs.');
    }
    return Object.assign(Object.create(null), data);
  } catch (e) {
    if (e.code === 'ENOENT') return Object.create(null);
    throw new Error(`Can't read players.json. ${e.message}`);
  }
}

function preferredPlayers(project) {
  const data = preferences();
  const ids = data[project] || data.default;
  if (!ids || ids.length < 2) throw new Error(`Set at least two preferred players for ${project} or default with spar players prefer.`);
  return ids.slice(0, 2);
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

async function codexUsage(dir) {
  let latest;
  try {
    const session = newestSession(path.join(dir, 'sessions'));
    if (!session) return 'unknown';
    const fd = fs.openSync(session.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const input = fs.createReadStream(null, { fd });
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const limits = event.payload?.rate_limits;
      if (event.type !== 'event_msg' || event.payload?.type !== 'token_count' || !limits) continue;
      const time = Date.parse(event.timestamp);
      const windows = ['primary', 'secondary'].flatMap(key => {
        const window = limits[key];
        if (!Number.isFinite(window?.used_percent)) return [];
        const period = Number.isFinite(window.window_minutes) ? ` (${window.window_minutes} min)` : '';
        return [`${key} ${window.used_percent}% used${period}`];
      });
      if (windows.length && Number.isFinite(time)) latest = `${windows.join(', ')} observed ${new Date(time).toISOString()}`;
    }
  } catch { return 'unknown'; }
  return latest || 'unknown';
}

async function list(say) {
  const data = preferences();
  const ids = new Set([...Object.keys(AGENTS), ...Object.values(data).flat()]);
  try {
    directory(home());
    directory(profiles(), false, true);
    for (const entry of fs.readdirSync(profiles(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = entry.name.replace(/^(claude|codex)-/, '$1@');
      if (PROFILE.test(id)) ids.add(id);
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const installed = new Map();
  for (const id of ids) {
    const provider = id.split(/[@:]/, 1)[0];
    const auth = provider === 'openrouter' ? 'API key reference (OPENROUTER_API_KEY)' : 'subscription sign-in';
    const prefix = `${id} | ${provider} | ${auth}`;
    let a;
    try { a = player(id); } catch (e) { say(`${prefix} | sign-in unknown | usage ${provider === 'claude' ? 'not available' : 'unknown'} | ${e.message}`); continue; }
    if (a.bin && !installed.has(a.bin)) installed.set(a.bin, pinCli(a.bin));
    const signed = installed.get(a.bin) && a.signedIn ? await a.signedIn(false, os.homedir()) : null;
    const status = signed === true ? 'signed in' : signed === false ? 'signed out' : 'sign-in unknown';
    const usage = provider === 'codex' ? await codexUsage(a.configDir || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'))
      : provider === 'claude' ? 'not available' : 'unknown';
    say(`${prefix} | ${status} | usage ${usage}`);
  }
  if (![...ids].some(id => ROUTER.test(id))) say('openrouter:<provider>/<model> | openrouter | API key reference (OPENROUTER_API_KEY) | sign-in unknown | usage unknown');
}

async function runPlayers([action, first, second, ...rest], say) {
  if (action === 'list' && first === undefined) {
    await list(say);
  } else if (action === 'add' && !rest.length && PROFILE.test(`${first}@${second ?? ''}`)) {
    const dir = profileDir(first, second, true);
    say(`Run ${loginCommand(first, dir)}${first === 'claude' ? ', then enter /login.' : ''}`);
  } else if (action === 'prefer' && !rest.length && first?.trim() && second) {
    const ids = second.split(',');
    if (!ids.every(validPlayer) || new Set(ids).size !== ids.length) throw new Error('Use a comma-separated list of distinct player IDs.');
    directory(home(), true);
    const lock = preferenceFile() + '.lock';
    const fd = fs.openSync(lock, 'wx', 0o600);
    try {
      const data = preferences();
      data[first] = ids;
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
    } catch (e) {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
      throw e;
    }
    fs.closeSync(fd);
    try { fs.renameSync(lock, preferenceFile()); }
    catch (e) { fs.unlinkSync(lock); throw e; }
    say(`Saved preferred players for ${first}.`);
  } else {
    throw new Error('Use spar players list, spar players add <claude|codex> <profile>, or spar players prefer <project> <player>[,<player>...]. Profile names use lowercase letters, digits and dashes.');
  }
  return 0;
}

module.exports = { validPlayer, player, preferredPlayers, runPlayers };
