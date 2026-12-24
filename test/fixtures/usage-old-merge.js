'use strict';

// Run as: node usage-old-merge.js <usage.json> <account> <reading JSON>
// The merge below is an exact copy of mergeReading in the spar before readings had times of their own.
const fs = require('node:fs');
const active = (reset, now) => reset == null || reset * 1000 > now;
const readTime = reading => reading?.read_at == null ? reading?.observedAt : Date.parse(reading.read_at);
const unknown = 'account unknown';

// Drift is not transitive. Keep the contenders within five minutes of the furthest
// reset so a later event can disqualify the winner without losing the runner-up.
// An undated maximum must also survive a change of cycle.
function mergeReading(readings, time = -Infinity) {
  const groups = new Map();
  const info = {};
  const identities = new Set(), labels = new Set();
  let recent;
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
    if (Number.isFinite(at)) {
      if (!(at < info.observedAt)) recent = reading;
      info.observedAt = Math.max(info.observedAt ?? -Infinity, at);
    }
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
  // One account that changed its plan has the plan of its newest reading.
  info.account = labels.size === 1 ? [...labels][0] : info.accountId && recent?.account || unknown;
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

const [file, account, reading] = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
data.claudeAccounts[account] = mergeReading([data.claudeAccounts[account], JSON.parse(reading)]);
fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
