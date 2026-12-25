'use strict';

const { SCHEMA, check, digest, text } = require('./mailbox-envelope');
const { initialize, roleOf } = require('./mailbox-roles');
const { transaction } = require('./store');

const LIMITS = {
  unacknowledged: 2000,
  kept: 2000,
  perMinute: 60,
  page: 50
};

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function counterLast(db, scope, role) {
  const row = db
    .prepare('SELECT last FROM mailbox_counters WHERE scope = ? AND role = ?')
    .get(scope, role);
  if (!row) {
    return 0;
  }
  return Number(row.last);
}

function pendingCount(db, scope, role) {
  const row = db
    .prepare(
      'SELECT COUNT(*) AS count FROM mailbox_messages WHERE scope = ? AND recipient = ? AND ack_at IS NULL'
    )
    .get(scope, role);
  return Number(row.count);
}

function toListItem(row) {
  if (row.body === null || row.body === undefined) {
    return {
      id: row.id,
      from: row.sender,
      sequence: row.sequence,
      accepted_at: row.accepted_at,
      acknowledged: true,
      ack_ref: row.ack_ref,
      removed: true
    };
  }
  const envelope = JSON.parse(row.body);
  return {
    ...envelope,
    sequence: row.sequence,
    accepted_at: row.accepted_at,
    acknowledged: row.ack_at !== null && row.ack_at !== undefined,
    ack_ref: row.ack_ref
  };
}

function stillHolds(db, who) {
  if (!who) {
    fail('mailbox_no_role', 'This connection has no role in this mailbox. Ask the owner.');
  }
  let role;
  try {
    role = roleOf(db, { scope: who.scope, key: who.key, accountId: who.accountId });
  } catch (err) {
    if (typeof err?.code === 'string' && err.code.startsWith('mailbox_')) {
      fail('mailbox_no_role', 'This connection has no role in this mailbox. Ask the owner.');
    }
    throw err;
  }
  if (role !== who.role) {
    fail('mailbox_no_role', 'This connection has no role in this mailbox. Ask the owner.');
  }
}

function pruneBodies(db, scope) {
  const unackedRow = db
    .prepare('SELECT COUNT(*) AS count FROM mailbox_messages WHERE scope = ? AND ack_at IS NULL')
    .get(scope);
  const keepAcked = Math.max(0, LIMITS.kept - Number(unackedRow.count));
  const rows = db
    .prepare(
      'SELECT recipient, sequence FROM mailbox_messages ' +
        'WHERE scope = ? AND ack_at IS NOT NULL AND body IS NOT NULL ' +
        'ORDER BY ack_at DESC, recipient ASC, sequence DESC'
    )
    .all(scope);
  const extra = rows.slice(keepAcked);
  for (const row of extra) {
    db
      .prepare('UPDATE mailbox_messages SET body = NULL WHERE scope = ? AND recipient = ? AND sequence = ?')
      .run(scope, row.recipient, row.sequence);
  }
}

function publish(db, who, input, now = Date.now()) {
  initialize(db);
  const envelope = check(input);
  if (!who || envelope.scope !== who.scope || envelope.from !== who.role) {
    fail('mailbox_no_role', 'scope and from: must match the caller role');
  }
  const hash = digest(envelope);
  const acceptedAt = new Date(now).toISOString();
  return transaction(db, () => {
    stillHolds(db, who);
    const existing = db
      .prepare('SELECT * FROM mailbox_messages WHERE scope = ? AND sender = ? AND id = ?')
      .get(envelope.scope, envelope.from, envelope.id);
    if (existing) {
      // Duplicate wins over every other refusal, in the stated order.
      if (existing.hash !== hash) {
        fail('mailbox_conflict', 'id: already used with different content');
      }
      return {
        schema: SCHEMA,
        scope: existing.scope,
        id: existing.id,
        from: existing.sender,
        to: existing.recipient,
        sequence: existing.sequence,
        accepted_at: existing.accepted_at,
        duplicate: true
      };
    }
    const recipient = db
      .prepare('SELECT role FROM mailbox_roles WHERE scope = ? AND role = ?')
      .get(envelope.scope, envelope.to);
    if (!recipient) {
      fail('mailbox_unknown_recipient', 'to: recipient is not a role in this scope');
    }
    const cutoff = new Date(now - 60000).toISOString();
    const recent = db
      .prepare('SELECT COUNT(*) AS count FROM mailbox_messages WHERE scope = ? AND sender = ? AND accepted_at > ?')
      .get(envelope.scope, envelope.from, cutoff);
    if (Number(recent.count) >= LIMITS.perMinute) {
      fail('mailbox_busy_sender', 'sender: too many messages in the last 60 seconds');
    }
    const unacknowledged = db
      .prepare('SELECT COUNT(*) AS count FROM mailbox_messages WHERE scope = ? AND ack_at IS NULL')
      .get(envelope.scope);
    if (Number(unacknowledged.count) >= LIMITS.unacknowledged) {
      fail('mailbox_full', 'scope: unacknowledged limit reached');
    }
    // Sequence belongs to the recipient inbox, so its counter advances.
    let sequence = 1;
    const counter = db
      .prepare('SELECT last FROM mailbox_counters WHERE scope = ? AND role = ?')
      .get(envelope.scope, envelope.to);
    if (!counter) {
      db
        .prepare('INSERT INTO mailbox_counters (scope, role, last) VALUES (?, ?, 1)')
        .run(envelope.scope, envelope.to);
    } else {
      sequence = Number(counter.last) + 1;
      db
        .prepare('UPDATE mailbox_counters SET last = ? WHERE scope = ? AND role = ?')
        .run(sequence, envelope.scope, envelope.to);
    }
    db
      .prepare(
        'INSERT INTO mailbox_messages (scope, recipient, sequence, sender, id, hash, ' +
          'accepted_at, body, ack_ref, ack_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)'
      )
      .run(envelope.scope, envelope.to, sequence, envelope.from, envelope.id, hash, acceptedAt, JSON.stringify(envelope));
    pruneBodies(db, envelope.scope);
    return {
      schema: SCHEMA,
      scope: envelope.scope,
      id: envelope.id,
      from: envelope.from,
      to: envelope.to,
      sequence,
      accepted_at: acceptedAt,
      duplicate: false
    };
  });
}

function list(db, who, options = {}) {
  initialize(db);
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    fail('mailbox_invalid', 'options: must be an object');
  }
  const after = options.after;
  const limit = options.limit === undefined ? LIMITS.page : options.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.page) {
    fail('mailbox_invalid', 'limit: must be a whole number from 1 to ' + LIMITS.page);
  }
  if (after !== undefined && (!Number.isInteger(after) || after < 0)) {
    fail('mailbox_invalid', 'after: must be absent or a whole number of 0 or more');
  }
  return transaction(db, () => {
    stillHolds(db, who);
    let rows = [];
    if (after === undefined) {
      const first = db
        .prepare(
          'SELECT sequence FROM mailbox_messages WHERE scope = ? AND recipient = ? ' +
            'AND ack_at IS NULL ORDER BY sequence ASC LIMIT 1'
        )
        .get(who.scope, who.role);
      if (!first) {
        return { items: [], next: null, more: false };
      }
      rows = db
        .prepare(
          'SELECT * FROM mailbox_messages WHERE scope = ? AND recipient = ? ' +
            'AND sequence >= ? ORDER BY sequence ASC LIMIT ?'
        )
        .all(who.scope, who.role, first.sequence, limit + 1);
    } else {
      rows = db
        .prepare(
          'SELECT * FROM mailbox_messages WHERE scope = ? AND recipient = ? ' +
            'AND sequence > ? ORDER BY sequence ASC LIMIT ?'
        )
        .all(who.scope, who.role, after, limit + 1);
    }
    const more = rows.length > limit;
    const pageRows = more ? rows.slice(0, limit) : rows;
    const items = pageRows.map((row) => {
      return toListItem(row);
    });
    const next = items.length ? items[items.length - 1].sequence : (after ?? null);
    return { items, next, more };
  }, true);
}

function acknowledge(db, who, input) {
  initialize(db);
  const data = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const id = text('id', data.id, 128);
  const from = text('from', data.from, 64);
  const ref = text('ref', data.ref, 200);
  return transaction(db, () => {
    stillHolds(db, who);
    const row = db
      .prepare(
        'SELECT * FROM mailbox_messages WHERE scope = ? AND sender = ? AND id = ? ' +
          'AND recipient = ?'
      )
      .get(who.scope, from, id, who.role);
    if (!row) {
      fail('mailbox_not_found', 'id: message not found for this recipient');
    }
    if (row.ack_at !== null && row.ack_at !== undefined) {
      if (row.ack_ref === ref) {
        return {
          id: row.id,
          from: row.sender,
          sequence: row.sequence,
          ack_ref: row.ack_ref,
          ack_at: row.ack_at
        };
      }
      fail('mailbox_conflict', 'ref: message already acknowledged with a different ref');
    }
    const ackAt = new Date().toISOString();
    db
      .prepare('UPDATE mailbox_messages SET ack_ref = ?, ack_at = ? WHERE scope = ? AND recipient = ? AND sequence = ?')
      .run(ref, ackAt, row.scope, row.recipient, row.sequence);
    return {
      id: row.id,
      from: row.sender,
      sequence: row.sequence,
      ack_ref: ref,
      ack_at: ackAt
    };
  });
}

function lastAcknowledged(db, scope, role) {
  const row = db
    .prepare('SELECT MAX(sequence) AS last_ack FROM mailbox_messages WHERE scope = ? AND recipient = ? AND ack_at IS NOT NULL')
    .get(scope, role);
  return row && row.last_ack !== null && row.last_ack !== undefined ? Number(row.last_ack) : 0;
}

function status(db, who, options = {}) {
  initialize(db);
  let wantedId;
  if (options && options.id !== undefined) {
    wantedId = text('id', options.id, 128);
  }
  return transaction(db, () => {
    stillHolds(db, who);
    const inboxLast = counterLast(db, who.scope, who.role);
    const inboxPending = pendingCount(db, who.scope, who.role);
    const oldest = db
      .prepare(
        'SELECT sequence FROM mailbox_messages WHERE scope = ? AND recipient = ? ' +
          'AND ack_at IS NULL ORDER BY sequence ASC LIMIT 1'
      )
      .get(who.scope, who.role);
    const oldestPending = oldest ? Number(oldest.sequence) : null;
    const roleRows = db
      .prepare('SELECT role FROM mailbox_roles WHERE scope = ? ORDER BY role ASC')
      .all(who.scope);
    const roles = roleRows.map((row) => {
      return {
        role: row.role,
        last: counterLast(db, who.scope, row.role),
        pending: pendingCount(db, who.scope, row.role),
        last_acknowledged: lastAcknowledged(db, who.scope, row.role)
      };
    });
    const total = db
      .prepare('SELECT COUNT(*) AS count FROM mailbox_messages WHERE scope = ? AND sender = ?')
      .get(who.scope, who.role);
    const acknowledged = db
      .prepare(
        'SELECT COUNT(*) AS count FROM mailbox_messages WHERE scope = ? AND sender = ? ' +
          'AND ack_at IS NOT NULL'
      )
      .get(who.scope, who.role);
    const waitingCountRow = db
      .prepare('SELECT COUNT(*) AS count FROM mailbox_messages WHERE scope = ? AND sender = ? AND ack_at IS NULL')
      .get(who.scope, who.role);
    const waitingRows = db
      .prepare(
        'SELECT id, recipient, sequence FROM mailbox_messages WHERE scope = ? ' +
          'AND sender = ? AND ack_at IS NULL ORDER BY accepted_at ASC, recipient ASC, sequence ASC LIMIT 50'
      )
      .all(who.scope, who.role);
    const waiting = waitingRows.map((row) => {
      return { id: row.id, to: row.recipient, sequence: Number(row.sequence) };
    });
    const result = {
      scope: who.scope,
      role: who.role,
      inbox: { last: inboxLast, pending: inboxPending, oldest_pending: oldestPending, last_acknowledged: lastAcknowledged(db, who.scope, who.role) },
      roles,
      sent: { total: Number(total.count), acknowledged: Number(acknowledged.count), waiting, waiting_more: Number(waitingCountRow.count) > 50 }
    };
    if (wantedId !== undefined) {
      const row = db
        .prepare('SELECT * FROM mailbox_messages WHERE scope = ? AND sender = ? AND id = ?')
        .get(who.scope, who.role, wantedId);
      if (!row) {
        fail('mailbox_not_found', 'id: no message of yours has this id');
      }
      result.message = {
        id: row.id,
        to: row.recipient,
        sequence: Number(row.sequence),
        accepted_at: row.accepted_at,
        acknowledged: row.ack_at !== null && row.ack_at !== undefined,
        ack_ref: row.ack_ref
      };
    }
    return result;
  }, true);
}

module.exports = { publish, list, acknowledge, status, LIMITS };
