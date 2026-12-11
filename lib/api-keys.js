'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const budget = require('./anthropic-budget');
const secrets = require('./api-key-store');

const aliasPattern = /^[a-z0-9][a-z0-9-]{0,30}$/;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const legacySources = { anthropic: { ref: secrets.legacyRef, exists: secrets.legacyExists } };
const root = () => path.join(budget.legacyPaths().dir, 'api-keys');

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
  if (!Object.hasOwn(legacySources, provider)) throw new Error('Use anthropic as the API key provider.');
}

function transaction(provider, action) {
  checkProvider(provider);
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
        const validLegacy = entry.secretRef === legacySources[provider].ref && entry.ledgerDir === 'legacy';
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
            process.stderr.write('Warning: Claude API key registry saved, but durability could not be confirmed.\n');
          }
        }
      }
      if (!group.keys.length && legacySources[provider].exists()) {
        const key = { id: randomUUID(), alias: 'default', auto: true, secretRef: legacySources[provider].ref, ledgerDir: 'legacy' };
        group.keys.push(key);
        group.default = key.id;
        save();
      }
      return action(group, save);
    } finally {
      try { budget.unlock(lock); }
      catch (error) {
        if (!published) throw error;
        process.stderr.write('Warning: Claude API key registry saved, but its lock could not be cleared.\n');
      }
    }
  } catch (error) {
    if (error.apiKeyUserError) throw error;
    throw new Error('Claude API key storage is unavailable. Check access and run spar players keys list.');
  }
}

function userError(message) {
  return Object.assign(new Error(message), { apiKeyUserError: true, budgetUnavailable: true });
}

function ledger(provider, key) {
  const command = `Run spar players budget ${provider}@${key.alias} --amount <usd> --expires <date>.`;
  const identity = { provider, keyId: key.id, command };
  if (key.ledgerDir === 'legacy') return { ...budget.legacyPaths(), ...identity };
  const dir = path.join(root(), key.ledgerDir);
  secrets.directory(root());
  secrets.directory(path.dirname(dir));
  secrets.directory(dir);
  return { ...identity, dir, file: path.join(dir, 'budget.json'), lock: path.join(dir, 'budget.lock'),
    log: path.join(dir, 'spend.log'), windows: true };
}

const secretStore = (provider, key) => secrets.store(provider, key, path.join(root(), key.ledgerDir));
const active = (group, alias) => group.keys.find(key => !key.removed && (alias === undefined ? key.id === group.default : key.alias === alias));
const unknown = (provider, alias) => userError(alias === undefined
  ? `No default Claude API key. Run spar players keys default ${provider} <alias>.`
  : `Unknown Claude API key alias. Run spar players keys list ${provider}.`);

function resolve(provider, alias) {
  return transaction(provider, group => {
    const key = active(group, alias);
    if (!key) throw unknown(provider, alias);
    return key;
  });
}

// Match 1 connector turns keep their original legacy billing source.
function resolveLegacy(provider) {
  return transaction(provider, group => {
    const key = group.keys.find(entry => entry.ledgerDir === 'legacy' && !entry.removed);
    if (!key) throw userError('No legacy Claude API key is available.');
    return key;
  });
}

function withActive(provider, id, action) {
  return transaction(provider, group => {
    const key = group.keys.find(entry => entry.id === id && !entry.removed);
    if (!key) throw userError('Claude API key was removed. Run spar players keys list.');
    // Preserve budget errors from the reservation callback.
    try { return action(key); }
    catch (error) { if (error.budgetUnavailable) error.apiKeyUserError = true; throw error; }
  });
}

function read(provider, id) {
  return withActive(provider, id, key => secretStore(provider, key).read());
}

function budgetPaths(provider, alias) {
  checkProvider(provider);
  const noRegistry = !fs.lstatSync(root(), { throwIfNoEntry: false });
  // Older installations could configure the legacy budget before adding their secret.
  if (alias === undefined && noRegistry && !legacySources[provider].exists()) return budget.legacyPaths();
  return transaction(provider, group => {
    const key = active(group, alias);
    if (key) return ledger(provider, key);
    if (alias === undefined && !group.keys.length) return budget.legacyPaths();
    throw unknown(provider, alias);
  });
}

// Match 1 connector preflight stays read-only when no registry directory exists yet.
function hasLegacy(provider) {
  checkProvider(provider);
  if (!fs.lstatSync(root(), { throwIfNoEntry: false })) return secrets.legacyPresent();
  return transaction(provider, group =>
    group.keys.some(entry => entry.ledgerDir === 'legacy' && !entry.removed) && secrets.legacyPresent());
}

function inventory(provider) {
  checkProvider(provider);
  if (!fs.lstatSync(root(), { throwIfNoEntry: false }) && !legacySources[provider].exists()) return [];
  return transaction(provider, group => group.keys.filter(key => !key.removed).map(key => {
    const state = budget.availability(0, ledger(provider, key));
    return { alias: key.alias, default: key.id === group.default, auto: key.auto,
      left_usd: state.left_usd, until: state.until };
  }));
}

function add(provider, alias, secret) {
  if (!validAlias(alias) || !secrets.validSecret(secret)) throw userError('Invalid Claude API key or alias.');
  transaction(provider, (group, save) => {
    if (group.keys.some(key => key.alias === alias && key.removed !== 'deleted')) {
      throw userError('That Claude API key alias already exists or is pending removal.');
    }
    for (const key of group.keys.filter(key => key.removed !== 'deleted')) {
      let existing;
      try { existing = secretStore(provider, key).read().trim(); }
      catch { throw userError('Could not check an existing Claude API key for duplicates. Check storage or remove the unavailable key.'); }
      if (existing === secret) throw userError('That Claude API key is already registered.');
    }
    const id = randomUUID();
    const key = { id, alias, auto: false, secretRef: secrets.newRef(), ledgerDir: `${provider}/${id}` };
    const dir = path.join(root(), key.ledgerDir);
    secrets.directory(path.dirname(dir), true);
    secrets.directory(dir, true);
    const store = secretStore(provider, key);
    try {
      store.write(secret);
      group.keys.push(key);
      save();
    } catch (error) {
      try { store.remove(); fs.rmdirSync(dir); } catch { /* Report storage failure without OS output. */ }
      throw error;
    }
  });
}

function edit(action, provider, alias, value, expectedId) {
  return transaction(provider, (group, save) => {
    const key = action === 'remove'
      ? group.keys.find(entry => entry.id === expectedId && entry.removed !== 'deleted')
      : active(group, alias);
    if (!key || key.alias !== alias) throw unknown(provider, alias);
    if (action === 'rename') {
      if (!validAlias(value)) throw userError('Invalid Claude API key alias.');
      if (group.keys.some(entry => entry !== key && entry.alias === value && entry.removed !== 'deleted')) {
        throw userError('That Claude API key alias already exists or is pending removal.');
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
      catch { throw userError('Could not delete the Claude API key secret. Run the same remove command to retry.'); }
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

module.exports = { add, budgetPaths, edit, hasLegacy, inventory, ledger, parseSelector, read, removalTarget, resolve, resolveLegacy, validAlias, withActive };
