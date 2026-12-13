'use strict';
// Claude API players in connector runs. They spend the local Claude API budget through direct Messages API
// calls through lib/api-player.js, never through a CLI. The budget file (spar players budget anthropic) is the opt-in.

const { hostname } = require('node:os');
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

// A pre-registry player still points at the original ledger. Never resolve a
// registry default in its place once this binding has been approved.
const legacyKey = { id: 'legacy', alias: 'default', auto: true, defaultRevision: 0, ledgerDir: 'legacy' };

function resolveBudgetKey({ provider, alias }, options) {
  const { legacy, player } = keys.checkProvider(provider);
  const key = keys.resolveConfigured(provider, alias, options);
  if (key) return key;
  if (legacy?.exists()) return keys.resolve(provider, alias, options);
  return legacy && player.hasKey() ? legacyKey : null;
}

function unavailableBudgetBinding(id) {
  const selection = budgetSelector(id);
  const { player } = keys.checkProvider(selection.provider);
  try {
    const key = resolveBudgetKey(selection, { allowAutoOff: true });
    return Boolean(key?.auto && !player.hasKey(undefined, key === legacyKey ? undefined : key));
  } catch (error) {
    return !error.noConfiguredKey;
  }
}

// Check the smallest reservation for this model before reading the selected secret.
function checkBudget(selection, web, key, pin = false) {
  const { provider, model, alias } = selection;
  const { label, player, legacy } = keys.checkProvider(provider);
  let paths;
  try {
    if (key === undefined) {
      key = pin ? resolveBudgetKey(selection) : keys.resolveConfigured(provider, alias);
    }
    paths = key && key !== legacyKey ? keys.ledger(provider, key) : legacy?.paths();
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
    if ((!key || key === legacyKey) && status.reason.includes(' left,')) status.reason += ` ${label} key: ` + keyAlias + '.';
    return { ...status, key_alias: keyAlias };
  }
  const reason = `${label} key unavailable. Run spar players keys list ${provider} and check your key storage.`;
  return { ...status, key_alias: keyAlias, key, ...(key && !player.hasKey(undefined, key === legacyKey ? undefined : key) && { ok: false, reason }) };
}

function budgetStatus(id, web = false) {
  const selection = budgetSelector(id);
  if (!selection) return { ok: false, reason: unavailable, left_usd: null, until: null };
  const { key, ...status } = checkBudget(selection, web);
  return status;
}

// An effort name meant for another CLI is dropped, so the model's default effort is used.
function budgetPlayer(id, key) {
  const selection = budgetSelector(id);
  if (!selection) return { reason: unavailable };
  const status = checkBudget(selection, false, key, true);
  if (!status.ok) return { reason: status.reason };
  const { player } = keys.checkProvider(selection.provider);
  const pinned = status.key;
  if (!pinned) return { reason: 'The API key is unavailable. Set up the key on the host, then create a new plan.' };
  const agent = player.makePlayer(selection.model, { alias: selection.alias, key: pinned });
  const checkPin = id => {
    if (id !== pinned.id) return { ok: false, reason: 'The planned API key is unavailable.' };
    try {
      if (pinned === legacyKey) {
        if (resolveBudgetKey(selection) !== legacyKey) return { ok: false, reason: 'The planned legacy API key is unavailable.' };
      } else {
        keys.withActive(selection.provider, id, () => {});
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: error.apiKeyUserError ? error.message : 'The planned API key is unavailable.' };
    }
  };
  const play = agent.play.bind(agent);
  return { agent: Object.assign(agent, { billing: 'api_budget',
    keyBinding: keyBinding(selection.provider, pinned), keyAuto: pinned.auto,
    precheck: (web, id = pinned.id) => {
      const check = checkPin(id);
      if (!check.ok) return check;
      const { key, ...status } = checkBudget(selection, web, pinned);
      return status;
    },
    play: options => {
      const check = options.connectorKey === pinned.id && (pinned !== legacyKey || checkPin(pinned.id).ok);
      if (options.connector && !check) throw Object.assign(new Error('The planned API key is unavailable.'), { budgetUnavailable: true });
      return play({ ...options, web: Boolean(options.web),
        effort: player.efforts.includes(options.effort) ? options.effort : undefined });
    } }) };
}

function budgetListing(id, usage) {
  const status = budgetStatus(id);
  const base = { id, provider: keys.parseSelector(id)?.provider, billing: 'api_budget', signed_in: null, usage };
  if (!status.ok) return { ...base, available: false, reason: status.reason };
  return { ...base, available: true, key_alias: status.key_alias, budget_left_usd: status.left_usd, budget_until: status.until };
}

const keyInventory = () => Object.fromEntries(keys.providerIds.map(provider => {
  try { return [provider, keys.inventory(provider, true)]; }
  catch { return [provider, { error: `Key inventory unavailable. Run spar keys list ${provider} on ${hostname()}.` }]; }
}));

const keyBinding = (provider, key) => ({ provider, id: key.id, alias: key.alias,
  alias_revision: key.aliasRevision ?? 0, ...(key.defaultRevision !== undefined && { default_revision: key.defaultRevision }) });

function billingDisclosure(provider, agent) {
  if (!agent.api) return {};
  const key = agent.keyBinding;
  return { ...(agent.billing === 'api_budget' ? { via: provider + '_api', billing: 'api_budget' }
    : { via: 'openrouter', routed_to: agent.connectorRoute, billing: 'api_key' }),
    ...(key && { key_alias: key.alias, machine: hostname() }) };
}

function redactKeyInput(texts) {
  const scopedKeys = ['SPAR_CONNECTOR_OPENROUTER_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY']
    .map(name => process.env[name]).filter(secret => secret?.length >= 8).sort((a, b) => b.length - a.length);
  const registered = keys.providerIds.reduce((values, provider) => {
    try { return keys.redactKeyText(provider, values); }
    catch { return values; }
  }, texts);
  return registered.map(text => {
    for (const secret of scopedKeys) text = text.split(secret).join('[redacted]');
    return text.replace(/sk-(?:ant|or|proj|svcacct)-[a-z0-9_-]{12,}/gi, '[redacted]');
  });
}

const adminHelp = 'For API key administration, use the exact host CLI command. Never ask for a secret in chat.';
const adminCommands = {
  add: (provider, alias) => `spar keys add ${provider} ${alias}`,
  remove: (provider, alias) => `spar keys remove ${provider} ${alias}`,
  rename: (provider, alias, next) => `spar keys rename ${provider} ${alias} ${next}`,
  budget: (provider, alias, next, flags = []) => `spar keys budget ${provider}@${alias} ${flags.includes('--cap') ? '--cap' : '--amount'} <usd> ${flags.includes('--until') ? '--until' : '--expires'} <date>`,
  auto: (provider, alias) => `spar keys auto ${provider}@${alias} on|off`,
  default: (provider, alias) => `spar keys default ${provider} ${alias}`,
};

// Match a complete key administration request before intercepting a general coding task.
function keyAdminRequest(task) {
  const providers = keys.providerIds.join('|');
  const alias = '[a-z0-9][a-z0-9-]{0,30}';
  const selector = `(?:${providers})@${alias}`;
  const target = `(?:${selector}|(?:(?:my|the|an?|our) )?(?:${providers}|claude|spar) (?:api[ -])?key(?: (?:named|called) ${alias})?)`;
  const request = task.trim().replace(/[.!?]$/, '').replace(/^(?:please |(?:could|can|would) you )+/i, '');
  const amount = '(?:--amount|--cap) (?:\\d+(?:\\.\\d{1,9})?|\\.\\d{1,9}|<usd>)';
  const date = '\\d{4}-\\d{2}-\\d{2}';
  const time = 'T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?(?:Z|[+-]\\d{2}:\\d{2})';
  const expiry = `(?:--expires (?:${date}(?:${time})?|<date>)|--until (?:${date}${time}|<date>))`;
  const cli = new RegExp(`^spar (?:players )?keys (add|remove|rename|budget|auto|default)(?: (?:${selector}|(?:${providers})@<alias>|${providers})(?: (?:${alias}|<alias>|<new-alias>)){0,2})?(?: ${amount} ${expiry}| ${expiry} ${amount})?$`, 'i').exec(request);
  if (cli) return cli[1].toLowerCase();

  const action = new RegExp(`^(add|register|remove|delete|rename) ${target}(?: to ${alias})?$`, 'i').exec(request)?.[1]?.toLowerCase();
  if (action) return { register: 'add', delete: 'remove' }[action] ?? action;
  if (new RegExp(`^(?:set|change|update|raise|lower) (?:(?:the |a )?budget for ${target}|${target} budget)(?: to \\$?\\d+(?:\\.\\d{1,2})?)?$`, 'i').test(request)) return 'budget';
  if (new RegExp(`^(?:set|make) ${target} (?:as )?(?:the )?default$`, 'i').test(request)) return 'default';
  if (new RegExp(`^(?:turn|switch) auto-pick (?:on|off) for ${target}$`, 'i').test(request)) return 'auto';
}

function keyHandoff(task, { credential = false } = {}) {
  const operation = keyAdminRequest(task);
  if (!operation && !credential) return null;
  const provider = keys.providerIds.find(id => new RegExp(`\\b${id}\\b`, 'i').test(task)) ?? keys.providerIds[0];
  const alias = credential ? null : new RegExp(`\\b${provider}@([a-z0-9-]+)(?![a-z0-9_-])`).exec(task)?.[1];
  const next = !credential && operation === 'rename' ? /\bto ([a-z0-9-]+)[.!?]?\s*$/.exec(task)?.[1] : undefined;
  const command = adminCommands[operation ?? 'add'](provider,
    keys.validAlias(alias) ? alias : '<alias>', keys.validAlias(next) ? next : '<new-alias>',
    !credential && operation === 'budget' ? task.toLowerCase().trim().split(/\s+/) : []);
  return (credential ? 'A credential was detected. Keep API keys out of chat. ' : '')
    + `Run ${command} on ${hostname()}.`;
}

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

module.exports = { alwaysPlayer, alwaysPlayerPrefix, budgetModel, isBudgetPlayer, budgetIds, budgetStatus, budgetPlayer, resolveBudgetKey, unavailableBudgetBinding, budgetListing, keyBinding, keyInventory, billingDisclosure, redactKeyInput, keyHandoff, adminHelp, normalizeBilling, runBilling,
  realPlayer, spokenName, aliasHelp, aliasList };
