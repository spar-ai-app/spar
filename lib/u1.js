'use strict';

const { canReview } = require('./roster');

const HOUR = 3600000;
const U1_STALE_MS = 15 * 60000;
const U1_HEADROOM_PCT = 95;
const U1_WEEKLY_MS = 48 * HOUR;
const U1_ROOM_PCT = 10;
const U1_CREDIT_MS = 7 * 24 * HOUR;
const none = Object.freeze({ kind: 'none', deadlineAt: null });
const money = value => Number.isFinite(value) && value >= 0;
const api = p => !p.id.startsWith('local:') && (p.api || ['api', 'api_key', 'api_budget'].includes(p.billing) ||
  /^(anthropic|openai|gemini|openrouter):/.test(p.id));

function creditScore(b, now) {
  if (b?.source !== 'free' || !money(b.spentInPeriod) || !money(b.amount) || !b.amount ||
      !money(b.inFlight ?? 0) || !Number.isSafeInteger(b.expires) || b.expires <= now ||
      !Number.isSafeInteger(b.budgetSetAt) || b.budgetSetAt > now) return none;
  const duration = b.expires - now;
  const remainingUsd = (Math.round(b.amount * 1e9) - Math.round(b.spentInPeriod * 1e9)) / 1e9;
  const burn = b.spentInPeriod * duration / Math.max(now - b.budgetSetAt, 24 * HOUR);
  const atRiskUsd = duration <= U1_CREDIT_MS ? Math.max(0, remainingUsd - burn) : 0;
  return { kind: 'free-credit', remainingUsd, burn, atRiskUsd, deadlineAt: b.expires,
    deadlineHours: duration / HOUR, lossShare: atRiskUsd / b.amount };
}

// Cached usage stores reset times in seconds. Direct fixtures supply epoch ms or zoned timestamps.
function windowOf(data, name, codex) {
  const cached = Array.isArray(data.windows) && data.windows.find(w => w?.name === name || w?.name === codex);
  const raw = data[name];
  const used = cached ? cached.used : raw?.utilization;
  const reset = cached ? (Number.isFinite(cached.reset) ? cached.reset * 1000 : null) : raw?.resets_at;
  const deadline = typeof reset === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(reset) ? Date.parse(reset) : reset;
  return { used, deadline };
}

function scoreU1(player, now) {
  if (api(player)) return creditScore(player.budget, now);
  const data = player.windows;
  if (!Number.isSafeInteger(data?.observedAt) || data.observedAt > now || now - data.observedAt > U1_STALE_MS) return none;
  const five = windowOf(data, 'five_hour', 'primary (300 min)');
  const week = windowOf(data, 'seven_day', 'secondary (10080 min)');
  if (![five, week].every(w => money(w.used) && w.used < U1_HEADROOM_PCT &&
      Number.isSafeInteger(w.deadline) && w.deadline > now)) return none;
  const remainingPct = 100 - week.used;
  const deadlineHours = (week.deadline - now) / HOUR;
  const risk = week.deadline - now <= U1_WEEKLY_MS && remainingPct >= U1_ROOM_PCT;
  return { kind: risk ? 'weekly' : 'slack', remainingPct, deadlineAt: week.deadline, deadlineHours,
    lossShare: remainingPct / 100, slack: remainingPct - 100 * deadlineHours / 168 };
}

function priority(s) {
  if (s.kind === 'weekly' || s.atRiskUsd > 0) return 0;
  return s.kind === 'free-credit' ? 1 : s.kind === 'slack' ? 2 : 3;
}

// Lower tier numbers are better. Keep input order for equal scores. Anchor each one-hour
// group to the earliest outstanding deadline so overlapping ties cannot make a sort cycle.
function rankU1(candidates, role, now) {
  const scores = new Map();
  const rows = [];
  for (const p of candidates) {
    const local = p.id.startsWith('local:');
    if (p.disabled || p.eligible === false || (!['opening', 'draft'].includes(role) &&
        (!canReview(local ? { kind: 'local' } : p) || p.canReview === false))) continue;
    const named = p.explicit || p.always;
    if (!named && (p.overage || p.billing === 'paid' && !api(p) || p.auto === false)) continue;
    if (api(p) && !named && p.budget?.source !== 'free') continue;
    const key = api(p) && p.keyId;
    const score = (key && scores.get(key)) || scoreU1(p, now);
    if (key) scores.set(key, score);
    if (api(p) && (!named || p.budget?.source === 'free') &&
        (score.kind !== 'free-credit' || !money(p.turnCeiling) || !p.turnCeiling ||
        Math.round(score.remainingUsd * 1e9) - Math.round((p.budget?.inFlight ?? 0) * 1e9) < Math.round(p.turnCeiling * 1e9))) continue;
    rows.push({ id: p.id, tier: named ? -Infinity : p.tier ?? 0, score: named ? none : score });
  }
  rows.sort((a, b) => a.tier - b.tier);
  const result = [];
  while (rows.length) {
    const group = rows.filter(r => r.tier === rows[0].tier);
    const best = Math.min(...group.map(r => priority(r.score)));
    const peers = group.filter(r => priority(r.score) === best);
    let winner = peers[0];
    if (best === 0) {
      const first = Math.min(...peers.map(r => r.score.deadlineHours));
      winner = peers.filter(r => r.score.deadlineHours <= first + 1)
        .sort((a, b) => b.score.lossShare - a.score.lossShare || a.score.deadlineHours - b.score.deadlineHours)[0];
    } else if (best === 2) {
      winner = peers.sort((a, b) => b.score.slack - a.score.slack)[0];
    }
    const { burn, slack, lossShare, deadlineHours, ...reason } = winner.score;
    reason.decidedByU1 = group.some(r => priority(r.score) !== best ||
      (best === 0 && (r.score.lossShare !== lossShare || r.score.deadlineHours !== deadlineHours)) ||
      (best === 2 && r.score.slack !== slack));
    result.push({ id: winner.id, role, reason });
    rows.splice(rows.indexOf(winner), 1);
  }
  return result;
}

module.exports = { rankU1, scoreU1, U1_STALE_MS, U1_HEADROOM_PCT, U1_WEEKLY_MS, U1_ROOM_PCT, U1_CREDIT_MS };
