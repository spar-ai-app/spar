'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const budget = require('./anthropic-budget');
const secrets = require('./api-key-store');

const aliasPattern = /^[a-z0-9][a-z0-9-]{0,30}$/;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const providers = Object.freeze({
  anthropic: Object.freeze({
    label: 'Claude API',
    shellCredentials: /^ANTHROPIC_(?:API_KEY|AUTH_TOKEN)$/i,
    legacy: {
      ref: secrets.legacyRef, exists: secrets.legacyExists, paths: budget.legacyPaths,
    },
    get player() { return require('./anthropic'); },
  }),
});
const providerIds = Object.freeze(Object.keys(providers));
const root = () => path.join(os.homedir(), '.spar', 'api-keys');

function getProvider(id) {
  return Object.hasOwn(providers, id) ? providers[id] : undefined;
}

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
  return { provider, model, alias };
}

function checkProvider(provider) {
  const config = getProvider(provider);
  if (!config) throw new Error('Use ' + providerIds.join(' or ') + ' as the API key provider.');
  return config;
}

function transaction(provider, action) {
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
    const lock = budget.lockSync({ dir, lock: path.join(dir, 'registry.lock'), windows: true });
    let published = false;
    try {
      let registry;
      try { registry = JSON.parse(budget.readPrivate(file, true)); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        registry = {};
      }
      const group = registry[provider] ??= { keys: [], default: null };
      const ids = new Set();
      const aliases = new Set();
      for (const entry of group.keys) {
        if (typeof entry.id !== 'string' || !idPattern.test(entry.id) || ids.has(entry.id) || !validAlias(entry.alias) ||
            typeof entry.auto !== 'boolean' || (entry.removed && entry.removed !== 'pending' && entry.removed !== 'deleted') ||
            (!entry.removed && aliases.has(entry.alias))) throw new Error('Invalid registry.');
        const validLegacy = legacy && entry.secretRef === legacy.ref && entry.ledgerDir === 'legacy';
        const validNew = ['file', 'keychain', 'dpapi'].includes(entry.secretRef) &&
          entry.ledgerDir === `${provider}/${entry.id}`;
        if (!validLegacy && !validNew) throw new Error('Invalid registry.');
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
      if (!group.keys.length && legacy?.exists()) {
        const key = { id: randomUUID(), alias: 'default', auto: true, secretRef: legacy.ref, ledgerDir: 'legacy' };
        group.keys.push(key);
        group.default = key.id;
        save();
      }
      return action(group, save);
    } finally {
      try { budget.unlock(lock); }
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
  return Object.assign(new Error(message), { apiKeyUserError: true, budgetUnavailable: true });
}

function ledger(provider, key) {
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
function unknown(provider, alias) {
  const { label } = checkProvider(provider);
  return userError(alias === undefined
    ? `No default ${label} key. Run spar players keys default ${provider} <alias>.`
    : `Unknown ${label} key alias. Run spar players keys list ${provider}.`);
}

function keyHelp(provider) {
  return `Run spar keys add ${provider} <alias>, then spar keys budget ${provider}@<alias> --amount <usd> --expires <date>.`;
}

function resolve(provider, alias) {
  return transaction(provider, group => {
    const key = active(group, alias);
    if (!key) {
      if (alias === undefined && !group.keys.some(entry => !entry.removed)) {
        throw userError(`No ${checkProvider(provider).label} key is set up. ` + keyHelp(provider));
      }
      throw unknown(provider, alias);
    }
    if (alias === undefined && !key.auto) {
      const name = `${provider}@${key.alias}`;
      throw userError(`Default key ${name} has auto-pick off. Run spar keys auto ${name} on or spar keys default ${provider} <alias> with an auto-on key.`);
    }
    return key;
  });
}

// Before migration, connector availability can inspect the legacy budget without creating a registry.
function resolveConfigured(provider, alias) {
  if (checkProvider(provider).legacy && alias === undefined && !fs.lstatSync(root(), { throwIfNoEntry: false })) return null;
  return resolve(provider, alias);
}

function withActive(provider, id, action) {
  const { label } = checkProvider(provider);
  return transaction(provider, group => {
    const key = group.keys.find(entry => entry.id === id && !entry.removed);
    if (!key) throw userError(`${label} key was removed. Run spar players keys list.`);
    // Preserve budget errors from the reservation callback.
    try { return action(key); }
    catch (error) { if (error.budgetUnavailable) error.apiKeyUserError = true; throw error; }
  });
}

function read(provider, id) {
  return withActive(provider, id, key => secretStore(provider, key).read());
}

function budgetPaths(provider, alias) {
  const { legacy } = checkProvider(provider);
  const noRegistry = !fs.lstatSync(root(), { throwIfNoEntry: false });
  // Older installations could configure the legacy budget before adding their secret.
  if (legacy && alias === undefined && noRegistry && !legacy.exists()) return legacy.paths();
  return transaction(provider, group => {
    const key = active(group, alias);
    if (key) return ledger(provider, key);
    if (legacy && alias === undefined && !group.keys.length) return legacy.paths();
    throw unknown(provider, alias);
  });
}

function inventory(provider) {
  const { legacy } = checkProvider(provider);
  if (!fs.lstatSync(root(), { throwIfNoEntry: false }) && !legacy?.exists()) return [];
  return transaction(provider, group => group.keys.filter(key => !key.removed).map(key => {
    const state = budget.availability(0, ledger(provider, key));
    return { alias: key.alias, default: key.id === group.default, auto: key.auto,
      left_usd: state.left_usd, until: state.until };
  }));
}

function add(provider, alias, secret) {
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
      if (existing === secret) throw userError(`That ${label} key is already registered.`);
    }
    const id = randomUUID();
    const first = group.default === null && !group.keys.some(entry => !entry.removed);
    const key = { id, alias, auto: first, secretRef: secrets.newRef(), ledgerDir: `${provider}/${id}` };
    const dir = path.join(root(), key.ledgerDir);
    secrets.directory(path.dirname(dir), true);
    secrets.directory(dir, true);
    const store = secretStore(provider, key);
    try {
      store.write(secret);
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
    if (!key || key.alias !== alias) throw unknown(provider, alias);
    if (action === 'rename') {
      if (!validAlias(value)) throw userError(`Invalid ${label} key alias.`);
      if (group.keys.some(entry => entry !== key && entry.alias === value && entry.removed !== 'deleted')) {
        throw userError(`That ${label} key alias already exists or is pending removal.`);
      }
      key.alias = value;
    } else if (action === 'default') {
      group.default = key.id;
    } else if (action === 'auto') {
      if (!['on', 'off'].includes(value)) throw userError('Use on or off for auto-pick.');
      key.auto = value === 'on';
    } else {
      if (group.default === key.id) group.default = null;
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
    if (!key) throw unknown(provider, alias);
    return key.id;
  });
}

module.exports = { add, applyKeyOverride, budgetPaths, checkProvider, edit, getProvider, inventory, keyHelp, ledger,
  parseSelector, providerIds, read, removalTarget, resolve, resolveConfigured, selectorProvider, validAlias, withActive };
