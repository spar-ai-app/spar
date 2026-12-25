'use strict';

const { parseArgs } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { openHub, accountByLabel } = require('./store');
const { addRole, removeRole, listRoles, roleOf } = require('./mailbox-roles');
const mailboxStore = require('./mailbox-store');
const { LABEL } = require('./mailbox-tools');
const { json } = require('../clean');

const USAGES = {
  'role add': 'Usage: spar mailbox role add <scope> <role> (--new-key-file <path> | --account <label>) [--json]',
  'role remove': 'Usage: spar mailbox role remove <scope> <role> [--force] [--json]',
  'role list': 'Usage: spar mailbox role list [<scope>] [--json]',
  publish: 'Usage: spar mailbox publish --scope <scope> --key-file <path> --file <path or -> [--json]',
  list: 'Usage: spar mailbox list --scope <scope> --key-file <path> [--after <n>] [--limit <n>] [--json]',
  ack: 'Usage: spar mailbox ack --scope <scope> --key-file <path> --id <id> --from <role> --ref <text> [--json]',
  status: 'Usage: spar mailbox status --scope <scope> --key-file <path> [--id <id>] [--json]',
  mailbox: 'Usage: spar mailbox <role add|role remove|role list|publish|list|ack|status> ...'
};

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return fail('mailbox_invalid', message);
}

function noRole(message) {
  return fail('mailbox_no_role', message);
}

function isPresent(values, name) {
  return values[name] !== undefined;
}

function checkOnly(values, allowed, usage) {
  for (const name of Object.keys(values)) {
    if (values[name] === undefined) continue;
    if (!allowed.includes(name)) throw invalid(usage);
  }
}

function requireOptions(values, names, usage) {
  for (const name of names) {
    if (values[name] === undefined || values[name] === '') throw invalid(usage);
  }
}

function checkPositionals(positionals, min, max, usage) {
  if (positionals.length < min || positionals.length > max) throw invalid(usage);
  for (const value of positionals) {
    if (value === '') throw invalid(usage);
  }
}

function parseNumber(values, name, usage) {
  if (values[name] === undefined) return undefined;
  if (!/^\d{1,15}$/.test(values[name])) throw invalid(usage);
  return Number(values[name]);
}

function hasGitAncestor(folder) {
  let current = folder;
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function windowsPrivate(file) {
  if (process.platform !== 'win32') return;
  require('../players').privateWindowsAcl(file);
}

function sameFile(fd, file) {
  try {
    const a = fs.fstatSync(fd, { bigint: true });
    const b = fs.lstatSync(file, { bigint: true });
    return b.isFile() && a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function makeKeyFile(rawPath, usage) {
  const file = path.resolve(rawPath);
  const folder = path.dirname(file);
  let stat;
  try {
    stat = fs.statSync(folder);
  } catch {
    throw invalid(usage);
  }
  if (!stat.isDirectory()) throw invalid(usage);
  const realFolder = fs.realpathSync(folder);
  if (hasGitAncestor(realFolder)) {
    throw invalid('The key file must not be inside a Git work tree.');
  }
  const realFile = path.join(realFolder, path.basename(file));
  const key = randomBytes(32).toString('hex');
  let fd;
  try {
    fd = fs.openSync(realFile, 'wx', 0o600);
  } catch (error) {
    if (error && error.code === 'EEXIST') throw invalid('A file already exists at the key file path.');
    throw invalid('The key file cannot be made there.');
  }
  try {
    windowsPrivate(realFile);
    if (!sameFile(fd, realFile)) throw new Error('key file changed');
    fs.writeFileSync(fd, key + '\n');
    fs.fsyncSync(fd);
    if (fs.fstatSync(fd).size !== key.length + 1) throw new Error('key file incomplete');
    if (!sameFile(fd, realFile)) throw new Error('key file changed');
  } catch {
    let same = false;
    try { fs.ftruncateSync(fd, 0); } catch {}
    try { same = sameFile(fd, realFile); } catch {}
    try { fs.closeSync(fd); } catch {}
    fd = undefined;
    if (same) {
      try { fs.rmSync(realFile, { force: true }); } catch {}
    }
    throw invalid('The key file cannot be kept private there. Choose a folder that only you can read.');
  }
  fs.closeSync(fd);
  return { file: realFile, key };
}

function readKeyFile(rawPath) {
  let stat;
  try {
    stat = fs.lstatSync(rawPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') throw noRole('The key file does not exist.');
    throw noRole('The key file cannot be read.');
  }
  if (!stat.isFile()) throw noRole('The key file must be an ordinary file, not a link or other type.');
  const realFolder = fs.realpathSync(path.dirname(path.resolve(rawPath)));
  if (hasGitAncestor(realFolder)) {
    throw noRole('The key file must not be inside a Git work tree.');
  }
  try {
    windowsPrivate(path.resolve(rawPath));
  } catch {
    throw noRole('The key file can be read by others. Choose a folder that only you can read.');
  }
  if (stat.size > 200) throw noRole('The key file is too large.');
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw noRole('The key file permissions must not allow access by group or others.');
  }
  let text;
  try {
    text = fs.readFileSync(rawPath, 'utf8');
  } catch {
    throw noRole('The key file cannot be read.');
  }
  return text.replace(/\r?\n$/, '');
}

function readEnvelope(values, input, usage) {
  let text;
  if (values.file === '-') {
    if (input === undefined) text = fs.readFileSync(0, 'utf8');
    else text = input;
  } else {
    try {
      text = fs.readFileSync(values.file, 'utf8');
    } catch {
      throw invalid('The message file cannot be read.');
    }
  }
  if (Buffer.byteLength(text, 'utf8') > 65536) throw invalid('The message is too large.');
  try {
    return JSON.parse(text);
  } catch {
    throw invalid('The message is not valid JSON.');
  }
}

function emit(output, values, result) {
  if (values.json) output(json(result));
  else output(json(result, 2));
}

function runWithDb(values, handler) {
  const db = openHub();
  try {
    return handler(db);
  } finally {
    db.close();
  }
}

function runMailbox(argv, { output = console.log, input } = {}) {
  let values = {};
  try {
    if (process.env.SPAR_PLAYER !== undefined) {
      throw noRole('A player cannot use the mailbox.');
    }
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        strict: true,
        allowPositionals: true,
        options: {
          'new-key-file': { type: 'string' },
          account: { type: 'string' },
          force: { type: 'boolean' },
          scope: { type: 'string' },
          'key-file': { type: 'string' },
          file: { type: 'string' },
          after: { type: 'string' },
          limit: { type: 'string' },
          id: { type: 'string' },
          from: { type: 'string' },
          ref: { type: 'string' },
          json: { type: 'boolean' }
        }
      });
    } catch {
      throw invalid(USAGES.mailbox);
    }
    values = parsed.values;
    const positionals = parsed.positionals;

    let command;
    if (positionals[0] === 'role') command = 'role ' + (positionals[1] || '');
    else command = positionals[0] || '';

    if (command === 'role add') {
      checkPositionals(positionals.slice(2), 2, 2, USAGES[command]);
      checkOnly(values, ['new-key-file', 'account', 'json'], USAGES[command]);
      const hasKey = isPresent(values, 'new-key-file');
      const hasAccount = isPresent(values, 'account');
      if (hasKey === hasAccount) throw invalid(USAGES[command]);
      if (hasKey && values['new-key-file'] === '') throw invalid(USAGES[command]);
      if (hasAccount && values.account === '') throw invalid(USAGES[command]);
      const scope = positionals[2];
      const role = positionals[3];
      if (hasKey) {
        const made = makeKeyFile(values['new-key-file'], USAGES[command]);
        let result;
        try {
          result = runWithDb(values, (db) => addRole(db, { scope, role, key: made.key }));
        } catch (error) {
          try { fs.rmSync(made.file, { force: true }); } catch {}
          throw error;
        }
        emit(output, values, Object.assign({}, result, { key_file: made.file }));
        return 0;
      }
      const result = runWithDb(values, (db) => {
        let account;
        try {
            account = accountByLabel(db, values.account);
        } catch {
            throw invalid('No account has this label.');
        }
        if (account.provider !== 'remote') {
          throw invalid('Only a remote connection can hold a role. Every chat on this computer shares the local one: use --new-key-file.');
        }
        return addRole(db, { scope, role, accountId: account.id });
      });
      emit(output, values, result);
      return 0;
    }

    if (command === 'role remove') {
      checkPositionals(positionals.slice(2), 2, 2, USAGES[command]);
      checkOnly(values, ['force', 'json'], USAGES[command]);
      const scope = positionals[2];
      const role = positionals[3];
      const result = runWithDb(values, (db) =>
        removeRole(db, { scope, role, force: values.force === true }));
      emit(output, values, result);
      return 0;
    }

    if (command === 'role list') {
      checkPositionals(positionals.slice(2), 0, 1, USAGES[command]);
      checkOnly(values, ['json'], USAGES[command]);
      const scope = positionals[2];
      const roles = runWithDb(values, (db) => listRoles(db, scope));
      emit(output, values, { roles });
      return 0;
    }

    if (command === 'publish') {
      checkPositionals(positionals.slice(1), 0, 0, USAGES[command]);
      checkOnly(values, ['scope', 'key-file', 'file', 'json'], USAGES[command]);
      requireOptions(values, ['scope', 'key-file', 'file'], USAGES[command]);
      const envelope = readEnvelope(values, input, USAGES[command]);
      const key = readKeyFile(values['key-file']);
      const result = runWithDb(values, (db) => {
        const who = { scope: values.scope, role: roleOf(db, { scope: values.scope, key }), key };
        return mailboxStore.publish(db, who, envelope);
      });
      emit(output, values, result);
      return 0;
    }

    if (command === 'list') {
      checkPositionals(positionals.slice(1), 0, 0, USAGES[command]);
      checkOnly(values, ['scope', 'key-file', 'after', 'limit', 'json'], USAGES[command]);
      requireOptions(values, ['scope', 'key-file'], USAGES[command]);
      const after = parseNumber(values, 'after', USAGES[command]);
      const limit = parseNumber(values, 'limit', USAGES[command]);
      const key = readKeyFile(values['key-file']);
      const options = {};
      if (after !== undefined) options.after = after;
      if (limit !== undefined) options.limit = limit;
      const result = runWithDb(values, (db) => {
        const who = { scope: values.scope, role: roleOf(db, { scope: values.scope, key }), key };
        return mailboxStore.list(db, who, options);
      });
      emit(output, values, { label: LABEL, ...result });
      return 0;
    }

    if (command === 'ack') {
      checkPositionals(positionals.slice(1), 0, 0, USAGES[command]);
      checkOnly(values, ['scope', 'key-file', 'id', 'from', 'ref', 'json'], USAGES[command]);
      requireOptions(values, ['scope', 'key-file', 'id', 'from', 'ref'], USAGES[command]);
      const key = readKeyFile(values['key-file']);
      const result = runWithDb(values, (db) => {
        const who = { scope: values.scope, role: roleOf(db, { scope: values.scope, key }), key };
        return mailboxStore.acknowledge(db, who, { id: values.id, from: values.from, ref: values.ref });
      });
      emit(output, values, result);
      return 0;
    }

    if (command === 'status') {
      checkPositionals(positionals.slice(1), 0, 0, USAGES[command]);
      checkOnly(values, ['scope', 'key-file', 'id', 'json'], USAGES[command]);
      requireOptions(values, ['scope', 'key-file'], USAGES[command]);
      const key = readKeyFile(values['key-file']);
      const result = runWithDb(values, (db) => {
        const who = { scope: values.scope, role: roleOf(db, { scope: values.scope, key }), key };
        return isPresent(values, 'id')
          ? mailboxStore.status(db, who, { id: values.id })
          : mailboxStore.status(db, who);
      });
      emit(output, values, { label: LABEL, ...result });
      return 0;
    }

    throw invalid(USAGES.mailbox);
  } catch (error) {
    if (error && typeof error.code === 'string' && error.code.startsWith('mailbox_')) {
      output(json({ error: { code: error.code, message: error.message } }));
      return 1;
    }
    throw error;
  }
}

module.exports = { runMailbox, makeKeyFile };
