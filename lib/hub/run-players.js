'use strict';
// Managed API players in connector runs use the host's key and budget through lib/api-player.js.

const { hostname } = require('node:os');
const budget = require('../anthropic-budget');
const keys = require('../api-keys');

const alwaysPlayerPrefix = 'always-player:';

function alwaysPlayer(db) {
  const stored = db.prepare('SELECT key FROM connector_run_settings WHERE key GLOB ?').get(alwaysPlayerPrefix + '*')
    ?.key.slice(alwaysPlayerPrefix.length) ?? 'off';
  return stored.startsWith('local:') ? keys.currentLocal(stored) : stored;
}

const unavailable = 'This API budget player is unknown.';
function budgetIds(includeAliases = false) {
  return keys.budgetProviderIds.flatMap(id => {
    const models = keys.getProvider(id).player.models.map(model => id + ':' + model);
    if (!includeAliases) return models;
    try {
      return [...models, ...keys.inventory(id, true).flatMap(key => models.map(model => model + '@' + key.alias))];
    } catch { return models; }
  });
}
const budgetSelector = id => {
  const selection = keys.parseSelector(id);
  const config = selection && keys.budgetProviderIds.includes(selection.provider) && keys.getProvider(selection.provider);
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

// Whether the key a plan was made with is gone. A renamed key, or one that is no longer the default, is not.
function keyRemoved({ provider, id }) {
  if (id === legacyKey.id) return !keys.getProvider(provider).player.hasKey();
  try {
    keys.withActive(provider, id, () => {}, { readOnly: true });
    return false;
  } catch (error) { return error.keyRemoved === true; }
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

// Check the smallest reservation for this model (a short answer to an empty prompt) before reading the selected secret.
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
  const status = budget.availability(player.reservationFor(model, 0, Boolean(web), budget.minimumOutput), paths);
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

// About what one turn costs at most, in dollars: the full output allowance, or what is left when that is less.
function turnCost(id, web = false) {
  const { provider, model } = budgetSelector(id);
  const full = keys.checkProvider(provider).player.reservationFor(model, 0, Boolean(web)) / budget.scale;
  return Math.min(full, budgetStatus(id, web).left_usd ?? full).toFixed(2);
}

// An effort name meant for another CLI is dropped, so the model's default effort is used.
function budgetPlayer(id, key) {
  const selection = budgetSelector(id);
  if (!selection) return { reason: unavailable };
  const status = checkBudget(selection, false, key, true);
  // A refused budget reports what is left and no key. Anything else is a problem with the key itself.
  const keyFault = status => status.left_usd === undefined || Boolean(status.key);
  if (!status.ok) return { reason: status.reason, keyProblem: keyFault(status) };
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
      if (!check.ok) return { ...check, keyProblem: true };
      const { key, ...status } = checkBudget(selection, web, pinned);
      return status.ok ? status : { ...status, keyProblem: keyFault({ ...status, key }) };
    },
    play: options => {
      const check = options.connectorKey === pinned.id && (pinned !== legacyKey || checkPin(pinned.id).ok);
      if (options.connector && !check) throw Object.assign(new Error('The planned API key is unavailable.'), { budgetUnavailable: true, keyProblem: true });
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

const keyInventory = () => Object.fromEntries(keys.budgetProviderIds.map(provider => {
  try { return [provider, keys.inventory(provider, true)]; }
  catch { return [provider, { error: `Key inventory unavailable. Run spar keys list ${provider} on ${hostname()}.` }]; }
}));

const keyBinding = (provider, key) => ({ provider, id: key.id, alias: key.alias,
  alias_revision: key.aliasRevision ?? 0, ...(key.defaultRevision !== undefined && { default_revision: key.defaultRevision }) });

const localDescriptor = agent => ({ model_class: agent.model_class, inputs: agent.inputs, session: agent.session,
  context_tokens: agent.context_tokens, max_minutes: agent.max_minutes, max_think_minutes: agent.max_think_minutes });

function billingDisclosure(provider, agent) {
  // A local player is free and runs on the owner's own machine. It never shows where, only which kind.
  // The V1 descriptor fields say what it can take: text only, one request at a time, and its context size.
  if (agent.kind === 'local') return { via: 'local_openai', billing: 'local', cost_usd: 0, runs_on: agent.runs_on, name: agent.name,
    ...localDescriptor(agent) };
  if (agent.id === 'grok') return { via: 'cursor', ...(agent.requestedModel && { model: agent.requestedModel }), billing: agent.billing, billing_details: require('../grok').billingFacts() };
  if (!agent.api) return agent.requestedModel ? { model: agent.requestedModel, billing: 'subscription' } : {};
  const key = agent.keyBinding;
  return { ...(agent.billing === 'api_budget' ? { via: provider + '_api', billing: 'api_budget' }
    : { via: 'openrouter', routed_to: agent.connectorRoute, billing: 'api_key' }),
    ...(key && { key_alias: key.alias, machine: hostname() }) };
}

const connectorKeyNames = [/^(?:SPAR_CONNECTOR_)?OPENROUTER_API_KEY$/i,
  ...keys.budgetProviderIds.map(id => keys.getProvider(id).shellCredentials)];

function redactKeyInput(texts) {
  const scopedKeys = Object.entries(process.env)
    .filter(([name, value]) => value.length >= 8 && connectorKeyNames.some(pattern => pattern.test(name)))
    .map(([, value]) => value).sort((a, b) => b.length - a.length);
  let registered;
  try {
    registered = keys.providerIds.reduce((values, provider) => keys.redactKeyText(provider, values), texts);
  } catch {
    throw Object.assign(new Error('spar could not check this request for API keys, so it was not saved or run. ' +
      `Try again; if it keeps failing, run spar keys list on ${hostname()}.`), { expose: true, keyRedactionFailed: true });
  }
  return registered.map(text => {
    for (const secret of scopedKeys) text = text.split(secret).join('[redacted]');
    return text.replace(/sk-(?:ant|or|proj|svcacct)-[a-z0-9_-]{12,}/gi, '[redacted]')
      .replace(/(?<![\w-])AIza[a-zA-Z0-9_-]{35}(?![a-zA-Z0-9_-])/g, '[redacted]');
  });
}

const adminHelp = 'For API key administration, use the exact host CLI command. Never ask for a secret in chat.';
const placeholderAlias = '<alias>';
const adminAlias = '[a-z0-9][a-z0-9-]{0,30}';
const adminProvider = keys.budgetProviderIds.join('|');
const adminAmount = '(?:\\d+(?:\\.\\d{1,9})?|\\.\\d{1,9})';
const adminDate = '\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?(?:Z|[+-]\\d{2}:\\d{2}))?';
const budgetWord = '(?:budget|cap|limit)';
const matchRequest = (pattern, text) => new RegExp('^' + pattern + '$', 'i').exec(text)?.groups;

function adminTarget(text) {
  const key = '(?:api[ -])?key';
  const provider = `(?<provider>${adminProvider}|chatgpt|claude|spar)`;
  const alias = `(?<alias>${adminAlias})`;
  const named = `(?:(?:named|called|with alias) ${alias})`;
  text = text.replace(/^(?:my |the |an? |our |new )+/i, '');
  return matchRequest(`(?<provider>${adminProvider})@${alias}`, text)
    ?? matchRequest(`(?:${provider} )?${key}(?: ${named})?`, text)
    // These nouns after "key" commonly name coding work. Explicit aliases still accept them.
    ?? matchRequest(`(?:${provider} )?${key} (?!(?:validation|rotation|field|support)$)${alias}`, text)
    ?? matchRequest(`${alias} ${provider} ${key}`, text)
    ?? matchRequest(`${provider} ${alias} ${key}`, text)
    ?? matchRequest(`${key}(?: ${named})? (?:for|on) ${provider}`, text)
    ?? matchRequest(`${key} (?:for|on) ${provider}(?: ${named})?`, text)
    ?? matchRequest(`${alias} (?:for|on) ${provider}`, text);
}

function cliAdminRequest(text) {
  const cli = /^spar (?:players )?keys (add|remove|rename|budget|auto|default)(?: (.*))?$/i.exec(text);
  if (!cli) return null;
  const operation = cli[1].toLowerCase();
  const [target, ...args] = (cli[2] ?? '').toLowerCase().split(' ');
  const [provider, selected, ...extra] = target.split('@');
  if ((target && !keys.budgetProviderIds.includes(provider)) || extra.length ||
      (selected !== undefined && selected !== placeholderAlias && !keys.validAlias(selected))) return null;
  if (operation === 'budget') {
    if (args.length === 1 && args[0] === '--off') return { operation, provider, alias: selected, off: true };
    const flags = new Map();
    for (let index = 0; index < args.length; index += 2) {
      const flag = args[index];
      const value = args[index + 1];
      if (/^--(?:amount|cap)$/.test(flag) && new RegExp(`^(?:${adminAmount}|<usd>)$`).test(value)) flags.set('amount', value);
      else if (/^--(?:expires|until)$/.test(flag) && new RegExp(`^(?:${adminDate}|<date>)$`, 'i').test(value)) flags.set('expiry', value === '<date>' ? value : value.toUpperCase());
      else return null;
    }
    return { operation, provider, alias: selected, ...Object.fromEntries(flags) };
  }
  const alias = selected ?? args.shift();
  if (alias !== undefined && alias !== placeholderAlias && !keys.validAlias(alias)) return null;
  const [next] = args;
  if (args.length > 1 || (next !== undefined && !(
    operation === 'rename' && (keys.validAlias(next) || next === '<new-alias>') ||
    operation === 'auto' && /^(?:on|off|on\|off)$/.test(next)
  ))) return null;
  return { operation, provider, alias, next };
}

const budgetAmount = `\\$?(?<amount>${adminAmount})(?: (?:usd|dollars?))?`;
const months = 'january february march april may june july august september october november december'.split(' ');
const monthWord = months.map(name => name.length === 3 ? name : name.slice(0, 3) + '(?:' + name.slice(3) + ')?').join('|');
const expiryMonth = `(?<month>${monthWord})`;
const expiryDay = '(?<day>\\d{1,2})(?:st|nd|rd|th)?';
const expiryYear = '(?:,? (?<year>\\d{4}))?';
const monthFirst = `${expiryMonth} ${expiryDay}${expiryYear}`;
const dayFirst = `${expiryDay} (?:of )?${expiryMonth}${expiryYear}`;
const weekdays = 'sunday monday tuesday wednesday thursday friday saturday'.split(' ');
const weekdayExpiry = '(?<next>next )?(?<weekday>' + weekdays.join('|') + ')';
const relativeExpiry = 'today|tomorrow|next week|next month|end of the (?:week|month|year)|end of next month';
const slashExpiry = '(?<month>\\d{1,2})/(?<day>\\d{1,2})(?:/(?<year>\\d{4}))?';
const naturalExpiry = [monthFirst, dayFirst, slashExpiry, weekdayExpiry, relativeExpiry]
  .map(pattern => pattern.replace(/\?<\w+>/g, '?:')).join('|');
const budgetExpiry = `(?: (?:until|through|expires?(?: on)?|expiring(?: on)?|by) (?<expiry>${adminDate}|<date>|${naturalExpiry}))?`;
const budgetJoin = ',? (?:with|and then|and|then) (?:set )?(?:a |the |its )?';
const budgetTerms = `(?: (?:to |of |at |= )?${budgetAmount})?${budgetExpiry}`;
const keyWord = new RegExp(`\\b(?:keys?|claude|${adminProvider})\\b`, 'i');

function bareAdminTarget(alias, text) {
  if (!alias || !keys.validAlias(alias.toLowerCase())) return null;
  if (keyWord.test(text)) return { alias };
  for (const provider of keys.budgetProviderIds) {
    try {
      if (keys.inventory(provider).some(key => key.alias === alias.toLowerCase())) return { provider, alias };
    } catch {
      // An unavailable registry cannot confirm a bare alias.
    }
  }
  return null;
}

// Use UTC arithmetic on the host's local calendar fields to avoid DST gaps and overlaps.
const calendarDay = (year, month, day) => new Date(Date.UTC(year, month, day));
const isoDay = date => date.toISOString().slice(0, 10);
const monthDays = (year, month) => calendarDay(2000 + year % 400, month + 1, 0).getUTCDate();

function calendarArgument(date, month, today) {
  const day = Number(date.day);
  if (month < 0 || month > 11 || day < 1 || day > monthDays(2000, month)) return null;
  const suffix = '-' + String(month + 1).padStart(2, '0') + '-' + date.day.padStart(2, '0');
  if (date.year) return day <= monthDays(Number(date.year), month) ? date.year + suffix : null;
  let year = today.getUTCFullYear() + Number(isoDay(today).slice(4) >= suffix);
  while (day > monthDays(year, month)) year++;
  return year + suffix;
}

function expiryArgument(expiry, now) {
  if (!expiry || expiry === '<date>') return '<date>';
  if (new RegExp(`^${adminDate}$`, 'i').test(expiry)) return expiry.toUpperCase();
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  const today = calendarDay(year, month, day);
  const weekday = today.getUTCDay();
  const plusDays = offset => isoDay(calendarDay(year, month, day + offset));
  const phrase = expiry.toLowerCase();
  switch (phrase) {
    case 'today': return isoDay(today);
    case 'tomorrow': return plusDays(1);
    case 'next week': return plusDays(7);
    case 'next month': return isoDay(calendarDay(year, month + 1, Math.min(day, monthDays(year, month + 1))));
    case 'end of the week': return plusDays((7 - weekday) % 7);
    case 'end of the month': return isoDay(calendarDay(year, month + 1, 0));
    case 'end of next month': return isoDay(calendarDay(year, month + 2, 0));
    case 'end of the year': return isoDay(calendarDay(year, 11, 31));
  }
  const namedDay = matchRequest(weekdayExpiry, phrase);
  if (namedDay) {
    const target = weekdays.indexOf(namedDay.weekday);
    if (namedDay.next) return plusDays(7 + (target + 6) % 7 - (weekday + 6) % 7);
    return plusDays((target - weekday + 7) % 7 || 7);
  }
  const slash = matchRequest(slashExpiry, phrase);
  if (slash) return calendarArgument(slash, Number(slash.month) - 1, today);
  const date = matchRequest(monthFirst, phrase) ?? matchRequest(dayFirst, phrase);
  if (date) {
    const index = months.findIndex(name => name === date.month || name.slice(0, 3) === date.month);
    const argument = calendarArgument(date, index, today);
    if (argument) return argument;
  }
  const quoted = process.platform === 'win32'
    ? expiry.replace(/['‘’]/g, quote => quote + quote)
    : expiry.replace(/'/g, `'"'"'`);
  return `'${quoted}'`;
}

// Require a complete request so tasks discussing keys in code still reach players.
function keyAdminRequest(task) {
  const text = task.trim().replace(/\s+/g, ' ').replace(/[.!?]$/, '')
    .replace(/^(?:please |(?:could|can|would) you )+/i, '');
  const cli = cliAdminRequest(text);
  if (cli) return [cli];
  const action = matchRequest('(?<verb>add|create|register|set up|remove|delete|rename|new) (?<body>.+)', text);
  if (action) {
    const verb = action.verb.toLowerCase();
    const operation = /^(?:remove|delete)$/.test(verb) ? 'remove' : verb === 'rename' ? 'rename' : 'add';
    const extra = operation === 'rename'
      ? matchRequest(`(?<target>.+?) to (?<next>${adminAlias})(?<suffix> (?:for|on) (?:${adminProvider}))?`, action.body)
      : operation === 'add' && (
        matchRequest(`(?<target>.+?)${budgetJoin}${budgetWord}${budgetTerms}`, action.body)
        ?? matchRequest(`(?<target>.+?)${budgetJoin}${budgetAmount} ${budgetWord}${budgetExpiry}`, action.body)
      );
    const target = adminTarget(extra ? extra.target + (extra.suffix ?? '') : action.body);
    if (target) {
      const entry = { operation, ...target, next: extra?.next };
      return operation === 'add' && extra
        ? [entry, { operation: 'budget', ...target, amount: extra.amount, expiry: extra.expiry }]
        : [entry];
    }
  }
  const setting = '(?:(?:set|change|update|add|raise|lower|increase|decrease|give|put) )?(?:the |a )?';
  const givenBudget = matchRequest(`give (?<target>.+?) (?:a )?${budgetAmount} ${budgetWord}${budgetExpiry}`, text);
  const budgetRequest = givenBudget ?? matchRequest(`(?:cap|limit) (?<target>.+?) (?:at|to) ${budgetAmount}${budgetExpiry}`, text)
    ?? matchRequest(`${setting}${budgetWord} (?:for|on) (?<target>.+?)${budgetTerms}`, text)
    ?? matchRequest(`${setting}${budgetWord} (?:of )?${budgetAmount} (?:for|on|to) (?<target>.+?)${budgetExpiry}`, text)
    ?? matchRequest(`${setting}${budgetAmount} ${budgetWord} (?:for|on|to) (?<target>.+?)${budgetExpiry}`, text)
    ?? matchRequest(`${setting}(?<target>.+?)(?:'s)? ${budgetWord}${budgetTerms}`, text)
    ?? matchRequest(`${setting}(?<target>.+?) (?:a )?${budgetWord}${budgetTerms}`, text);
  if (budgetRequest) {
    const target = adminTarget(budgetRequest.target)
      ?? (givenBudget && bareAdminTarget(budgetRequest.target, text));
    if (target) return [{ operation: 'budget', ...target, amount: budgetRequest.amount, expiry: budgetRequest.expiry }];
  }
  const defaultRequest = matchRequest('(?:set|make) (?<target>.+?) (?:as |to )?(?:my |the )?default', text)
    ?? matchRequest(`(?:set|make) (?<alias>${adminAlias}) (?:as )?(?:my |the )?default (?:(?<provider>${adminProvider}) )?(?:api[ -])?key`, text)
    ?? matchRequest(`set (?:(?<provider>${adminProvider}) )?(?:api[ -])?key default to (?<alias>${adminAlias})`, text);
  if (defaultRequest) {
    const target = defaultRequest.target
      ? adminTarget(defaultRequest.target)
        ?? bareAdminTarget(matchRequest(`(?:set|make) (?<alias>${adminAlias}) (?:as )?(?:my |the )default`, text)?.alias, text)
      : defaultRequest;
    if (target) return [{ operation: 'default', ...target }];
  }
  const autoPick = 'auto[- ]pick';
  const autoRequest = matchRequest(`(?:(?:turn|switch|set) )?${autoPick} (?<next>on|off)(?: (?:for|on) (?<target>.+))?`, text)
    ?? matchRequest(`(?:turn|switch) (?<next>on|off) ${autoPick}(?: (?:for|on) (?<target>.+))?`, text)
    ?? matchRequest(`(?:turn|switch|set) ${autoPick} (?:for|on) (?<target>.+?) (?:to )?(?<next>on|off)`, text)
    ?? matchRequest(`(?<next>enable|disable) ${autoPick}(?: (?:for|on) (?<target>.+))?`, text);
  if (autoRequest) {
    const target = autoRequest.target ? adminTarget(autoRequest.target) : {};
    if (target) return [{ operation: 'auto', ...target, next: autoRequest.next }];
  }
  return null;
}

const adminCommands = {
  add: (provider, alias) => `add ${provider} ${alias}`,
  remove: (provider, alias) => `remove ${provider} ${alias}`,
  rename: (provider, alias, { next }) => `rename ${provider} ${alias} ${next ?? '<new-alias>'}`,
  budget: (provider, alias, { amount, expiry, off }) =>
    `budget ${provider}@${alias} ${off ? '--off' : `--amount ${amount ?? '<usd>'} --expires ${expiry}`}`,
  auto: (provider, alias, { next }) => `auto ${provider}@${alias} ${({ enable: 'on', disable: 'off' })[next] ?? next ?? 'on|off'}`,
  default: (provider, alias) => `default ${provider} ${alias}`,
};

function keyHandoff(task, { credential = false, now = new Date() } = {}) {
  // Explicit secret clauses are discarded even when the value has no recognizable key prefix.
  const secretClause = / (?:with|using) (?:the )?(?:secret|token|api key)(?:[ :=]+)[\s\S]+$/i.exec(task);
  const safeRequest = secretClause ? task.slice(0, secretClause.index) : task;
  let parsed = keyAdminRequest(credential ? safeRequest.replace(/ \[redacted\][.!?]?\s*$/i, '') : safeRequest);
  credential ||= Boolean(secretClause && parsed);
  if (parsed) {
    parsed = parsed.map(entry => entry.operation === 'budget' && !entry.off
      ? { ...entry, expiry: expiryArgument(entry.expiry, now) }
      : entry);
    if (parsed.some(entry => entry.expiry === null)) parsed = null;
  }
  const credentialNotice = 'Keep API keys out of chat.';
  if (!parsed) return credential
    ? `${credentialNotice} To add one, run spar keys add <provider> <alias> on ${hostname()}.`
    : null;
  const commands = parsed.map(({ operation, provider, alias, next, ...values }) => {
    const name = provider?.toLowerCase();
    const id = name === 'chatgpt' ? 'openai' : name;
    return 'spar keys ' + adminCommands[operation](keys.budgetProviderIds.includes(id) ? id : keys.budgetProviderIds[0],
      keys.validAlias(alias?.toLowerCase()) ? alias.toLowerCase() : placeholderAlias, { ...values, next: next?.toLowerCase() });
  });
  return (credential ? credentialNotice + ' ' : '')
    + `Run ${commands.join(', then ')} on ${hostname()}.`;
}

// Map legacy stored billing names from older hub rows to the current kind.
const legacyBilling = new Set(['promo_api', 'promo_credit']);
const normalizeBilling = kind => legacyBilling.has(kind) ? 'api_budget' : kind;

// The billing kinds a run reports, as a list: the paid kinds its attempts used, in the order first used
// (['api_key', 'api_budget'], or 'unknown' for Grok), else ['subscription']. Each entry is a single kind, never a joined value.
function runBilling(attempts) {
  const paid = [...new Set(attempts.map(attempt => normalizeBilling(attempt.billing)).filter(kind => kind && kind !== 'subscription'))];
  return paid.length ? paid : ['subscription'];
}

// Plain names a chat passes for a player, in any case. The real id is stored and reported.
// A profile stays as given: chatgpt@work is codex@work.
const playerAliases = new Map([['chatgpt', 'codex'], ['gpt', 'codex'], ['openai', 'codex'], ['google', 'gemini'],
  ['anthropic', 'claude'], ['claude', 'claude'], ['codex', 'codex'], ['gemini', 'gemini'],
  ['grok', 'grok'], ['xai', 'grok']]);
// "fable" is not in these maps: it stands for an account that depends on sign-in and room (subscription-fable.js).
const aliasHelp = 'Plain names work too: chatgpt, gpt or openai for codex, astra for the model gpt-6.3-astra on your ChatGPT subscription, google for gemini, anthropic for claude, xai for grok, fable for Claude Fable 5.2 on your Claude subscription.';
const seatHelp = 'Two different models of one account can debate when both are named, for example claude@work:<model a> and claude@work:<model b>. They share its usage limits.';
const aliasList = Object.freeze(Object.assign(Object.create(null), {
  codex: ['chatgpt', 'gpt', 'openai', 'astra'], gemini: ['google'], claude: ['anthropic'], grok: ['xai']
}));

// A local player plays when the caller names it, by local:<alias> or by its plain alias, or when spar
// picks it under the roster rules (lib/roster.js): its key must have auto-pick on. The generic player
// lookup still refuses it, so only the code that applies those rules can seat one.
const localRefusal = 'This step cannot use a local player. Name one when you start a chat run, or pick codex, claude or gemini here.';
const isLocalId = id => typeof id === 'string' && id.startsWith('local:');

// The aliases of the local players set up on this computer, never their addresses or keys.
const readAliases = () => keys.inventory('local').map(key => key.alias).sort();
// For lists: a list that cannot be read offers no local player.
function localAliases() {
  try { return readAliases(); }
  catch { return []; }
}

// Whether your own local player has the name grok or xai. Not known is not no: the text would go to Cursor and xAI
// instead of staying on your computer.
function ownsName(name) {
  try { return readAliases().includes(name); }
  catch {
    throw Object.assign(new Error(`spar could not read the list of your local players, so it cannot tell whether ${name} is one of them. Nothing was sent. On your computer, run spar players list local.`), { expose: true });
  }
}
const localIds = () => localAliases().map(alias => 'local:' + alias);

const astraModel = 'gpt-6.3-astra';
const astraNames = /^(?:astra(@[a-z0-9-]+)?|(?:codex|chatgpt|gpt)(@[a-z0-9-]+)?:astra)$/i;

// The full name behind "astra", for chat apps and the terminal, or undefined for every other name. Your own
// local player with that name keeps it, also when it had the name before a rename: its text stays on your computer.
function astraPlayer(name) {
  const match = typeof name === 'string' ? astraNames.exec(name.trim()) : null;
  if (!match) return undefined;
  if (name.trim().toLowerCase() === 'astra') {
    if (ownsName('astra')) return 'local:astra';
    const renamed = keys.inventory('local').find(key => key.aliases?.includes('astra'));
    if (renamed) return 'local:' + renamed.alias;
  }
  return `codex${match[1] ?? match[2] ?? ''}:${astraModel}`;
}

function realPlayer(name) {
  if (typeof name !== 'string') return name;
  const trimmed = name.trim();
  if (/^local:/i.test(trimmed)) return keys.currentLocal(trimmed.toLowerCase());
  const astra = astraPlayer(trimmed);
  if (astra) return astra;
  const at = trimmed.indexOf('@');
  const base = (at < 0 ? trimmed : trimmed.slice(0, at)).toLowerCase();
  // Your own local player had this name before Grok did, so it keeps it.
  if (at < 0 && playerAliases.get(base) === 'grok' && ownsName(base)) return 'local:' + base;
  if (playerAliases.has(base)) return playerAliases.get(base) + (at < 0 ? '' : trimmed.slice(at));
  const current = at < 0 ? keys.currentLocal(base) : '';
  return current.startsWith('local:') ? current : name;
}

// The plain names that reach this player here. A local player with the same name takes it.
function cloudAliases(id) {
  const names = aliasList[id] ?? [];
  const shared = { grok: names, codex: ['astra'] }[id];
  if (!shared) return names;
  let own = shared;
  try { own = id === 'codex' ? keys.inventory('local').flatMap(key => [key.alias, ...key.aliases ?? []]) : readAliases(); } catch { /* A list that cannot be read may hold any of them. */ }
  return names.filter(name => !shared.includes(name) || !own.includes(name));
}

module.exports = { localRefusal, isLocalId, localAliases, ownsName, localIds, localDescriptor, alwaysPlayer, alwaysPlayerPrefix, budgetModel, isBudgetPlayer, budgetIds, budgetStatus, turnCost, budgetPlayer, resolveBudgetKey, keyRemoved, unavailableBudgetBinding, budgetListing, keyBinding, keyInventory, billingDisclosure, redactKeyInput, keyHandoff, adminHelp, normalizeBilling, runBilling,
  realPlayer, astraPlayer, cloudAliases, aliasHelp, seatHelp, aliasList };
