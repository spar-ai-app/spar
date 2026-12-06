'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const subscriptionId = /^(?:claude|codex)(?:@[a-z0-9-]+)?$/;
const resetTime = value => Number.isFinite(value) && value > 0 && value <= 8.64e12 ? value : null;
const percent = value => Number.isFinite(value) && value >= 0 ? value : null;
const windowName = value => typeof value === 'string' && /^[a-z0-9_]{1,40}$/.test(value) ? value : null;

function observation(id, event, observedAt = Date.now()) {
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
    const used = window?.utilization <= 1 && Number.isFinite(window.utilization) ? percent(window.utilization * 100) : null;
    return windowName(key) && used !== null ? [{ name: key, used,
      reset: resetTime(window.resetsAt) ?? (name === key ? reset : null) }] : [];
  });
  return { observedAt, status, rateLimitType: name, windows, reset, paid,
    blocks: paid || (status === 'rejected' && info.overageStatus === 'allowed') };
}

const active = (reset, now) => reset == null || reset * 1000 > now;
const localTime = reset => resetTime(reset) === null ? 'unknown' : new Date(reset * 1000).toLocaleString();
const windowText = ({ name, used, reset }) => `${name} ${Number(used.toFixed(2))}% used, resets ${localTime(reset)}`;
const blocked = (entry, now) => entry?.allow_overage !== true && entry?.latest?.blocks && active(entry.latest.reset, now);
function blockMessage(id, entry) {
  const reset = localTime(entry.latest.reset);
  const until = reset === 'unknown' ? ' (reset time unknown)' : ` until ${reset}`;
  return `${id === 'claude' ? 'Claude' : id}'s plan limit is used up${until} and more turns would bill paid extra usage. Say if you want to allow it.`;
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
      const data = JSON.parse(fs.readFileSync(fd, 'utf8'));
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
    for (let attempt = 0; ; attempt++) {
      try { fs.mkdirSync(lock, { mode: 0o700 }); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (attempt === 20) throw new Error('spar could not update usage because ~/.spar/usage.json.lock is still held.');
        Atomics.wait(sleeping, 0, 0, 10);
      }
    }
    const temp = path.join(lock, 'usage.json');
    try {
      const data = read();
      data[id] = apply(data[id] ?? {});
      fs.writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
      fs.rmdirSync(lock);
    }
  }
  function entry(id) {
    if (!subscriptionId.test(id)) return {};
    const saved = read()[id] ?? {};
    const latest = memory.get(id);
    return latest && latest.observedAt >= (saved.latest?.observedAt ?? 0) ? { ...saved, latest } : saved;
  }
  function observe(id, event, observedAt = now()) {
    if (!subscriptionId.test(id) || !Number.isFinite(observedAt)) return;
    const latest = observation(id, event, observedAt);
    if (!latest) return;
    const merge = current => {
      if (blocked({ ...current, latest }, now())) stopped ??= blockMessage(id, { latest });
      return current.latest?.observedAt > observedAt ? current : { ...current, latest };
    };
    if (memoryOnly) memory.set(id, merge(entry(id)).latest);
    else update(id, merge);
  }
  function refusal(id) {
    if (!/^claude(?:@|$)/.test(id)) return;
    const current = entry(id);
    if (blocked(current, now())) return blockMessage(id, current);
  }
  function latestFor(id, fallback) {
    const saved = entry(id).latest;
    return fallback && (!saved || fallback.observedAt > saved.observedAt) ? fallback : saved;
  }
  return {
    observe, entry, refusal,
    get stopped() { return stopped; },
    allowOverage(id, allow_overage) { update(id, current => ({ ...current, allow_overage })); },
    describe(id, fallback) {
      const latest = latestFor(id, fallback);
      return [latest?.windows?.map(windowText).join(', ') || 'unknown',
        ...(latest?.paid && active(latest.reset, now()) ? ['on paid overage'] : [])].join(', ');
    },
    notice(id, fallback) {
      const latest = latestFor(id, fallback);
      const near = latest?.windows.filter(window => window.used >= 90 && active(window.reset, now()));
      if (near?.length) return `${id} usage: ${near.map(windowText).join(', ')}`;
    },
    rank(players) {
      return players.map(player => {
        const id = typeof player === 'string' ? player : player.id;
        const current = entry(id);
        const windows = current.latest?.windows ?? [];
        return { player, blocked: blocked(current, now()),
          used: windows.length ? Math.max(...windows.map(window => active(window.reset, now()) ? window.used : 0)) : 50 };
      }).filter(item => !item.blocked).sort((a, b) => a.used - b.used).map(item => item.player);
    }
  };
}

const usageRank = players => createUsage().rank(players);
module.exports = { createUsage, observation, usageRank };
