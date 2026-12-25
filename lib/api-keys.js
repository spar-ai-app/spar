'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const budget = require('./anthropic-budget');
const secrets = require('./api-key-store');
const { getProvider, budgetProviderIds, providerIds } = require('./api-providers');

const aliasPattern = /^[a-z0-9][a-z0-9-]{0,30}$/;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const root = () => path.join(os.homedir(), '.spar', 'api-keys');

function selectorProvider(id) {
  if (typeof id === 'string' && id.includes(':')) return getProvider(id.split(':', 1)[0]);
}

function applyKeyOverride(id, overrides) {
  const selection = parseSelector(id);
  const alias = selection && getProvider(selection.provider) && overrides.get(selection.provider);
  return alias && selection.alias === undefined ? id + '@' + alias : id;
}

function validAlias(alias) {
  return typeof alias === 'string' && aliasPattern.test(alias);
}

function parseSelector(selector) {
  if (typeof selector !== 'string') return null;
  const colon = selector.indexOf(':');
  const at = selector.lastIndexOf('@');
  const provider = selector.slice(0, colon);
  const model = selector.slice(colon + 1, at > colon ? at : undefined);
  const alias = at > colon ? selector.slice(at + 1) : undefined;
  if (colon < 1 || !/^[a-z][a-z0-9-]*$/.test(provider) || !/^[^\s,]+$/.test(model) ||
      (alias !== undefined && !validAlias(alias))) return null;
  if (provider === 'local' && (alias !== undefined || !validAlias(model))) return null;
  return { provider, model, alias };
}

function checkProvider(provider) {
  const config = getProvider(provider);
  if (!config) throw new Error('Use ' + orList(providerIds) + ' as the API key provider.');
  return config;
}

const needsMigration = Symbol('needs legacy migration');

function transaction(provider, action, options) {
  const result = transactionOnce(provider, action, options);
  return result === needsMigration ? transactionOnce(provider, action) : result;
}

function transactionOnce(provider, action, { readOnly = false } = {}) {
  const { legacy, label } = checkProvider(provider);
  const dir = root();
  const file = path.join(dir, 'registry.json');
  try {
    if (process.platform !== 'win32') secrets.directory(path.dirname(dir), true, true);
    else {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      if (!fs.lstatSync(path.dirname(dir)).isDirectory()) throw new Error('Invalid storage directory.');
    }
    secrets.directory(dir, true);
    // Atomic publication gives Windows read-only callers a complete snapshot without taking the lock,
    // so the lock file does not change the directory's ACL cache stamp on every call. A snapshot never
    // migrates a legacy key: when one is waiting, the read is redone under the lock below.
    const snapshot = readOnly && process.platform === 'win32';
    const lock = snapshot ? null : budget.lockSync({ dir, lock: path.join(dir, 'registry.lock'), windows: true });
    let published = false;
    try {
      let registry;
      try { registry = JSON.parse(budget.readPrivate(file, true)); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        registry = {};
      }
      const group = registry[provider] ??= { keys: [], default: null };
      const revision = value => value === undefined || (Number.isSafeInteger(value) && value >= 0);
      if (!revision(group.defaultRevision)) throw new Error('Invalid default revision.');
      const ids = new Set();
      const aliases = new Set();
      for (const entry of group.keys) {
        if (typeof entry.id !== 'string' || !idPattern.test(entry.id) || ids.has(entry.id) || !validAlias(entry.alias) ||
            typeof entry.auto !== 'boolean' || !revision(entry.aliasRevision) || (entry.removed && entry.removed !== 'pending' && entry.removed !== 'deleted') ||
            (!entry.removed && aliases.has(entry.alias))) throw new Error('Invalid registry.');
        const validLegacy = legacy && entry.secretRef === legacy.ref && entry.ledgerDir === 'legacy';
        const validNew = ['file', 'keychain', 'dpapi'].includes(entry.secretRef) &&
          entry.ledgerDir === `${provider}/${entry.id}`;
        if (!validLegacy && !validNew) throw new Error('Invalid registry.');
        if (provider === 'local') {
          checkLocal(entry);
          if (entry.aliases !== undefined && !(Array.isArray(entry.aliases) && entry.aliases.every(validAlias))) {
            throw new Error('Invalid registry.');
          }
        }
        ids.add(entry.id);
        if (!entry.removed) aliases.add(entry.alias);
      }
      if (group.default !== null && !group.keys.some(key => key.id === group.default && !key.removed)) {
        throw new Error('Invalid default.');
      }
      function save() {
        const staged = path.join(lock, 'registry.json');
        const fd = fs.openSync(staged, 'wx', 0o600);
        try {
          try {
            if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
            fs.writeFileSync(fd, JSON.stringify(registry) + '\n');
            fs.fsyncSync(fd);
          } finally { fs.closeSync(fd); }
          fs.renameSync(staged, file);
          published = true;
        } catch (error) {
          try { fs.unlinkSync(staged); } catch { /* Lock cleanup also removes staged files. */ }
          throw error;
        }
        if (process.platform !== 'win32') {
          try {
            const parent = fs.openSync(dir, 'r');
            try { fs.fsyncSync(parent); }
            finally { fs.closeSync(parent); }
          } catch {
            process.stderr.write(`Warning: ${label} key registry saved, but durability could not be confirmed.\n`);
          }
        }
      }
      if (snapshot && !group.keys.length && legacy?.exists()) return needsMigration;
      if (!snapshot && !group.keys.length && legacy?.exists()) {
        const key = { id: randomUUID(), alias: 'default', auto: true, secretRef: legacy.ref, ledgerDir: 'legacy' };
        group.keys.push(key);
        group.default = key.id;
        save();
      }
      return action(group, snapshot ? undefined : save);
    } finally {
      try { if (lock) budget.unlock(lock); }
      catch (error) {
        if (!published) throw error;
        process.stderr.write(`Warning: ${label} key registry saved, but its lock could not be cleared.\n`);
      }
    }
  } catch (error) {
    if (error.apiKeyUserError) throw error;
    throw new Error(`${label} key storage is unavailable: ${String(error?.message || 'unknown cause').slice(0, 300)} Check access and run spar keys list.`);
  }
}

function userError(message) {
  return Object.assign(new Error(message), { apiKeyUserError: true, budgetUnavailable: true, keyProblem: true });
}

function checkLocal(key) {
  try { require('./local-player').validate(key); }
  catch (error) { throw userError(error.message); }
}

function checkNewLocal(alias) {
  try { require('./local-player').newAlias(alias); }
  catch (error) { throw userError(error.message); }
}

function requireBudget(provider) {
  if (provider === 'local') throw userError('Local players cost $0 and do not use a budget.');
}

function ledger(provider, key) {
  requireBudget(provider);
  const command = `Run spar keys budget ${provider}@${key.alias} --amount <usd> --expires <date>.`;
  const { label, legacy } = checkProvider(provider);
  const identity = { provider, label, keyId: key.id, command };
  if (key.ledgerDir === 'legacy') return { ...legacy.paths(), ...identity };
  const dir = path.join(root(), key.ledgerDir);
  secrets.directory(root());
  secrets.directory(path.dirname(dir));
  secrets.directory(dir);
  return { ...identity, dir, file: path.join(dir, 'budget.json'), lock: path.join(dir, 'budget.lock'),
    log: path.join(dir, 'spend.log'), windows: true };
}

const secretStore = (provider, key) => secrets.store(provider, key, path.join(root(), key.ledgerDir));
const active = (group, alias) => group.keys.find(key => !key.removed && (alias === undefined ? key.id === group.default : key.alias === alias));
// A local player also answers to the names it had before a rename. A current name always wins.
const named = (group, alias) => active(group, alias) ??
  group.keys.find(key => !key.removed && key.aliases?.includes(alias));
// A name that moves to another player stops being an old name, so it can never fall back later.
function forgetOldName(group, alias) {
  for (const key of group.keys) if (key.aliases) key.aliases = key.aliases.filter(old => old !== alias);
}

// The id of a local player from its id or bare name, current or from before a rename.
// Anything else comes back unchanged.
function currentLocal(name) {
  const alias = typeof name === 'string' ? name.replace(/^local:/, '') : undefined;
  try {
    if (!validAlias(alias) || !fs.lstatSync(root(), { throwIfNoEntry: false })) return name;
    const key = transaction('local', group => named(group, alias), { readOnly: true });
    return key ? 'local:' + key.alias : name;
  } catch { return name; }
}

function unknown(provider, alias, group) {
  const { label } = checkProvider(provider);
  return userError(alias === undefined
    ? `No default ${label} key. Run spar players keys default ${provider} <alias>.`
    : `Unknown ${label} key alias. Valid aliases: ${group.keys.filter(key => !key.removed).map(key => key.alias).sort().join(', ') || 'none'}. Run spar players keys list ${provider}.`);
}

function keyHelp(provider) {
  return `Run spar keys add ${provider} <alias>, then spar keys budget ${provider}@<alias> --amount <usd> --expires <date>.`;
}

function resolve(provider, alias, { allowAutoOff = false } = {}) {
  return transaction(provider, group => {
    const key = provider === 'local' ? named(group, alias) : active(group, alias);
    if (!key) {
      if ((alias === undefined || provider === 'openai') && !group.keys.some(entry => !entry.removed)) {
        throw Object.assign(userError(`No ${checkProvider(provider).label} key is set up. ` + keyHelp(provider)),
          { noConfiguredKey: group.keys.length === 0 });
      }
      throw unknown(provider, alias, group);
    }
    if (alias === undefined && !key.auto && !allowAutoOff) {
      const name = `${provider}@${key.alias}`;
      throw userError(`Default key ${name} has auto-pick off. Run spar keys auto ${name} on or spar keys default ${provider} <alias> with an auto-on key.`);
    }
    return { ...key, ...(provider === 'local' && { maxMinutes: key.maxMinutes ?? 15 }), ...(alias === undefined && { defaultRevision: group.defaultRevision ?? 0 }) };
  }, { readOnly: true });
}

// Checking an unconfigured default must not create a registry or change legacy key discovery.
function resolveConfigured(provider, alias, options) {
  checkProvider(provider);
  if (alias === undefined && !fs.lstatSync(root(), { throwIfNoEntry: false })) return null;
  return resolve(provider, alias, options);
}

function withActive(provider, id, action, options) {
  const { label } = checkProvider(provider);
  return transaction(provider, group => {
    const key = group.keys.find(entry => entry.id === id && !entry.removed);
    if (!key) throw Object.assign(userError(`${label} key was removed. Run spar players keys list.`), { keyRemoved: true });
    // Preserve budget errors from the reservation callback.
    try { return action(key); }
    catch (error) { if (error.budgetUnavailable) error.apiKeyUserError = true; throw error; }
  }, options);
}

function read(provider, id, options) {
  return withActive(provider, id, key => {
    if (provider === 'local' && options?.endpoint && key.url !== options.endpoint) {
      throw userError('The local endpoint changed. Start a new match.');
    }
    return secretStore(provider, key).read();
  }, options);
}

function budgetPaths(provider, alias) {
  requireBudget(provider);
  const { legacy } = checkProvider(provider);
  const noRegistry = !fs.lstatSync(root(), { throwIfNoEntry: false });
  // Older installations could configure the legacy budget before adding their secret.
  if (legacy && alias === undefined && noRegistry && !legacy.exists()) return legacy.paths();
  return transaction(provider, group => {
    const key = active(group, alias);
    if (key) return ledger(provider, key);
    if (legacy && alias === undefined && !group.keys.length) return legacy.paths();
    throw unknown(provider, alias, group);
  });
}

function thinkMinutes(key) {
  return key.maxThinkMinutes ?? Math.max(2, Math.ceil((key.maxMinutes ?? 15) * 0.4));
}

function inventory(provider, includeAmounts = false) {
  const { legacy } = checkProvider(provider);
  if (!fs.lstatSync(root(), { throwIfNoEntry: false }) && !legacy?.exists()) return [];
  return transaction(provider, group => group.keys.filter(key => !key.removed).map(key => {
    if (provider === 'local') return { alias: key.alias, max_minutes: key.maxMinutes ?? 15,
      max_think_minutes: thinkMinutes(key), auto: key.auto, default: key.id === group.default, aliases: key.aliases ?? [] };
    const state = budget.availability(0, ledger(provider, key), includeAmounts);
    return { alias: key.alias, default: key.id === group.default, auto: key.auto,
      ...(includeAmounts && { cap_usd: state.cap_usd, spent_usd: state.spent_usd }),
      left_usd: state.left_usd, until: state.until };
  }), { readOnly: true });
}

// Redact known values in a batch without returning credentials from the registry.
function localRedactor() {
  if (!fs.lstatSync(root(), { throwIfNoEntry: false })) return text => text;
  const values = transaction('local', group => group.keys.filter(k => !k.removed).map(k => {
    const secret = secretStore('local', k).read().trim();
    if (!secrets.validSecret(secret)) throw userError('Check the stored local key.');
    return secret;
  }), { readOnly: true }).sort((a, b) => b.length - a.length);
  return (text, partial = false) => {
    for (const secret of values) text = text.split(secret).join('[redacted]');
    if (!partial) return text;
    // A key can span deltas. Hold any matching suffix until the next delta.
    let hold = 0;
    for (const secret of values) {
      for (let n = Math.min(secret.length - 1, text.length); n > hold; n--) {
        if (text.endsWith(secret.slice(0, n))) { hold = n; break; }
      }
    }
    return text.slice(0, text.length - hold);
  };
}

function redactKeyText(provider, texts) {
  if (provider === 'local') {
    const clean = localRedactor();
    return texts.map(text => clean(text));
  }
  const { legacy } = checkProvider(provider);
  if (!fs.lstatSync(root(), { throwIfNoEntry: false }) && !legacy?.exists()) return texts;
  return transaction(provider, group => {
    const secretsToRemove = [];
    for (const key of group.keys) {
      if (key.removed) continue;
      try {
        const secret = secretStore(provider, key).read().trim();
        if (secrets.validSecret(secret)) secretsToRemove.push(secret);
      } catch { /* Provider-shaped values are also redacted at the connector boundary. */ }
    }
    if (!secretsToRemove.length) return texts;
    secretsToRemove.sort((a, b) => b.length - a.length);
    const literal = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(secretsToRemove.map(literal).join('|'), 'g');
    return texts.map(text => text.replace(pattern, '[redacted]'));
  }, { readOnly: true });
}

function add(provider, alias, secret, options = {}) {
  const { label } = checkProvider(provider);
  if (!validAlias(alias) || !secrets.validSecret(secret)) throw userError(`Invalid ${label} key or alias.`);
  transaction(provider, (group, save) => {
    if (group.keys.some(key => key.alias === alias && key.removed !== 'deleted')) {
      throw userError(`That ${label} key alias already exists or is pending removal.`);
    }
    for (const key of group.keys.filter(key => key.removed !== 'deleted')) {
      let existing;
      try { existing = secretStore(provider, key).read().trim(); }
      catch { throw userError(`Could not check an existing ${label} key for duplicates. Check storage or remove the unavailable key.`); }
      if (existing === secret && provider === 'local' && key.url === options.url && key.model !== options.model) continue;
      if (existing === secret) throw userError(`That ${label} key is already registered.`);
    }
    const id = randomUUID();
    const first = group.default === null && !group.keys.some(entry => !entry.removed);
    const key = { id, alias, auto: first, secretRef: secrets.newRef(), ledgerDir: `${provider}/${id}` };
    if (provider === 'local') {
      const { url, model, displayName, contextTokens, auto } = options;
      // A local endpoint is never auto-picked unless the owner turns auto on.
      Object.assign(key, { url, model, displayName, contextTokens, maxMinutes: options.maxMinutes, maxThinkMinutes: options.maxThinkMinutes, auto: auto ?? false,
        inputs: { text: true, images: false }, maxSlots: 1 });
      // A name spar took later stays open to a local player that had it before, also after a removal.
      if (!group.keys.some(entry => entry.alias === alias)) checkNewLocal(alias);
      checkLocal(key);
      if ([alias, url, model, displayName].some(field => field.includes(secret))) {
        throw userError('Keep the local key out of endpoint details.');
      }
    }
    const dir = path.join(root(), key.ledgerDir);
    secrets.directory(path.dirname(dir), true);
    secrets.directory(dir, true);
    const store = secretStore(provider, key);
    try {
      store.write(secret);
      if (provider === 'local') forgetOldName(group, alias);
      if (first) group.default = id;
      group.keys.push(key);
      save();
    } catch (error) {
      try { store.remove(); fs.rmdirSync(dir); } catch { /* Report storage failure without OS output. */ }
      throw error;
    }
  });
}

function edit(action, provider, alias, value, expectedId) {
  const { label } = checkProvider(provider);
  return transaction(provider, (group, save) => {
    const key = action === 'remove'
      ? group.keys.find(entry => entry.id === expectedId && entry.removed !== 'deleted')
      : active(group, alias);
    if (!key || key.alias !== alias) throw unknown(provider, alias, group);
    if (provider === 'local' && ['set-url', 'rename'].includes(action) &&
        value.includes(secretStore(provider, key).read().trim())) throw userError('Keep the local key out of endpoint details.');
    if (provider === 'local' && ['set-minutes', 'set-think-minutes'].includes(action)) {
      if (action === 'set-minutes') key.maxMinutes = value;
      else key.maxThinkMinutes = value;
      checkLocal(key);
    } else if (provider === 'local' && action === 'set-limits') {
      if (value.contextTokens !== undefined) key.contextTokens = value.contextTokens;
      if (value.maxMinutes !== undefined) key.maxMinutes = value.maxMinutes;
      if (value.maxThinkMinutes !== undefined) key.maxThinkMinutes = value.maxThinkMinutes;
      checkLocal(key);
    } else if (action === 'set-url' && provider === 'local') {
      key.url = value;
      checkLocal(key);
    } else if (action === 'rename') {
      if (provider === 'local') {
        if (value !== key.alias) checkNewLocal(value);
        checkLocal({ ...key, alias: value });
      }
      if (!validAlias(value)) throw userError(`Invalid ${label} key alias.`);
      if (group.keys.some(entry => entry !== key && entry.alias === value && entry.removed !== 'deleted')) {
        throw userError(`That ${label} key alias already exists or is pending removal.`);
      }
      if (key.alias !== value) {
        if (provider === 'local') {
          forgetOldName(group, value);
          key.aliases = [...(key.aliases ?? []), key.alias];
        }
        key.alias = value;
        key.aliasRevision = (key.aliasRevision ?? 0) + 1;
      }
    } else if (action === 'default') {
      if (group.default !== key.id) {
        group.default = key.id;
        group.defaultRevision = (group.defaultRevision ?? 0) + 1;
      }
    } else if (action === 'auto') {
      if (!['on', 'off'].includes(value)) throw userError('Use on or off for auto-pick.');
      key.auto = value === 'on';
    } else {
      if (group.default === key.id) {
        group.default = null;
        group.defaultRevision = (group.defaultRevision ?? 0) + 1;
      }
      key.removed = 'pending';
      save();
      try { secretStore(provider, key).remove(); }
      catch { throw userError(`Could not delete the ${label} key secret. Run the same remove command to retry.`); }
      key.removed = 'deleted';
    }
    save();
  });
}

function removalTarget(provider, alias) {
  return transaction(provider, group => {
    const key = active(group, alias) ?? group.keys.find(entry => entry.alias === alias && entry.removed === 'pending');
    if (!key) throw unknown(provider, alias, group);
    return key.id;
  });
}

// 'a', 'a or b', 'a, b or c'.
function orList(items) {
  return items.length > 1 ? items.slice(0, -1).join(', ') + ' or ' + items.at(-1) : items.join('');
}

module.exports = { currentLocal, thinkMinutes, localRedactor, orList, add, applyKeyOverride, budgetPaths, checkProvider, edit, getProvider, inventory, keyHelp, ledger, redactKeyText,
  parseSelector, budgetProviderIds, providerIds, read, removalTarget, resolve, resolveConfigured, selectorProvider, validAlias, withActive };
