'use strict';
// Claude API players in connector runs. They spend the local Claude API budget through direct Messages API
// calls in lib/anthropic.js, never through a CLI. The budget file (spar players budget anthropic) is the opt-in.

const anthropic = require('../anthropic');
const budget = require('../anthropic-budget');

const alwaysPlayerPrefix = 'always-player:';

function alwaysPlayer(db) {
  return db.prepare('SELECT key FROM connector_run_settings WHERE key GLOB ?').get(alwaysPlayerPrefix + '*')
    ?.key.slice(alwaysPlayerPrefix.length) ?? 'off';
}

const unavailable = 'This Claude API player is unknown.';
const keyTtl = 60000;
let keyCache = null;

const budgetIds = () => anthropic.models.map(model => 'anthropic:' + model);
const isBudgetPlayer = id => anthropic.isAnthropic(id) && Object.hasOwn(anthropic.catalog, id.slice('anthropic:'.length));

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
// every turn would be refused when it is charged. budgetPlayer passes the turn the same Boolean(web).
function budgetStatus(id, web = false) {
  if (!isBudgetPlayer(id)) return { ok: false, reason: unavailable, left_usd: null, until: null };
  const status = budget.availability(anthropic.reservationFor(id.slice('anthropic:'.length), 0, Boolean(web)));
  if (!status.ok) return status;
  if (!keyPresent()) return { ...status, ok: false, reason: 'No Claude API key is set up. ' + keyFix() };
  return status;
}

// The player for a connector run, or a refusal reason. An effort name the Claude API does not accept
// (one meant for another CLI, for example) is dropped, so the model's default effort is used. The web
// value is made a boolean the same way as in the precheck, so both reserve for the same turn.
function budgetPlayer(id) {
  const status = budgetStatus(id);
  if (!status.ok) return { reason: status.reason };
  let agent;
  try { agent = anthropic.makePlayer(id.slice('anthropic:'.length)); }
  catch { return { reason: unavailable }; }
  const play = agent.play.bind(agent);
  return { agent: Object.assign(agent, { billing: 'api_budget', precheck: web => budgetStatus(id, web),
    play: options => play({ ...options, web: Boolean(options?.web),
      effort: anthropic.efforts.includes(options?.effort) ? options.effort : undefined }) }) };
}

function budgetListing(id, usage) {
  const status = budgetStatus(id);
  const base = { id, provider: 'anthropic', billing: 'api_budget', signed_in: null, usage };
  if (!status.ok) return { ...base, available: false, reason: status.reason };
  return { ...base, available: true, budget_left_usd: status.left_usd, budget_until: status.until };
}

const budgetDisclosure = { via: 'anthropic_api', billing: 'api_budget' };

// Map legacy stored billing names from older hub rows to the current kind.
const legacyBilling = new Set(['promo_api', 'promo_credit']);
const normalizeBilling = kind => legacyBilling.has(kind) ? 'api_budget' : kind;

// The billing kinds a run reports, as a list: the paid kinds its attempts used, in the order first used
// (['api_key', 'api_budget']), else ['subscription']. Each entry is a single kind, never a joined value.
function runBilling(attempts) {
  const paid = [...new Set(attempts.map(attempt => normalizeBilling(attempt.billing)).filter(kind => kind && kind !== 'subscription'))];
  return paid.length ? paid : ['subscription'];
}

function resetKeyCache() { keyCache = null; }

// Plain names a chat passes for a player, in any case. The real id is stored and reported.
// A profile stays as given: chatgpt@work is codex@work. fable has no profiles.
const { fable: fableId } = require('./player-fit');
const playerAliases = new Map([['chatgpt', 'codex'], ['gpt', 'codex'], ['openai', 'codex'], ['google', 'gemini'],
  ['anthropic', 'claude'], ['claude', 'claude'], ['codex', 'codex'], ['gemini', 'gemini']]);
const aliasHelp = 'Plain names work too: chatgpt, gpt or openai for codex, google for gemini, anthropic for claude, fable for Fable on the Claude API budget.';
const aliasList = Object.freeze(Object.assign(Object.create(null), {
  codex: ['chatgpt', 'gpt', 'openai'], gemini: ['google'], claude: ['anthropic'], [fableId]: ['fable']
}));

function realPlayer(name) {
  if (typeof name !== 'string') return name;
  const trimmed = name.trim();
  const at = trimmed.indexOf('@');
  const base = (at < 0 ? trimmed : trimmed.slice(0, at)).toLowerCase();
  if (base === 'fable') return at < 0 ? fableId : trimmed;
  return playerAliases.has(base) ? playerAliases.get(base) + (at < 0 ? '' : trimmed.slice(at)) : name;
}

// The name a user says for a player id: fable for the Fable Claude API budget player, else the id.
const spokenName = id => id === fableId ? 'fable' : id;

module.exports = { alwaysPlayer, alwaysPlayerPrefix, isBudgetPlayer, budgetIds, budgetStatus, budgetPlayer, budgetListing, budgetDisclosure, normalizeBilling, runBilling, resetKeyCache,
  realPlayer, spokenName, aliasHelp, aliasList };
