'use strict';

const { createHash, randomUUID } = require('node:crypto');

// Each entry is an explicit wire allowlist. Foreign keys are translated to source identities.
const tables = {
  provider_accounts: ['provider', 'label', 'created_at'],
  projects: ['name', 'instructions', 'created_at', 'updated_at'],
  conversations: ['project_id', 'title', 'created_at', 'updated_at'],
  conversation_segments: ['conversation_id', 'provider_account_id', 'native_id', 'native_title', 'created_at', 'current_leaf_native_id'],
  messages: ['segment_id', 'native_id', 'position', 'role', 'content', 'model', 'created_at', 'parent_native_id'],
  memory_entries: ['scope', 'project_id', 'conversation_id', 'kind', 'status', 'content', 'created_at', 'updated_at', 'owner_account_id'],
  checkpoints: ['conversation_id', 'project_id', 'objective', 'completed', 'decisions', 'facts', 'open_issues', 'next_actions', 'created_by_account_id', 'created_at']
};
const checkpointLists = ['completed', 'decisions', 'facts', 'open_issues', 'next_actions'];
// Natural identities are hashed from these exact values, so they are never rewritten on the wire.
const identityFields = new Set(['native_id', 'parent_native_id', 'current_leaf_native_id', 'name', 'label', 'provider']);
const undeletable = new Set(['projects', 'provider_accounts']);
// Receivers reject larger batches. Senders stay at or below this.
const maxChanges = 2048;

const references = {
  provider_account_id: 'provider_accounts', owner_account_id: 'provider_accounts',
  created_by_account_id: 'provider_accounts', project_id: 'projects', conversation_id: 'conversations',
  segment_id: 'conversation_segments'
};
const relations = {
  provider_accounts: "json_array('account', provider, label)",
  projects: "json_array('project', name)",
  conversations: `coalesce(
    (SELECT json_array('conversation', source_id) FROM import_keys WHERE type = 'conversation' AND local_id = r.id ORDER BY source_id LIMIT 1),
    (SELECT json_array('session', a.provider, a.label, s.native_id) FROM conversation_segments s
      JOIN provider_accounts a ON a.id = s.provider_account_id WHERE s.conversation_id = r.id
      ORDER BY a.provider, a.label, s.native_id LIMIT 1), json_array('id', r.id))`,
  conversation_segments: `(SELECT json_array('segment', a.provider, a.label, r.native_id)
    FROM provider_accounts a WHERE a.id = r.provider_account_id)`,
  messages: `(SELECT json_array('message', a.provider, a.label, s.native_id, r.native_id,
    CASE WHEN r.native_id IS NULL THEN r.position END) FROM conversation_segments s
    JOIN provider_accounts a ON a.id = s.provider_account_id WHERE s.id = r.segment_id)`,
  memory_entries: `coalesce((SELECT json_array('memory', source_id) FROM import_keys WHERE type = 'memory'
    AND local_id = r.id ORDER BY source_id LIMIT 1), json_array('id', r.id))`,
  checkpoints: `coalesce((SELECT json_array('checkpoint', source_id) FROM import_keys WHERE type = 'checkpoint'
    AND local_id = r.id ORDER BY source_id LIMIT 1), json_array('id', r.id))`
};

function migrateSync(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_only_messages (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);
    CREATE TABLE sync_config (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), enabled INTEGER NOT NULL,
      device TEXT NOT NULL, folder TEXT NOT NULL, key_file TEXT, applying INTEGER NOT NULL DEFAULT 0,
      group_id TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1, head TEXT,
      seq INTEGER NOT NULL DEFAULT 0, last_publish TEXT, pending BLOB,
      CHECK(seq >= 0));
    CREATE TABLE sync_outbox (entity TEXT NOT NULL, id TEXT NOT NULL, clock INTEGER NOT NULL, deleted_key TEXT,
      PRIMARY KEY(entity, id));
    CREATE TABLE sync_versions (entity TEXT NOT NULL, identity TEXT NOT NULL, id TEXT NOT NULL,
      clock INTEGER NOT NULL, device TEXT NOT NULL, deleted INTEGER NOT NULL, origin TEXT NOT NULL, PRIMARY KEY(entity, identity));
    CREATE INDEX sync_versions_local ON sync_versions(entity, id);
    CREATE INDEX sync_versions_deleted ON sync_versions(entity) WHERE deleted;
    CREATE TABLE sync_peers (device TEXT PRIMARY KEY, seq INTEGER NOT NULL, last_apply TEXT, gap INTEGER,
      failures INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL, head TEXT, waiting TEXT);
    CREATE TABLE sync_snapshot (ord INTEGER PRIMARY KEY, entity TEXT NOT NULL, id TEXT NOT NULL, identity TEXT);
  `);
  for (const [table, fields] of Object.entries(tables)) {
    db.exec(`CREATE VIEW sync_identity_${table} AS SELECT id, ${relations[table]} AS identity FROM ${table} r;`);
    const events = [
      ['INSERT', 'AFTER', 'new', 'NULL'],
      [`UPDATE OF ${fields.join(', ')}`, 'AFTER', 'new', 'NULL']
    ];
    // Projects and accounts are never deleted through sync. A tombstone for them
    // would hit rows that still reference them on the receiver.
    if (!undeletable.has(table)) {
      events.push(['DELETE', 'BEFORE', 'old', `coalesce((SELECT deleted_key FROM sync_outbox WHERE entity = '${table}' AND id = old.id),
        (SELECT 'wire:' || identity FROM sync_versions WHERE entity = '${table}' AND id = old.id LIMIT 1),
        (SELECT 'wire:' || spar_sync_hash(identity) FROM sync_identity_${table} WHERE id = old.id))`]);
    }
    for (const [event, timing, row, key] of events) {
      db.exec(`
        CREATE TRIGGER sync_${table}_${event.split(' ')[0]} ${timing} ${event} ON ${table}
        WHEN (SELECT NOT applying FROM sync_config)
          ${table === 'messages' ? `AND NOT EXISTS (SELECT 1 FROM local_only_messages WHERE message_id = ${row}.id)` : ''}
        BEGIN
          INSERT INTO sync_outbox VALUES ('${table}', ${row}.id, 1 + max(
            coalesce((SELECT max(clock) FROM sync_versions WHERE entity = '${table}' AND id = ${row}.id), 0),
            coalesce((SELECT clock FROM sync_outbox WHERE entity = '${table}' AND id = ${row}.id), 0)), ${key})
          ON CONFLICT(entity, id) DO UPDATE SET clock = excluded.clock,
            deleted_key = coalesce(sync_outbox.deleted_key, excluded.deleted_key);
        END;
      `);
    }
  }
}

// Save provenance before the owner delete removes the rows that provide it.
function preserveDeleteKey(db, table, id) {
  db.prepare(`INSERT INTO sync_outbox
    SELECT ?, ?, 0, coalesce(
      (SELECT 'wire:' || identity FROM sync_versions WHERE entity = ? AND id = ? ORDER BY identity LIMIT 1),
      (SELECT 'wire:' || spar_sync_hash(identity) FROM sync_identity_${table} WHERE id = ?))
    FROM sync_config WHERE NOT applying
    ON CONFLICT(entity, id) DO UPDATE SET deleted_key = excluded.deleted_key`).run(table, id, table, id, id);
}

// The outbox carries row coordinates and hashed tombstones, never row text.
function seed(db) {
  for (const table of Object.keys(tables)) {
    db.exec(`INSERT OR IGNORE INTO sync_outbox SELECT '${table}', id, 1, NULL FROM ${table} r
      WHERE NOT EXISTS (SELECT 1 FROM sync_versions WHERE entity = '${table}' AND id = r.id)
      ${table === 'messages' ? 'AND NOT EXISTS (SELECT 1 FROM local_only_messages WHERE message_id = r.id)' : ''}`);
  }
}

// Live rows go parents first and tombstones children first.
const order = Object.keys(tables).map((name, index) => `WHEN '${name}' THEN ${index}`).join(' ');
const ordering = `deleted_key IS NOT NULL,
  CASE WHEN deleted_key IS NULL THEN 1 ELSE -1 END * (CASE entity ${order} END), clock, id`;
const localOnly = alias => `NOT EXISTS (SELECT 1 FROM local_only_messages m WHERE ${alias}.entity = 'messages' AND m.message_id = ${alias}.id)`;

function select(db, limit) {
  return db.prepare(`SELECT o.*, NULL AS device, NULL AS origin FROM sync_outbox o WHERE ${localOnly('o')}
    ORDER BY ${ordering} LIMIT ?`).all(limit);
}

// A snapshot is a list of row coordinates, published in order across as many
// batches as it needs. Each batch is its own short transaction.
function startSnapshot(db) {
  db.exec(`DELETE FROM sync_snapshot;
    INSERT INTO sync_snapshot (ord, entity, id, identity)
    SELECT row_number() OVER (ORDER BY ${ordering}), entity, id, identity FROM (
      SELECT o.entity, o.id, NULL AS identity, o.deleted_key, o.clock FROM sync_outbox o WHERE ${localOnly('o')}
      UNION ALL
      SELECT v.entity, v.id, v.identity, CASE WHEN v.deleted THEN 'wire:' || v.identity END, v.clock
      FROM sync_versions v WHERE ${localOnly('v')}
        AND NOT EXISTS (SELECT 1 FROM sync_outbox o WHERE o.entity = v.entity AND o.id = v.id));`);
}

const snapshotEntries = (db, limit) => db.prepare('SELECT * FROM sync_snapshot ORDER BY ord LIMIT ?').all(limit);
const snapshotPending = db => Boolean(db.prepare('SELECT 1 FROM sync_snapshot LIMIT 1').get());

// Read the current state of a snapshot entry. A queued local change takes the
// place of the published version it supersedes.
function resolve(db, entry) {
  if (entry.entity === 'messages' && db.prepare('SELECT 1 FROM local_only_messages WHERE message_id = ?').get(entry.id)) return null;
  const queued = db.prepare('SELECT *, NULL AS device, NULL AS origin FROM sync_outbox WHERE entity = ? AND id = ?')
    .get(entry.entity, entry.id);
  if (queued) return queued;
  const columns = `entity, id, clock, CASE WHEN deleted THEN 'wire:' || identity END AS deleted_key, device, origin`;
  if (entry.identity) {
    return db.prepare(`SELECT ${columns} FROM sync_versions WHERE entity = ? AND identity = ?`).get(entry.entity, entry.identity) ?? null;
  }
  return db.prepare(`SELECT ${columns} FROM sync_versions WHERE entity = ? AND id = ? ORDER BY identity LIMIT 1`)
    .get(entry.entity, entry.id) ?? null;
}

const queued = db => Boolean(db.prepare(`SELECT EXISTS (SELECT 1 FROM sync_outbox) OR EXISTS (SELECT 1 FROM sync_snapshot)
  OR (SELECT pending IS NOT NULL FROM sync_config) AS queued`).get().queued);

const hasTombstones = db => Boolean(db.prepare(`SELECT EXISTS (SELECT 1 FROM sync_versions WHERE deleted)
  OR EXISTS (SELECT 1 FROM sync_outbox WHERE deleted_key IS NOT NULL) AS found`).get().found);

const hash = identity => createHash('sha256').update(identity).digest('hex');
function identityOf(db, table, id) {
  const saved = db.prepare('SELECT identity FROM sync_versions WHERE entity = ? AND id = ? ORDER BY identity LIMIT 1').get(table, id);
  if (saved) return saved.identity;
  return hash(db.prepare(`SELECT identity FROM sync_identity_${table} WHERE id = ?`).get(id).identity);
}

function recordLocal(db, changes, rows) {
  const save = versionWriter(db);
  for (const [index, change] of changes.entries()) {
    if (!rows[index].device) save.run(change.entity, change.identity, rows[index].id,
      change.clock, change.device, Number(!change.row), change.origin);
  }
}

function outgoing(db, change, localDevice) {
  const { entity, id, clock, deleted_key: deleted } = change;
  const device = change.device ?? localDevice;
  const origin = change.origin ?? db.prepare('SELECT origin FROM sync_versions WHERE entity = ? AND id = ? ORDER BY identity LIMIT 1')
    .get(entity, id)?.origin ?? device;
  if (deleted) return { entity, identity: deleted.startsWith('wire:') ? deleted.slice(5) : hash(deleted),
    clock, device, origin, row: null };
  const row = wireRow(db, entity, id);
  if (!row) return null;
  return { entity, identity: identityOf(db, entity, id), clock, device, origin, row };
}

// The allowlisted columns of a local row as they go on the wire. Only
// recognized credentials are redacted. Prose keeps its markup and paths, and
// path columns never enter the allowlist. Identity fields stay exact.
function wireRow(db, entity, id) {
  const fields = tables[entity];
  const legacyArtifact = entity === 'messages' ? `AND NOT (coalesce(native_id, '') LIKE 'artifact:%'
    AND EXISTS (SELECT 1 FROM conversation_segments s WHERE s.id = segment_id AND s.imported_from = 'spar-match'))` : '';
  const row = db.prepare(`SELECT ${fields.join(', ')} FROM ${entity} WHERE id = ? ${legacyArtifact}`).get(id);
  if (!row) return null;
  for (const field of fields) {
    if (row[field] != null && Object.hasOwn(references, field)) {
      row[field] = identityOf(db, references[field], row[field]);
    }
  }
  const { redactCredentials } = require('./matches');
  // Redact each list element so the column stays a valid JSON array of strings.
  // A malformed or non-array list goes out empty, and non-string items are
  // dropped, so bad local data can neither leak unredacted nor wedge publishing.
  if (entity === 'checkpoints') {
    for (const field of checkpointLists) {
      let items;
      try { items = JSON.parse(row[field]); } catch { items = null; }
      row[field] = JSON.stringify(Array.isArray(items)
        ? items.filter(item => typeof item === 'string').map(item => redactCredentials(item)) : []);
    }
  }
  const safe = redactCredentials({ ...row });
  for (const field of fields) {
    if (typeof row[field] === 'string' && !identityFields.has(field) && !Object.hasOwn(references, field) &&
        !(entity === 'checkpoints' && checkpointLists.includes(field))) {
      row[field] = safe[field];
    }
  }
  return { ...row };
}

function versionFor(db, table, source) {
  return db.prepare('SELECT * FROM sync_versions WHERE entity = ? AND identity = ?')
    .get(table, hash(JSON.stringify(source)));
}

function deletedAtSource(db, table, source) {
  const identity = JSON.stringify(source);
  return versionFor(db, table, source)?.deleted ||
    db.prepare('SELECT 1 FROM sync_outbox WHERE entity = ? AND deleted_key IN (?, ?)').get(table, identity, 'wire:' + hash(identity));
}

function indexChanges(db, changes, natural) {
  const hasVersion = db.prepare('SELECT 1 FROM sync_versions WHERE entity = ? AND identity = ?');
  function index(table, identity) {
    if (natural.has(table) || hasVersion.get(table, identity)) return;
    const entries = new Map();
    for (const { id, identity } of db.prepare(`SELECT * FROM sync_identity_${table}`).iterate()) {
      entries.set(hash(identity), id);
    }
    natural.set(table, entries);
  }
  for (const { entity, identity, row } of changes) {
    if (!row && undeletable.has(entity)) continue;
    index(entity, identity);
    if (!row) continue;
    for (const [field, value] of Object.entries(row)) {
      if (value !== null && Object.hasOwn(references, field)) index(references[field], value);
    }
  }
}

function lookup(db, table, identity, natural) {
  const stored = db.prepare('SELECT * FROM sync_versions WHERE entity = ? AND identity = ?').get(table, identity);
  if (stored) return stored;
  const id = natural.get(table)?.get(identity);
  return id ? { id } : {};
}

function removeTree(db, entity, id, clock, device, origin, remember) {
  const children = {
    conversations: ['conversation_segments', 'conversation_id'],
    conversation_segments: ['messages', 'segment_id']
  }[entity];
  if (children) {
    const [table, foreignKey] = children;
    for (const child of db.prepare(`SELECT id FROM ${table} WHERE ${foreignKey} = ?`).all(id)) {
      const identity = identityOf(db, table, child.id);
      removeTree(db, table, child.id, clock, device, origin, remember);
      remember.run(table, identity, child.id, clock, device, 1, origin);
    }
  }
  if (entity === 'conversations') {
    db.prepare('UPDATE checkpoints SET conversation_id = NULL WHERE conversation_id = ?').run(id);
    db.prepare('UPDATE memory_entries SET conversation_id = NULL WHERE conversation_id = ?').run(id);
  }
  if (entity === 'memory_entries') db.prepare('UPDATE memory_entries SET supersedes_id = NULL WHERE supersedes_id = ?').run(id);
  if (entity === 'messages') {
    db.prepare('DELETE FROM attachments WHERE message_id = ?').run(id);
    db.prepare('UPDATE memory_entries SET source_message_id = NULL WHERE source_message_id = ?').run(id);
  }
  const types = { conversations: 'conversation', conversation_segments: 'segment', messages: 'message',
    memory_entries: 'memory', checkpoints: 'checkpoint' };
  if (types[entity]) db.prepare('DELETE FROM import_keys WHERE type = ? AND local_id = ?').run(types[entity], id);
  db.prepare(`DELETE FROM ${entity} WHERE id = ?`).run(id);
  db.prepare('DELETE FROM sync_outbox WHERE entity = ? AND id = ?').run(entity, id);
}

function versionWriter(db) {
  return db.prepare(`INSERT INTO sync_versions VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity, identity) DO UPDATE SET id = excluded.id, clock = excluded.clock,
      device = excluded.device, deleted = max(sync_versions.deleted, excluded.deleted), origin = excluded.origin`);
}

const sameRow = (fields, local, incoming) => Boolean(local) && fields.every(field => local[field] === incoming[field]);

function apply(db, localDevice, changes, natural) {
  const remember = versionWriter(db);
  const pending = db.prepare('SELECT clock, deleted_key FROM sync_outbox WHERE entity = ? AND id = ?');
  const wins = (prior, clock, device) => prior.clock > clock || (prior.clock === clock && prior.device >= device);
  for (const { entity, identity, clock, device, origin, row } of changes) {
    // Ignore tombstones for entities that never produce them.
    if (!row && undeletable.has(entity)) continue;
    const fields = tables[entity];
    const prior = lookup(db, entity, identity, natural);
    const id = prior.id ?? randomUUID();
    const local = pending.get(entity, id);
    if (entity === 'messages' && db.prepare('SELECT 1 FROM local_only_messages WHERE message_id = ?').get(id)) continue;
    if (prior.deleted || (row && (local?.deleted_key || (local && wins({ ...local, device: localDevice }, clock, device)) ||
        wins(prior, clock, device)))) continue;
    // Keep a machine's own text. Captured messages never change after capture,
    // and a row whose wire form matches the incoming row only differs by redaction.
    const existing = row && prior.id && db.prepare(`SELECT ${fields.join(', ')} FROM ${entity} WHERE id = ?`).get(id);
    const wire = existing && entity !== 'messages' ? wireRow(db, entity, id) : null;
    if (existing && (entity === 'messages' || sameRow(fields, wire, row))) {
      remember.run(entity, identity, id, clock, device, 0, origin);
      if (local) db.prepare('DELETE FROM sync_outbox WHERE entity = ? AND id = ?').run(entity, id);
      continue;
    }
    if (!row) {
      removeTree(db, entity, id, clock, device, origin, remember);
    } else {
      let removedParent = false;
      const values = fields.map(field => {
        if (entity === 'provider_accounts' && field === 'label') {
          const existing = db.prepare('SELECT id FROM provider_accounts WHERE label = ?').get(row.label);
          if (existing && existing.id !== id) return `${row.label} (sync ${identity.slice(0, 12)})`;
        }
        // A field whose redacted local form matches the incoming value keeps the local original.
        if (wire && typeof row[field] === 'string' && !identityFields.has(field) && !Object.hasOwn(references, field) &&
            wire[field] === row[field]) return existing[field];
        if (row[field] === null || !Object.hasOwn(references, field)) return row[field];
        const parent = lookup(db, references[field], row[field], natural);
        // The parent may still be downloading from another device's journal.
        if (!parent.id) throw Object.assign(new Error('Missing history reference.'), { code: 'SPAR_SYNC_MISSING' });
        if (!parent.deleted) return parent.id;
        if (field !== 'conversation_id' || entity === 'conversation_segments') removedParent = true;
        return null;
      });
      if (removedParent) {
        remember.run(entity, identity, id, clock, device, 1, origin);
        continue;
      }
      const defaults = {
        checkpoints: { files: '[]', source_refs: '[]' },
        conversation_segments: { imported_from: null }
      }[entity] || {};
      const columns = [...fields, ...Object.keys(defaults)];
      db.prepare(`INSERT INTO ${entity} (id, ${columns.join(', ')}) VALUES (?, ${columns.map(() => '?').join(', ')})
        ON CONFLICT(id) DO UPDATE SET ${fields.map(field => `${field} = excluded.${field}`).join(', ')}`)
        .run(id, ...values, ...Object.values(defaults));
    }
    remember.run(entity, identity, id, clock, device, Number(!row), origin);
    if (local) db.prepare('DELETE FROM sync_outbox WHERE entity = ? AND id = ?').run(entity, id);
  }
}

function validate(changes) {
  if (!Array.isArray(changes) || changes.length > maxChanges) throw new Error('Invalid history batch.');
  for (const change of changes) {
    if (!change || !Object.hasOwn(tables, change.entity) || !/^[a-f0-9]{64}$/.test(change.identity) ||
        !/^[a-f0-9]{32}$/.test(change.device) || !/^[a-f0-9]{32}$/.test(change.origin) ||
        !Number.isSafeInteger(change.clock) || change.clock < 1) throw new Error('Invalid history change.');
    if (change.row === null) continue;
    if (change.entity === 'checkpoints') {
      for (const field of checkpointLists) {
        const values = JSON.parse(change.row[field]);
        if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) throw new Error('Invalid checkpoint list.');
      }
    }
    for (const field of tables[change.entity]) {
      const value = change.row?.[field];
      if (field === 'position' ? !Number.isSafeInteger(value) || value < 0 :
        value !== null && (typeof value !== 'string' ||
        (Object.hasOwn(references, field) && !/^[a-f0-9]{64}$/.test(value)))) throw new Error('Invalid history field.');
    }
  }
}

// Call in the same transaction that inserts locally copied file text.
function markLocalMessage(db, id) {
  db.prepare('INSERT OR IGNORE INTO local_only_messages VALUES (?)').run(id);
  db.prepare("DELETE FROM sync_outbox WHERE entity = 'messages' AND id = ?").run(id);
}

module.exports = { markLocalMessage, hash, migrateSync, seed, select, tables, outgoing, recordLocal, indexChanges, apply, validate,
  preserveDeleteKey, deletedAtSource, versionFor, startSnapshot, snapshotEntries, snapshotPending, resolve, queued,
  hasTombstones, maxChanges };
