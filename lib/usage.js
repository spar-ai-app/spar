'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash, randomUUID } = require('node:crypto');

const subscriptionId = /^(?:(?:claude|codex)(?:@[a-z0-9-]+)?|gemini)$/;
const resetTime = value => Number.isFinite(value) && value > 0 && value <= 8.64e12 ? value : null;
const percent = value => Number.isFinite(value) && value >= 0 ? value : null;
const windowName = value => typeof value === 'string' && /^[a-z0-9_]{1,40}$/.test(value) ? value : null;
const GEMINI_USAGE_TTL = 5 * 60 * 1000;
const GEMINI_USAGE_RETRY = 30 * 1000;

// `agy usage` prints one tab-separated row per limit: model group, limit name, percent remaining, reset
// time. Only the "Gemini Models" rows count; a row whose reset is the epoch is a limit that is not in use.
function geminiUsage(text, observedAt = Date.now()) {
  if (typeof text !== 'string') return;
  const windows = text.split(/\r?\n/).flatMap(line => {
    const [group, limit, remaining, resets] = line.split('\t').map(cell => cell.trim());
    if (group !== 'Gemini Models' || !limit) return [];
    const left = /^(\d+(?:\.\d+)?)%$/.exec(remaining ?? '');
    const time = Date.parse(resets ?? '');
    const name = windowName(limit.replace(/\s+limit\s+remaining$/i, '').toLowerCase().replace(/\s+/g, '_'));
    if (!left || !name || !Number.isFinite(time) || time <= 0) return [];
    const used = percent(Math.round((100 - Number(left[1])) * 100) / 100);
    return used === null ? [] : [{ name, used, reset: resetTime(Math.floor(time / 1000)) }];
  });
  if (windows.length) return { observedAt, windows };
}

function observation(id, event, observedAt = Date.now()) {
  if (id === 'gemini') return event?.type === 'agy_usage' ? geminiUsage(event.text, observedAt) : undefined;
  const count = event?.type === 'event_msg' ? event.payload : event;
  if (id.split('@')[0] === 'codex' && count?.type === 'token_count') {
    const windows = ['primary', 'secondary'].flatMap(name => {
      const window = count.rate_limits?.[name];
      const used = percent(window?.used_percent);
      if (used === null) return [];
      const minutes = window.window_minutes;
      return [{ name: Number.isSafeInteger(minutes) && minutes > 0 ? `${name} (${minutes} min)` : name,
        used, reset: resetTime(window.resets_at) }];
    });
    if (windows.length) return { observedAt, windows };
  }
  if (id.split('@')[0] !== 'claude' || event?.type !== 'rate_limit_event') return;
  const info = event.rate_limit_info;
  if (!info) return;
  const status = ['allowed', 'allowed_warning', 'rejected'].includes(info.status) ? info.status : null;
  const paid = info.isUsingOverage === true || info.overageInUse === true;
  if (!status && !paid) return;
  const name = windowName(info.rateLimitType);
  const reset = resetTime(info.resetsAt) ?? (name && resetTime(info.unifiedWindows?.[name]?.resetsAt));
  const windows = Object.entries(info.unifiedWindows ?? {}).flatMap(([key, window]) => {
    const used = Number.isFinite(window?.utilization) ? percent(window.utilization * 100) : null;
    return windowName(key) && used !== null ? [{ name: key, used,
      reset: resetTime(window.resetsAt) ?? (name === key ? reset : null) }] : [];
  });
  return { observedAt, status, rateLimitType: name, windows, reset, paid,
    blocks: paid || (status === 'rejected' && ['allowed', 'allowed_warning'].includes(info.overageStatus)) };
}

// Each connector request checks its own sign-in. Concurrent runs must not relabel one another.
const requests = new AsyncLocalStorage();
const localAccounts = new Map();
const accounts = () => requests.getStore() ?? localAccounts;
const withAccounts = (run, ...args) => requests.run(new Map(), run, ...args);
const plans = new Map(['Free', 'Pro', 'Max', 'Team', 'Enterprise'].map(label => [label.toLowerCase(), label]));
const unknown = 'account unknown';
// Claude names several API sign-ins, such as api_key and api_key_helper.
const isApiKey = method => /api.?key/i.test(method);
function claudeAccount(id, status) {
  accounts().delete(id);
  if (status?.loggedIn !== true) return;
  if (isApiKey(status.authMethod)) {
    accounts().set(id, { apiKey: true });
    return;
  }
  const identity = [status.orgId, status.accountId].find(value => typeof value === 'string' && value.trim());
  const subscription = /^(claude\.ai|oauth|subscription)$/i.test(status.authMethod);
  setAccount(id, subscription ? status.subscriptionType : undefined, identity);
}
function geminiAccount(quota) {
  accounts().delete('gemini');
  if (quota) setAccount('gemini', quota.plan, quota.accountId);
}
function setAccount(id, plan, identity) {
  const account = plans.get(plan?.toLowerCase?.());
  if (!account && !(id.startsWith('claude') && identity)) return;
  const accountId = typeof identity === 'string' && identity.trim() ? createHash('sha256').update(identity).digest('hex') : undefined;
  accounts().set(id, { account: account ?? unknown, accountId });
}
const accountFor = id => accounts().get(id)?.account ?? unknown;
const readTime = reading => reading?.read_at == null ? reading?.observedAt : Date.parse(reading.read_at);
function metadata(reading, now) {
  const time = readTime(reading);
  const valid = Number.isFinite(time) && Math.abs(time) <= 8.64e15;
  const age = valid ? Math.max(0, now - time) : null;
  const account = reading?.account;
  return { read_at: valid ? new Date(time).toISOString() : null,
    age_minutes: valid ? Math.floor(age / 60000) : null,
    account: plans.get(account?.toLowerCase?.()) === account && account ? account : unknown,
    stale: !valid || age > 2 * 3600000 };
}
function context({ age_minutes: minutes, account, stale }) {
  const age = minutes == null ? 'read time unknown' : minutes < 60 ? `read ${minutes} min ago` : `read ${Math.floor(minutes / 60)} h ago`;
  return `${age}, ${account}${stale ? ', may be out of date' : ''}`;
}
function usable(id, reading, now) {
  const current = accounts().get(id);
  return Boolean(current?.accountId && current.account !== unknown && reading?.accountId === current.accountId &&
    reading.account === current.account && !metadata(reading, now).stale);
}

const active = (reset, now) => reset == null || reset * 1000 > now;
const localTime = reset => resetTime(reset) === null ? 'unknown' : new Date(reset * 1000).toLocaleString();
const windowText = ({ name, used, reset }) => `${name} ${Number(used.toFixed(2))}% used, resets ${localTime(reset)}`;
const blockWindow = event => event.rateLimitType ?? '';
function blocks(entry) {
  return entry.blocks ?? (entry.latest?.blocks ? { [blockWindow(entry.latest)]: entry.latest } : {});
}
function blocked(id, entry, now) {
  if (entry.allow_overage === true || !usable(id, entry.latest, now)) return;
  return Object.values(blocks(entry)).find(block => usable(id, block, now) && active(block.reset, now));
}
function blockMessage(id, block) {
  const reset = localTime(block.reset);
  const until = reset === 'unknown' ? ' (reset time unknown)' : ` until ${reset}`;
  return `${id === 'claude' ? 'Claude' : id}'s plan limit is used up${until} and more turns would bill paid extra usage. Say if you want to allow it.`;
}

function lockScope() {
  let namespace = '';
  if (process.platform === 'linux') {
    try { namespace = fs.readlinkSync('/proc/self/ns/pid'); } catch { return null; }
  }
  return [os.hostname(), process.platform, namespace].join(' ');
}

function clearDeadLock(lock, scope) {
  if (!scope) return;
  const owner = () => {
    try { return JSON.parse(fs.readFileSync(path.join(lock, 'owner'), 'utf8')); }
    catch { return null; }
  };
  const record = owner();
  if (record?.scope !== scope || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
      typeof record.token !== 'string') return;
  try { process.kill(record.pid, 0); return; }
  catch (error) { if (error.code !== 'ESRCH') return; }

  // Serialize recovery and recheck ownership before moving the directory aside.
  const clearing = lock + '.clearing';
  try { fs.mkdirSync(clearing, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  try {
    if (owner()?.token === record.token) fs.renameSync(lock, path.join(clearing, 'stale'));
  } finally { fs.rmSync(clearing, { recursive: true, force: true }); }
}

// Drift is not transitive. Keep the contenders within five minutes of the furthest
// reset so a later event can disqualify the winner without losing the runner-up.
// An undated maximum must also survive a change of cycle.
function mergeReading(readings, time = -Infinity) {
  const groups = new Map();
  const info = {};
  const identities = new Set(), labels = new Set();
  for (const reading of readings) {
    if (!reading) continue;
    const { windows = [], contenders = [] } = reading;
    for (const window of [...windows, ...contenders]) {
      if (!active(window.reset, time)) continue;
      const group = groups.get(window.name) ?? new Map();
      const reset = window.reset ?? null;
      if (!group.has(reset) || group.get(reset).used < window.used) group.set(reset, window);
      groups.set(window.name, group);
    }
    // Read time is only for display age and the separate live overage status.
    const at = readTime(reading);
    if (Number.isFinite(at)) info.observedAt = Math.max(info.observedAt ?? -Infinity, at);
    identities.add(reading.accountId);
    labels.add(reading.account);
  }
  // Paid overage can clear before a window resets.
  for (const reading of readings) {
    if (reading?.paid && readTime(reading) === info.observedAt && active(reading.reset, time)) {
      info.paid = true;
      info.reset = Math.max(info.reset ?? 0, reading.reset ?? 0) || null;
    }
  }
  if (identities.size === 1) [info.accountId] = identities;
  info.account = labels.size === 1 ? [...labels][0] : unknown;
  if (Math.abs(info.observedAt) <= 8.64e15) info.read_at = new Date(info.observedAt).toISOString();
  const windows = [], contenders = [];
  for (const name of [...groups.keys()].sort()) {
    const group = groups.get(name);
    const dated = [...group.values()].filter(w => w.reset != null).sort((a, b) => b.reset - a.reset);
    let best;
    for (const window of dated) {
      if (dated[0].reset - window.reset > 300) break;
      if (best && best.used >= window.used) continue;
      if (best) contenders.push(best);
      best = window;
    }
    const undated = group.get(null);
    if (undated && best) {
      contenders.push(undated.used > best.used ? best : undated);
      best = undated.used > best.used ? undated : best;
    }
    windows.push(best ?? undated);
  }
  if (time !== -Infinity && !windows.length && !info.paid) return;
  return { ...info, windows, ...(time === -Infinity && contenders.length ? { contenders } : {}) };
}

function upgradeClaude(data) {
  for (const [id, profile] of Object.entries(data)) {
    if (!/^claude(?:@|$)/.test(id) || !profile?.latest || 'verified' in profile || 'unverified' in profile) continue;
    const reading = profile.latest;
    if (reading.accountId) {
      profile.verified = reading;
      const shared = data.claudeAccounts ??= {};
      shared[reading.accountId] = mergeReading([shared[reading.accountId], reading]);
    } else profile.unverified = reading;
  }
  return data;
}

function createUsage({ memoryOnly = false, home = os.homedir(), now = Date.now } = {}) {
  const dir = path.join(home, '.spar');
  const file = path.join(dir, 'usage.json');
  const lock = file + '.lock';
  const memory = new Map();
  const sleeping = new Int32Array(new SharedArrayBuffer(4));
  let stopped;
  function validateDirectory() {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o022))) {
      throw new Error('spar usage requires an owner-controlled ~/.spar directory.');
    }
  }
  function validateFile(stat) {
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o077))) {
      throw new Error('spar usage requires a private ~/.spar/usage.json file.');
    }
  }
  function read() {
    let fd;
    try {
      validateDirectory();
      validateFile(fs.lstatSync(file));
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      validateFile(fs.fstatSync(fd));
      const contents = fs.readFileSync(fd, 'utf8');
      let data;
      try { data = JSON.parse(contents); } catch { throw new Error('Invalid spar usage file.'); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid spar usage file.');
      return upgradeClaude(data);
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  function update(id, apply) {
    if (!subscriptionId.test(id)) return;
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    validateDirectory();
    const scope = lockScope();
    for (let attempt = 0; ; attempt++) {
      try { fs.mkdirSync(lock, { mode: 0o700 }); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (attempt === 20) throw new Error('spar could not update usage because ~/.spar/usage.json.lock is still held. If no spar process is using it, remove the lock folder and retry.');
        clearDeadLock(lock, scope);
        Atomics.wait(sleeping, 0, 0, 10);
      }
    }
    const temp = path.join(lock, 'usage.json');
    const owner = path.join(lock, 'owner');
    try {
      fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, scope, token: randomUUID() }), { mode: 0o600, flag: 'wx' });
      const data = read();
      data[id] = apply(data[id] ?? {}, data);
      fs.writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
      fs.rmSync(owner, { force: true });
      fs.rmdirSync(lock);
    }
  }
  function entry(id, data) {
    if (!subscriptionId.test(id)) return {};
    const saved = (data ?? read())[id] ?? {};
    const observed = memory.get(id);
    return observed && observed.latest.observedAt >= (saved.latest?.observedAt ?? 0)
      ? { ...observed, allow_overage: saved.allow_overage } : saved;
  }
  function applicable(id) {
    const probe = accounts().get(id);
    if (!/^claude(?:@|$)/.test(id) || probe?.apiKey) return;
    const data = read();
    const key = probe?.accountId;
    const local = memory.get(id), saved = data[id];
    return mergeReading(key
      ? [memory.get('claudeAccounts')?.[key], data.claudeAccounts?.[key]]
      : [local?.verified, saved?.verified, local?.unverified, saved?.unverified], now());
  }
  function observe(id, event, observedAt = now()) {
    if (!subscriptionId.test(id) || !Number.isFinite(observedAt) || Math.abs(observedAt) > 8.64e15) return;
    const latest = observation(id, event, observedAt);
    if (!latest) return;
    latest.read_at = new Date(observedAt).toISOString();
    latest.account = accountFor(id);
    latest.accountId = accounts().get(id)?.accountId;
    const merge = (current, data) => {
      if (id.startsWith('claude') && !accounts().get(id)?.apiKey) {
        const key = latest.accountId;
        if (key) {
          const shared = data.claudeAccounts ??= {};
          shared[key] = mergeReading([shared[key], latest]);
          const own = current.verified?.accountId === key ? current.verified : undefined;
          current = { ...current, verified: mergeReading([own, latest]) };
        } else current = { ...current, unverified: mergeReading([current.unverified, latest]) };
      }
      // Only the raw overage event and other providers use chronological ordering.
      if (current.latest?.observedAt > observedAt) return current;
      const next = { ...current, latest };
      if (id.startsWith('claude')) {
        // Explicit empty slots distinguish an API-key event from a legacy profile.
        next.verified ??= null;
        next.unverified ??= null;
        const time = now();
        next.blocks = Object.fromEntries(Object.entries(blocks(current)).filter(([, block]) => active(block.reset, time)));
        const window = blockWindow(latest);
        if (latest.blocks && active(latest.reset, time)) next.blocks[window] = { reset: latest.reset, read_at: latest.read_at, account: latest.account, accountId: latest.accountId };
        else delete next.blocks[window];
        // An unverified cached limit cannot block, but a live overage still stops this run.
        const live = latest.blocks && active(latest.reset, time) && !metadata(latest, time).stale && next.allow_overage !== true;
        const block = live ? latest : blocked(id, next, time);
        if (block) stopped ??= blockMessage(id, block);
      }
      return next;
    };
    if (memoryOnly) {
      const data = read();
      const current = entry(id, data);
      const local = memory.get(id);
      data.claudeAccounts = memory.get('claudeAccounts');
      memory.set(id, merge(id.startsWith('claude')
        ? { ...current, verified: local?.verified, unverified: local?.unverified } : current, data));
      if (data.claudeAccounts) memory.set('claudeAccounts', data.claudeAccounts);
    } else update(id, merge);
  }
  function weekly(id) {
    const window = applicable(id)?.windows.find(w => w.name === 'seven_day');
    if (!window || window.used < require('./weekly-cap').weeklyCap(home)) return;
    const label = id === 'claude' ? 'Claude' : id;
    const reset = window.reset == null ? 'Reset time unknown' : 'Resets ' + localTime(window.reset);
    return `${label} is at ${Number(window.used.toFixed(2))}% of its weekly limit. ${reset}.`;
  }
  function limit(id) {
    const message = weekly(id);
    const paid = paidRefusal(id);
    if (message) return { message: paid ? paid + ' ' + message : message, code: 'weekly_cap' };
    if (paid) return { message: paid, code: 'paid_overage' };
  }
  function refusal(id) { return limit(id)?.message; }
  function paidRefusal(id) {
    if (!/^claude(?:@|$)/.test(id)) return;
    const block = blocked(id, entry(id), now());
    if (block) return blockMessage(id, block);
  }
  function latestFor(id, fallback) {
    const saved = entry(id).latest;
    return fallback && (!saved || readTime(fallback) > (readTime(saved) ?? 0)) ? fallback : saved;
  }
  // Reads a player's usage with read() (an event for observe, or nothing when unknown) at most once per
  // ttl after a good read, across spar processes, and returns the latest observation. A failed read is
  // not saved: this process tries again after GEMINI_USAGE_RETRY and a new process tries at once.
  const checked = new Map(), failed = new Map();
  async function refresh(id, read, ttl = GEMINI_USAGE_TTL) {
    if (!subscriptionId.test(id)) return;
    const time = now();
    const recent = (at, window) => at > 0 && at <= time && time - at < window;
    const saved = entry(id);
    // A checkedAt with no usage (written by an earlier spar after a failed read) does not count.
    const last = Math.max(saved.latest ? saved.checkedAt ?? 0 : 0, checked.get(id) ?? 0);
    if (!recent(last, ttl) && !recent(failed.get(id) ?? 0, Math.min(ttl, GEMINI_USAGE_RETRY))) {
      let event = null;
      try { event = await read(); } catch { /* usage unknown */ }
      const observedAt = now();
      if (event && observation(id, event, observedAt)) {
        observe(id, event, observedAt);
        checked.set(id, time);
        failed.delete(id);
        if (!memoryOnly) update(id, current => ({ ...current, checkedAt: time }));
      } else failed.set(id, time);
    }
    return entry(id).latest;
  }
  return {
    observe, entry, refusal, refresh, applicable, weekly, limit,
    // A cap on another profile may apply after sign-in. This is a probe hint only.
    hasWeeklyCap() { return Object.keys(read()).some(id => weekly(id)); },
    get stopped() { return stopped; },
    // True while the latest observation says this player bills paid overage, also when the owner allowed
    // it. Players picked for the caller are never on paid overage.
    overage(id) {
      const latest = entry(id).latest;
      return Boolean(latest?.paid && usable(id, latest, now()) && active(latest.reset, now()));
    },
    allowOverage(id, allow_overage) { update(id, current => ({ ...current, allow_overage })); },
    report(id, fallback) {
      const latest = latestFor(id, fallback);
      const windows = id.startsWith('claude') ? applicable(id)?.windows : latest?.windows;
      const info = metadata(latest, now());
      const usage = [windows?.map(windowText).join(', ') || 'unknown',
        ...(latest?.paid && active(latest.reset, now()) ? ['on paid overage'] : []),
        ...(latest ? [context(info)] : [])].join(', ');
      return { usage, ...info };
    },
    describe(id, fallback) {
      return this.report(id, fallback).usage;
    },
    notice(id, fallback) {
      const latest = latestFor(id, fallback);
      const near = latest?.windows?.filter(window => window.used >= 90 && active(window.reset, now()));
      if (near?.length) return `${id} usage: ${near.map(windowText).join(', ')}, ${context(metadata(latest, now()))}`;
    },
    rank(players) {
      return players.map(player => {
        const id = typeof player === 'string' ? player : player.id;
        const current = entry(id);
        const windows = usable(id, current.latest, now()) ? current.latest.windows ?? [] : [];
        return { player, blocked: weekly(id) || blocked(id, current, now()),
          used: windows.length ? Math.max(...windows.map(window => active(window.reset, now()) ? window.used : 0)) : 50 };
      }).filter(item => !item.blocked).sort((a, b) => a.used - b.used).map(item => item.player);
    }
  };
}

const usageRank = players => createUsage().rank(players);
module.exports = { claudeAccount, isApiKey, geminiAccount, withAccounts, accountFor, metadata, usable, context, createUsage, observation, geminiUsage, usageRank, GEMINI_USAGE_TTL, GEMINI_USAGE_RETRY };
