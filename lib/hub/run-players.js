'use strict';
// Claude API players in connector runs. They spend the local Claude API budget through direct Messages API
// calls through lib/api-player.js, never through a CLI. The budget file (spar players budget anthropic) is the opt-in.

const budget = require('../anthropic-budget');
const keys = require('../api-keys');

const alwaysPlayerPrefix = 'always-player:';

function alwaysPlayer(db) {
  return db.prepare('SELECT key FROM connector_run_settings WHERE key GLOB ?').get(alwaysPlayerPrefix + '*')
    ?.key.slice(alwaysPlayerPrefix.length) ?? 'off';
}

const unavailable = 'This Claude API player is unknown.';
const budgetIds = () => keys.providerIds.flatMap(id => keys.getProvider(id).player.models.map(model => id + ':' + model));
const budgetSelector = id => {
  const selection = keys.parseSelector(id);
  const config = selection && keys.getProvider(selection.provider);
  return config && Object.hasOwn(config.player.catalog, selection.model) ? selection : null;
};
const budgetModel = id => budgetSelector(id)?.model;
const isBudgetPlayer = id => Boolean(budgetSelector(id));

// Check the smallest reservation for this model before reading the selected secret.
function checkBudget(selection, web, key) {
  const { provider, model, alias } = selection;
  const { label, player, legacy } = keys.checkProvider(provider);
  let paths;
  try {
    if (key === undefined) key = keys.resolveConfigured(provider, alias);
    paths = key ? keys.ledger(provider, key) : legacy?.paths();
  } catch (error) {
    return { ok: false, reason: error.apiKeyUserError ? error.message
      : `${label} budget storage is unavailable. Run spar players keys list ${provider}.` };
  }
  if (!key && (!paths || !player.hasKey(undefined, key))) {
    return { ok: false, reason: `No ${label} key is set up. ` + keys.keyHelp(provider) };
  }
  const keyAlias = key?.alias ?? 'default';
  const status = budget.availability(player.reservationFor(model, 0, Boolean(web)), paths);
  if (!status.ok) {
    // Managed ledgers already name the alias in their budget command.
    if (!key && status.reason.includes(' left,')) status.reason += ` ${label} key: ` + keyAlias + '.';
    return { ...status, key_alias: keyAlias };
  }
  const reason = `${label} key unavailable. Run spar players keys list ${provider} and check your key storage.`;
  return { ...status, key_alias: keyAlias, key, ...(key && !player.hasKey(undefined, key) && { ok: false, reason }) };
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
  const { player } = keys.checkProvider(selection.provider);
  const agent = player.makePlayer(selection.model, { alias: selection.alias, key: status.key });
  const play = agent.play.bind(agent);
  return { agent: Object.assign(agent, { billing: 'api_budget',
    precheck: web => {
      const { key, ...status } = checkBudget(selection, web, agent.budgetKey);
      return status;
    },
    play: options => play({ ...options, web: Boolean(options?.web),
      effort: player.efforts.includes(options?.effort) ? options.effort : undefined }) }) };
}

function budgetListing(id, usage) {
  const status = budgetStatus(id);
  const base = { id, provider: keys.parseSelector(id)?.provider, billing: 'api_budget', signed_in: null, usage };
  if (!status.ok) return { ...base, available: false, reason: status.reason };
  return { ...base, available: true, key_alias: status.key_alias, budget_left_usd: status.left_usd, budget_until: status.until };
}

const budgetDisclosure = provider => ({ via: provider + '_api', billing: 'api_budget' });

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
