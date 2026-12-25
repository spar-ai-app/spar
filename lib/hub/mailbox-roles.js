'use strict';

const { createHash } = require('node:crypto');
const { transaction } = require('./store');
const { redactCredentials } = require('./redact');

function fail(code, text) {
  return Object.assign(new Error(text), { code });
}

function invalid(text) {
  return fail('mailbox_invalid', text);
}

function checkName(field, value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw invalid(field + ' must be 1 to 64 characters and start with a letter or digit');
  }
  let redacted;
  try {
    redacted = redactCredentials({ text: value }).text;
  } catch {
    throw invalid(field + ' must not contain a credential');
  }
  if (redacted !== value) {
    throw invalid(field + ' must not contain a credential');
  }
  return value;
}

function checkText(field, value, max) {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    throw invalid(field + ' must be a string of 1 to ' + max + ' characters');
  }
  return value;
}

function isPresent(value) {
  return value !== undefined && value !== null;
}

function initialize(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS mailbox_roles (' +
    'scope TEXT NOT NULL, ' +
    'role TEXT NOT NULL, ' +
    'key_hash TEXT, ' +
    'account_id TEXT, ' +
    'created_at TEXT NOT NULL, ' +
    'PRIMARY KEY (scope, role), ' +
    'UNIQUE (scope, key_hash), ' +
    'UNIQUE (scope, account_id), ' +
    'CHECK ((key_hash IS NULL) <> (account_id IS NULL)))'
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS mailbox_counters (' +
    'scope TEXT NOT NULL, ' +
    'role TEXT NOT NULL, ' +
    'last INTEGER NOT NULL, ' +
    'PRIMARY KEY (scope, role))'
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS mailbox_messages (' +
    'scope TEXT NOT NULL, ' +
    'recipient TEXT NOT NULL, ' +
    'sequence INTEGER NOT NULL, ' +
    'sender TEXT NOT NULL, ' +
    'id TEXT NOT NULL, ' +
    'hash TEXT NOT NULL, ' +
    'accepted_at TEXT NOT NULL, ' +
    'body TEXT, ' +
    'ack_ref TEXT, ' +
    'ack_at TEXT, ' +
    'PRIMARY KEY (scope, recipient, sequence), ' +
    'UNIQUE (scope, sender, id))'
  );
}

function hashKey(key) {
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) {
    throw fail('mailbox_no_role', 'key must be 64 lower case hex characters');
  }
  return createHash('sha256').update(key).digest('hex');
}

function addRole(db, input) {
  initialize(db);
  const args = input || {};
  const scope = checkName('scope', args.scope);
  const role = checkName('role', args.role);
  const hasKey = isPresent(args.key);
  const hasAccount = isPresent(args.accountId);
  if (hasKey === hasAccount) {
    throw invalid('addRole requires exactly one of key and accountId');
  }
  const keyHash = hasKey ? hashKey(args.key) : null;
  const accountId = hasAccount ? checkText('accountId', args.accountId, 200) : null;
  return transaction(db, () => {
    const existing = db.prepare('SELECT role FROM mailbox_roles WHERE scope = ? AND role = ?').get(scope, role);
    if (existing) {
      throw fail('mailbox_conflict', 'role already exists in this scope');
    }
    if (hasKey) {
      const held = db.prepare('SELECT role FROM mailbox_roles WHERE scope = ? AND key_hash = ?').get(scope, keyHash);
      if (held) {
        throw fail('mailbox_conflict', 'key already holds a role in this scope');
      }
    }
    if (hasAccount) {
      const held = db.prepare('SELECT role FROM mailbox_roles WHERE scope = ? AND account_id = ?').get(scope, accountId);
      if (held) {
        throw fail('mailbox_conflict', 'account already holds a role in this scope');
      }
    }
    const createdAt = new Date().toISOString();
    db.prepare('INSERT INTO mailbox_roles (scope, role, key_hash, account_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(scope, role, keyHash, accountId, createdAt);
    return { scope, role, by: hasKey ? 'key' : 'account' };
  });
}

function removeRole(db, input) {
  initialize(db);
  const args = input || {};
  const scope = checkName('scope', args.scope);
  const role = checkName('role', args.role);
  const force = Boolean(args.force);
  // A message must not arrive between the count and the removal.
  return transaction(db, () => {
    const existing = db.prepare('SELECT role FROM mailbox_roles WHERE scope = ? AND role = ?').get(scope, role);
    if (!existing) {
      throw fail('mailbox_not_found', 'role does not exist in this scope');
    }
    const pending = db.prepare('SELECT COUNT(*) AS count FROM mailbox_messages WHERE scope = ? AND recipient = ? AND ack_at IS NULL')
      .get(scope, role);
    if (pending.count > 0 && !force) {
      throw fail('mailbox_pending', 'role has unacknowledged messages; use force to remove it');
    }
    let dropped = 0;
    if (force && pending.count > 0) {
      const ackAt = new Date().toISOString();
      const result = db.prepare('UPDATE mailbox_messages SET ack_ref = ?, ack_at = ? WHERE scope = ? AND recipient = ? AND ack_at IS NULL')
        .run('role removed by the owner', ackAt, scope, role);
      dropped = Number(result.changes);
    }
    db.prepare('DELETE FROM mailbox_roles WHERE scope = ? AND role = ?').run(scope, role);
    return { scope, role, dropped };
  });
}

function listRoles(db, scope) {
  initialize(db);
  if (scope !== undefined) {
    checkName('scope', scope);
  }
  const rows = scope === undefined
    ? db.prepare('SELECT scope, role, key_hash, created_at FROM mailbox_roles ORDER BY scope, role').all()
    : db.prepare('SELECT scope, role, key_hash, created_at FROM mailbox_roles WHERE scope = ? ORDER BY scope, role').all(scope);
  return rows.map(function (row) {
    return { scope: row.scope, role: row.role, by: row.key_hash !== null ? 'key' : 'account', created_at: row.created_at };
  });
}

function roleOf(db, input) {
  initialize(db);
  const args = input || {};
  const scope = checkName('scope', args.scope);
  const hasKey = isPresent(args.key);
  const hasAccount = isPresent(args.accountId);
  if (hasKey === hasAccount) {
    throw fail('mailbox_no_role', 'This connection has no role in this mailbox. Ask the owner.');
  }
  let row;
  if (hasKey) {
    if (typeof args.key !== 'string' || !/^[0-9a-f]{64}$/.test(args.key)) {
      throw fail('mailbox_no_role', 'This connection has no role in this mailbox. Ask the owner.');
    }
    const keyHash = hashKey(args.key);
    row = db.prepare('SELECT role FROM mailbox_roles WHERE scope = ? AND key_hash = ?').get(scope, keyHash);
  } else {
    checkText('accountId', args.accountId, 200);
    row = db.prepare('SELECT role FROM mailbox_roles WHERE scope = ? AND account_id = ?').get(scope, args.accountId);
  }
  if (!row) {
    throw fail('mailbox_no_role', 'This connection has no role in this mailbox. Ask the owner.');
  }
  return row.role;
}

module.exports = { initialize, addRole, removeRole, listRoles, roleOf, hashKey };
