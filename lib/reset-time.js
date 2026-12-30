'use strict';

// Times shown to a person. Node carries its own time zone table, which can be older than the computer's,
// so the clock time is asked of the computer where that is cheap, and names its UTC offset where it is not.
// How long until a time is right with any table. Machine fields stay ISO and do not come through here.
const { spawnSync } = require('node:child_process');

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = value => String(value).padStart(2, '0');
const known = new Map();
// Platforms whose date program failed once: it is not started again, so a hang or a failure is paid for once.
const failed = new Set();

// { year, month (1 to 12), day, hour, minute } by the computer's own clock rules, or null. Windows has
// no program that answers this quickly.
function computerTime(ms, { platform = process.platform, run = spawnSync, env = process.env } = {}) {
  if (platform !== 'darwin' && platform !== 'linux') return null;
  const seconds = String(Math.floor(ms / 1000));
  const key = [platform, env.TZ, seconds].join(' ');
  const cache = run === spawnSync;
  if (cache && known.has(key)) return known.get(key);
  if (cache && failed.has(platform)) return null;
  let parts = null;
  try {
    const result = run('/bin/date', [...(platform === 'darwin' ? ['-r', seconds] : ['-d', '@' + seconds]), '+%Y %m %d %H %M'],
      { env: { LC_ALL: 'C', ...(env.TZ !== undefined && { TZ: env.TZ }) }, encoding: 'utf8', timeout: 1000 });
    const found = !result.error && !result.signal && result.status === 0 &&
      /^(\d{4}) (\d\d) (\d\d) (\d\d) (\d\d)\s*$/.exec(result.stdout);
    if (found) {
      const [year, month, day, hour, minute] = found.slice(1).map(Number);
      parts = { year, month, day, hour, minute };
    }
  } catch { /* use Node's table and name the offset */ }
  if (cache && parts) {
    if (known.size >= 200) known.clear();
    known.set(key, parts);
  } else if (cache) {
    failed.add(platform);
  }
  return parts;
}

function clockText(ms, { now = Date.now(), ...system } = {}) {
  let parts = computerTime(ms, system);
  let offset = '';
  if (!parts) {
    const date = new Date(ms);
    parts = { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), hour: date.getHours(), minute: date.getMinutes() };
    const east = -date.getTimezoneOffset();
    offset = ` (UTC${east < 0 ? '-' : '+'}${two(Math.floor(Math.abs(east) / 60))}:${two(Math.abs(east) % 60)})`;
  }
  const year = parts.year === new Date(now).getFullYear() ? '' : ' ' + parts.year;
  return `${parts.day} ${months[parts.month - 1]}${year} ${two(parts.hour)}:${two(parts.minute)}${offset}`;
}

// "in 55 min", "in 3 h 5 min", "in 2 d 4 h", or the same with "ago" for a time that has passed.
function howLong(ms, now = Date.now()) {
  const minutes = Math.max(1, Math.ceil(Math.abs(ms - now) / 60000));
  const hours = Math.floor(minutes / 60);
  const span = minutes < 60 ? `${minutes} min` : hours < 48 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
  return ms > now ? `in ${span}` : `${span} ago`;
}

// "resets in 55 min, at 23 Dec 14:05"
function resetText(ms, options = {}) {
  const now = options.now ?? Date.now();
  return `${ms > now ? 'resets' : 'reset'} ${howLong(ms, now)}, at ${clockText(ms, { ...options, now })}`;
}

module.exports = { computerTime, clockText, howLong, resetText };
