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
  if (['seven_day', 'five_hour'].includes(name) && !windows.some(window => window.name === name)) {
    const used = percent(info.utilization * 100);
    if (Number.isFinite(info.utilization) && used !== null) windows.push({ name, used, reset });
  }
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
function claudeAccount(id, status) {
  accounts().set(id, {});
  if (status?.loggedIn !== true || !/^(claude\.ai|oauth|subscription)$/i.test(status.authMethod)) return;
  const { accountId, fingerprint } = usageIdentity(id, { auth: status });
  const account = plans.get(status.subscriptionType?.toLowerCase?.());
  accounts().set(id, { account, accountId, fingerprint });
}
function geminiAccount(quota) {
  accounts().delete('gemini');
  const account = plans.get(quota?.plan?.toLowerCase?.());
  if (account) accounts().set('gemini', { account, accountId: hashId(quota.accountId) });
}
function hashId(value) {
  return typeof value === 'string' && value.trim() ? createHash('sha256').update(value).digest('hex') : undefined;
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
  return Boolean(current?.accountId && reading?.accountId === current.accountId &&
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

// A rate event can report only one window. Never refresh the age of the other one.
function claudeWindows(entry, accountId) {
  const latest = entry.latest;
  const windows = {};
  for (const name of ['seven_day', 'five_hour']) {
    const item = latest?.windows?.find(w => w.name === name);
    const saved = item ?? entry.previousWindows?.[name];
    if (percent(saved?.used) === null || (item ? latest.accountId : saved.accountId) !== accountId) continue;
    const time = item ? readTime(latest) : saved.observedAt;
    windows[name] = { accountId, used: saved.used, reset: resetTime(saved.reset), observedAt: Number.isFinite(time) ? time : null };
  }
  return windows;
}

// Legacy profiles can report different windows for the same subscription.
// Resolve them before the first write replaces a profile or builds the account index.
function legacySubscription(data, accountId) {
  let newest;
  const windows = {};
  for (const [name, item] of Object.entries(data)) {
    if (!/^claude(?:@|$)/.test(name) || item?.latest?.accountId !== accountId) continue;
    if (!newest || readTime(item.latest) > readTime(newest.latest)) newest = item;
    for (const [key, window] of Object.entries(claudeWindows(item, accountId))) {
      if (!windows[key] || window.observedAt > windows[key].observedAt) windows[key] = window;
    }
  }
  if (newest) return { ...newest, previousWindows: windows };
}

// Raw sign-in fields are hashed once. Cached readings already contain the hashes.
function usageIdentity(id, identity) {
  if (!id.startsWith('claude')) return { key: id };
  let { auth, accountId, fingerprint } = identity ?? {};
  if (auth) {
    accountId = hashId(auth.accountId) ?? hashId(auth.orgId);
    if (!accountId && typeof auth.email === 'string') {
      fingerprint = hashId(auth.email.trim().toLowerCase().normalize('NFC'));
    }
  }
  if (accountId) return { key: accountId, accountId };
  return { key: fingerprint ? id + ':' + fingerprint : 'unknown:' + id, fingerprint };
}

// The profile keeps its last observation for offline display and its own overage permission.
// Verified subscriptions share readings across profiles, including after a sign-in switch.
function subscription(data, id, identity = accounts().get(id)) {
  const profile = data[id] ?? {};
  if (!id.startsWith('claude')) return profile;
  const current = identity ?? profile.latest;
  const key = usageIdentity(id, current).key;
  let saved;
  if (current?.accountId) saved = data.claudeAccounts?.[key] ?? legacySubscription(data, key);
  else if (profile.latest && usageIdentity(id, profile.latest).key === key) saved = profile;
  else saved = data.claudeUnverified?.[key];
  return { ...saved, allow_overage: profile.allow_overage };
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
      return data;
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
  function entry(id, identity) {
    if (!subscriptionId.test(id)) return {};
    const observed = memory.get(usageIdentity(id, identity ?? accounts().get(id)).key);
    const saved = subscription(read(), id, identity ?? observed?.latest);
    return observed && observed.latest.observedAt >= (saved.latest?.observedAt ?? 0)
      ? { ...observed, allow_overage: saved.allow_overage } : saved;
  }
  function observe(id, event, observedAt = now()) {
    if (!subscriptionId.test(id) || !Number.isFinite(observedAt) || Math.abs(observedAt) > 8.64e15) return;
    const latest = observation(id, event, observedAt);
    if (!latest) return;
    latest.read_at = new Date(observedAt).toISOString();
    latest.account = accountFor(id);
    const currentAccount = accounts().get(id);
    latest.accountId = currentAccount?.accountId;
    if (currentAccount?.fingerprint) latest.fingerprint = currentAccount.fingerprint;
    const merge = current => {
      if (current.latest?.observedAt > observedAt) return current;
      const next = { ...current, latest };
      if (id.startsWith('claude')) {
        next.previousWindows = claudeWindows(current, latest.accountId);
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
    if (memoryOnly) memory.set(usageIdentity(id, latest).key, merge(entry(id, latest)));
    else update(id, (profile, data) => {
      if (!id.startsWith('claude')) return merge(profile);
      const previous = usageIdentity(id, profile.latest).key;
      const key = usageIdentity(id, latest).key;
      if (profile.latest?.accountId || latest.accountId) data.claudeAccounts ??= {};
      if (profile.latest?.accountId) data.claudeAccounts[previous] ??= legacySubscription(data, previous);
      const next = merge(subscription(data, id, latest));
      if (profile.latest && !profile.latest.accountId && previous !== key) {
        data.claudeUnverified ??= {};
        data.claudeUnverified[previous] = profile;
      }
      if (latest.accountId) data.claudeAccounts[key] = next;
      else if (data.claudeUnverified) delete data.claudeUnverified[key];
      return next;
    });
  }
  function budget(selector, cached) {
    const id = selector.split(':')[0];
    if (!/^claude(?:@|$)/.test(id)) return;
    const source = cached ?? entry(id);
    const windows = claudeWindows(source, source.latest?.accountId);
    for (const window of Object.values(windows)) delete window.accountId;
    const weekly = windows.seven_day;
    const time = now();
    const expired = weekly && !active(weekly.reset, time);
    const missing = !weekly || expired || weekly.observedAt == null || time - weekly.observedAt > 6 * 3600000;
    const name = id === 'claude' ? 'Claude' : id;
    const warning = missing ? `${name} weekly usage is unknown. The reading is missing or out of date.` : undefined;
    const blocked = Boolean(weekly && !expired && weekly.used >= 80);
    const reason = blocked ? [warning,
      `${name} is at ${Number(weekly.used.toFixed(2))}% of its weekly limit. Use codex or gemini, or wait until ${localTime(weekly.reset)}.`
    ].filter(Boolean).join(' ') : undefined;
    return { seven_day: weekly ?? null, five_hour: windows.five_hour ?? null, unknown: missing, blocked, warning, reason };
  }
  function track(id, attempt) {
    if (!attempt || !/^claude(?:@|$)/.test(id)) return;
    const snapshot = () => {
      const { seven_day, five_hour, unknown } = budget(id);
      return { seven_day, five_hour, unknown };
    };
    let before;
    try { before = snapshot(); } catch { before = { unknown: true }; }
    return () => {
      // A read failure during cleanup must not hide the player's result or interrupt a Git commit.
      let after;
      try { after = snapshot(); } catch { after = { unknown: true }; }
      attempt.claude_usage = { id, before, after };
    };
  }
  function limit(id, checkOnly = false) {
    id = id.split(':')[0];
    if (!/^claude(?:@|$)/.test(id)) return;
    const current = entry(id);
    const block = blocked(id, current, now());
    const reason = checkOnly ? undefined : budget(id, current).reason;
    if (block) return { code: 'paid_overage', message: [blockMessage(id, block), reason].filter(Boolean).join(' ') };
    if (reason) return { code: 'weekly_cap', message: reason };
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
    observe, entry, refresh, budget, track,
    refusal: id => limit(id)?.message,
    limit: id => limit(id),
    checkLimit: id => limit(id, true),
    hasWeeklyCap() {
      const data = read();
      const profiles = Object.keys(data).filter(id => /^claude(?:@|$)/.test(id)).map(id => data[id]);
      return [...profiles, ...Object.values(data.claudeAccounts ?? {}), ...Object.values(data.claudeUnverified ?? {})]
        .some(item => item?.latest && budget('claude', item).blocked);
    },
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
      const info = metadata(latest, now());
      if (!latest) info.account = accountFor(id);
      const usage = [latest?.windows?.map(windowText).join(', ') || 'unknown',
        ...(latest?.paid && active(latest.reset, now()) ? ['on paid overage'] : []),
        ...(latest ? [context(info)] : [])].join(', ');
      const meter = budget(id);
      const extra = [];
      if (meter) {
        for (const name of ['seven_day', 'five_hour']) {
          const window = meter[name];
          if (window && !latest?.windows?.some(w => w.name === name)) extra.push(windowText({ name, ...window }));
        }
        if (latest && meter.warning) extra.push(meter.warning);
      }
      return { usage: [usage, ...extra].join(', '), ...info };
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
        const current = entry(id.split(':')[0]);
        const windows = usable(id, current.latest, now()) ? current.latest.windows ?? [] : [];
        return { player, blocked: blocked(id, current, now()) || budget(id, current)?.reason,
          used: windows.length ? Math.max(...windows.map(window => active(window.reset, now()) ? window.used : 0)) : 50 };
      }).filter(item => !item.blocked).sort((a, b) => a.used - b.used).map(item => item.player);
    }
  };
}

const usageRank = players => createUsage().rank(players);
module.exports = { claudeAccount, geminiAccount, withAccounts, accountFor, metadata, usable, context, createUsage, observation, geminiUsage, usageRank, GEMINI_USAGE_TTL, GEMINI_USAGE_RETRY };
