'use strict';
// Claude API players in connector runs. They spend the local Claude API budget through direct Messages API
// calls in lib/anthropic.js, never through a CLI. The budget file (spar players budget anthropic) is the opt-in.

const anthropic = require('../anthropic');
const budget = require('../anthropic-budget');
const keys = require('../api-keys');

const alwaysPlayerPrefix = 'always-player:';

function alwaysPlayer(db) {
  return db.prepare('SELECT key FROM connector_run_settings WHERE key GLOB ?').get(alwaysPlayerPrefix + '*')
    ?.key.slice(alwaysPlayerPrefix.length) ?? 'off';
}

const unavailable = 'This Claude API player is unknown.';
const budgetIds = () => anthropic.models.map(model => 'anthropic:' + model);
const budgetSelector = id => {
  const selection = anthropic.isAnthropic(id) && keys.parseSelector(id);
  return selection && Object.hasOwn(anthropic.catalog, selection.model) ? selection : null;
};
const budgetModel = id => budgetSelector(id)?.model;
const isBudgetPlayer = id => Boolean(budgetSelector(id));

function keyFix() {
  return process.platform === 'darwin'
    ? 'Run security add-generic-password -s spar-anthropic-api -a "$USER" -w and paste the Claude API key when asked.'
    : 'Run (umask 077; cat > ~/.spar/anthropic-api-key), paste the Claude API key, then press Ctrl-D.';
}

// Check the smallest reservation for this model before reading the selected secret.
function checkBudget(selection, web, key) {
  let paths;
  try {
    if (key === undefined) key = keys.resolveConfigured('anthropic', selection.alias);
    paths = key ? keys.ledger('anthropic', key) : budget.legacyPaths();
  } catch (error) {
    return { ok: false, reason: error.apiKeyUserError ? error.message
      : 'Claude API budget storage is unavailable. Run spar players keys list anthropic.' };
  }
  const keyAlias = key?.alias ?? 'default';
  const status = budget.availability(anthropic.reservationFor(selection.model, 0, Boolean(web)), paths);
  if (!status.ok) {
    // Managed ledgers already name the alias in their budget command.
    if (!key && status.reason.includes(' left,')) status.reason += ' Claude API key: ' + keyAlias + '.';
    return { ...status, key_alias: keyAlias };
  }
  const reason = key
    ? 'Claude API key unavailable. Run spar players keys list anthropic and check your key storage.'
    : 'No Claude API key is set up. ' + keyFix();
  return { ...status, key_alias: keyAlias, key, ...(!anthropic.hasKey(undefined, key) && { ok: false, reason }) };
}

function budgetStatus(id, web = false) {
  const selection = budgetSelector(id);
  if (!selection) return { ok: false, reason: unavailable, left_usd: null, until: null };
  const { key, ...status } = checkBudget(selection, web);
  return status;
}

// An effort name meant for another CLI is dropped, so the model's default effort is used.
function budgetPlayer(id) {
  const selection = budgetSelector(id);
  if (!selection) return { reason: unavailable };
  const status = checkBudget(selection, false);
  if (!status.ok) return { reason: status.reason };
  const agent = anthropic.makePlayer(selection.model, { alias: selection.alias, key: status.key });
  const play = agent.play.bind(agent);
  return { agent: Object.assign(agent, { billing: 'api_budget',
    precheck: web => {
      const { key, ...status } = checkBudget(selection, web, agent.budgetKey);
      return status;
    },
    play: options => play({ ...options, web: Boolean(options?.web),
      effort: anthropic.efforts.includes(options?.effort) ? options.effort : undefined }) }) };
}

function budgetListing(id, usage) {
  const status = budgetStatus(id);
  const base = { id, provider: 'anthropic', billing: 'api_budget', signed_in: null, usage };
  if (!status.ok) return { ...base, available: false, reason: status.reason };
  return { ...base, available: true, key_alias: status.key_alias, budget_left_usd: status.left_usd, budget_until: status.until };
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

module.exports = { alwaysPlayer, alwaysPlayerPrefix, budgetModel, isBudgetPlayer, budgetIds, budgetStatus, budgetPlayer, budgetListing, budgetDisclosure, normalizeBilling, runBilling,
  realPlayer, spokenName, aliasHelp, aliasList };
