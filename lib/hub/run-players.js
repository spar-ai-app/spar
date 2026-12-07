'use strict';
// Claude API players in connector runs. They bill Anthropic promo credit through direct Messages API
// calls in lib/anthropic.js, never through a CLI. The budget file (spar players budget anthropic) is the opt-in.

const anthropic = require('../anthropic');
const budget = require('../anthropic-budget');

const alwaysPlayerPrefix = 'always-player:';
const defaultAlwaysPlayer = 'anthropic:claude-fable-5-2';

function alwaysPlayer(db) {
  return db.prepare('SELECT key FROM connector_run_settings WHERE key GLOB ?').get(alwaysPlayerPrefix + '*')
    ?.key.slice(alwaysPlayerPrefix.length) ?? defaultAlwaysPlayer;
}

const unavailable = 'Player unavailable for connector runs.';
const keyTtl = 60000;
let keyCache = null;

const promoIds = () => anthropic.models.map(model => 'anthropic:' + model);
const isPromo = id => anthropic.isAnthropic(id) && Object.hasOwn(anthropic.catalog, id.slice('anthropic:'.length));

// On macOS the key lookup starts /usr/bin/security, so a found key is remembered for a minute. A missing
// key is not remembered, so the listing changes as soon as the key is added.
function keyPresent(now = Date.now()) {
  if (keyCache && keyCache.expires > now) return true;
  keyCache = null;
  if (!anthropic.hasKey()) return false;
  keyCache = { expires: now + keyTtl };
  return true;
}

function keyFix() {
  return process.platform === 'darwin'
    ? 'Run security add-generic-password -s spar-anthropic-api -a "$USER" -w and paste the Claude API key when asked.'
    : 'Run (umask 077; cat > ~/.spar/anthropic-api-key), paste the Claude API key, then press Ctrl-D.';
}

// { ok, reason, left_usd, until }. The budget is checked first, so no key lookup runs without one. It
// must hold at least the model's reservation for an empty prompt (with search when `web` is truthy), or
// every turn would be refused when it is charged. promoPlayer passes the turn the same Boolean(web).
function promoStatus(id, web = false) {
  if (!isPromo(id)) return { ok: false, reason: unavailable, left_usd: null, until: null };
  const status = budget.availability(anthropic.reservationFor(id.slice('anthropic:'.length), 0, Boolean(web)));
  if (!status.ok) return status;
  if (!keyPresent()) return { ...status, ok: false, reason: 'No Claude API key is set up. ' + keyFix() };
  return status;
}

// The player for a connector run, or a refusal reason. An effort name the Claude API does not accept
// (one meant for another CLI, for example) is dropped, so the model's default effort is used. The web
// value is made a boolean the same way as in the precheck, so both reserve for the same turn.
function promoPlayer(id) {
  const status = promoStatus(id);
  if (!status.ok) return { reason: status.reason };
  let agent;
  try { agent = anthropic.makePlayer(id.slice('anthropic:'.length)); }
  catch { return { reason: unavailable }; }
  const play = agent.play.bind(agent);
  return { agent: Object.assign(agent, { billing: 'promo_api', precheck: web => promoStatus(id, web),
    play: options => play({ ...options, web: Boolean(options?.web),
      effort: anthropic.efforts.includes(options?.effort) ? options.effort : undefined }) }) };
}

function promoListing(id, usage) {
  const status = promoStatus(id);
  const base = { id, provider: 'anthropic', billing: 'promo_api', signed_in: null, usage };
  if (!status.ok) return { ...base, available: false, reason: status.reason };
  return { ...base, available: true, budget_left_usd: status.left_usd, budget_until: status.until };
}

const promoDisclosure = { via: 'anthropic_api', billing: 'promo_credit' };

// The billing kinds a run reports, as a list: the paid kinds its attempts used, in the order first used
// (['api_key', 'promo_api']), else ['subscription']. Each entry is a single kind, never a joined value.
function runBilling(attempts) {
  const paid = [...new Set(attempts.map(attempt => attempt.billing).filter(kind => kind && kind !== 'subscription'))];
  return paid.length ? paid : ['subscription'];
}

function resetKeyCache() { keyCache = null; }

module.exports = { alwaysPlayer, alwaysPlayerPrefix, isPromo, promoIds, promoStatus, promoPlayer, promoListing, promoDisclosure, runBilling, resetKeyCache };
