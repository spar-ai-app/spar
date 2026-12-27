'use strict';

const { isDeepStrictEqual } = require('node:util');
const { keptTexts } = require('./masked-copy');
const { createHash, randomUUID } = require('node:crypto');

// Each entry is an explicit wire allowlist. Foreign keys are translated to source identities.
const tables = {
  provider_accounts: ['provider', 'label', 'created_at'],
  projects: ['name', 'instructions', 'created_at', 'updated_at'],
  conversations: ['project_id', 'title', 'created_at', 'updated_at'],
  conversation_segments: ['conversation_id', 'provider_account_id', 'native_id', 'native_title', 'created_at', 'current_leaf_native_id'],
  messages: ['segment_id', 'native_id', 'position', 'role', 'content', 'model', 'created_at', 'parent_native_id'],
  memory_entries: ['scope', 'project_id', 'conversation_id', 'kind', 'status', 'content', 'created_at', 'updated_at', 'owner_account_id'],
  checkpoints: ['conversation_id', 'project_id', 'objective', 'completed', 'decisions', 'facts', 'open_issues', 'next_actions', 'created_by_account_id', 'created_at'],
  matches: ['id', 'conversation_id', 'mode', 'task', 'players', 'status', 'outcome', 'started_at', 'ended_at',
    'updated_at', 'duration_ms', 'turn_limit', 'web', 'revision', 'spar_version', 'host', 'exit_code']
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
    AND local_id = r.id ORDER BY source_id LIMIT 1), json_array('id', r.id))`,
  matches: "json_array('match', json_extract(raw_json, '$.id'))"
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
  for (const table of Object.keys(tables)) {
    if (table !== 'matches') installCapture(db, table);
  }
}

const finished = json => `coalesce(json_extract(${json}, '$.status'),
  CASE WHEN json_extract(${json}, '$.ended_at') IS NOT NULL THEN 'finished' END)
  IN ('finished', 'failed', 'cancelled', 'interrupted')`;

// Conversation and segment titles also contain the task. Keep them private
// together with the match, including when an older snapshot is resumed.
// Messages (prompts, replies, attached file text and artifacts) stay private with their match too,
// even when no one marked them in local_only_messages.
function shareable(table, prefix = '') {
  if (table === 'matches') return `coalesce(json_extract(${prefix}raw_json, '$.local_only'), 0) = 0`;
  if (table === 'conversations' || table === 'conversation_segments') {
    const id = table === 'conversations' ? 'id' : 'conversation_id';
    return `NOT EXISTS (SELECT 1 FROM matches m WHERE m.id = ${prefix || table + '.'}${id} AND NOT (${shareable('matches', 'm.')}))`;
  }
  if (table === 'messages') {
    return `NOT EXISTS (SELECT 1 FROM conversation_segments s JOIN matches m ON m.id = s.conversation_id
      WHERE s.id = ${prefix || table + '.'}segment_id AND NOT (${shareable('matches', 'm.')}))`;
  }
  return '1';
}

function refreshMatchCapture(db) {
  const tables = ['matches', 'conversations', 'conversation_segments', 'messages'];
  const events = ['INSERT', 'UPDATE', 'DELETE'];
  const names = tables.flatMap(table => events.map(event => `'sync_${table}_${event}'`));
  const current = () => db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type = 'trigger'
    AND name IN (${names.join(',')})
    AND instr(sql, '$.local_only') > 0`).get().n === names.length;
  if (current()) return;
  require('./store').transaction(db, () => {
    if (current()) return;
    for (const table of tables) {
      for (const event of events) db.exec(`DROP TRIGGER IF EXISTS sync_${table}_${event}`);
      installCapture(db, table);
    }
  });
}

function installMatchCapture(db) {
  installCapture(db, 'matches');
  db.exec(`INSERT INTO sync_outbox (entity, id, clock)
    SELECT 'matches', id, 1 FROM matches WHERE ${finished('raw_json')} AND ${shareable('matches')}
      AND EXISTS (SELECT 1 FROM sync_config)`);
}

function installCapture(db, table) {
  const fields = table === 'matches' ? ['mode', 'raw_json'] : tables[table];
  db.exec(`CREATE VIEW IF NOT EXISTS sync_identity_${table} AS SELECT id, ${relations[table]} AS identity FROM ${table} r;`);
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
        AND ${shareable(table, row + '.')}
        ${table === 'matches' ? `AND ${finished(row + '.raw_json')}` : ''}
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

// Save provenance before the owner delete removes the rows that provide it.
function preserveDeleteKey(db, table, id) {
  db.prepare(`INSERT INTO sync_outbox
    SELECT ?, ?, 0, coalesce(
      (SELECT 'wire:' || identity FROM sync_versions INDEXED BY sync_versions_local WHERE entity = ? AND id = ? ORDER BY identity LIMIT 1),
      (SELECT 'wire:' || spar_sync_hash(identity) FROM sync_identity_${table} WHERE id = ?))
    FROM sync_config WHERE NOT applying
    ON CONFLICT(entity, id) DO UPDATE SET deleted_key = excluded.deleted_key`).run(table, id, table, id, id);
}

// The outbox carries row coordinates and hashed tombstones, never row text.
// Parents go first for live rows. Tombstones go in reverse order.
const entities = Object.keys(tables);
const localOnly = alias => `NOT EXISTS (SELECT 1 FROM local_only_messages m WHERE ${alias}.entity = 'messages' AND m.message_id = ${alias}.id)`;

function select(db, limit) {
  const entries = [];
  for (const deleted of [false, true]) {
    for (const entity of deleted ? [...entities].reverse() : entities) {
      const rows = db.prepare(`SELECT o.*, NULL AS device, NULL AS origin FROM sync_outbox o
        WHERE entity = ? AND deleted_key IS ${deleted ? 'NOT ' : ''}NULL AND ${localOnly('o')}
        ORDER BY id LIMIT ?`).all(entity, limit - entries.length);
      entries.push(...rows);
      if (entries.length === limit) return entries;
    }
  }
  return entries;
}

// Advance one entity at a time. Edits behind the cursor stay in the outbox.
// Append phases so snapshots interrupted on an older version keep their place.
const historyEntities = entities.filter(entity => entity !== 'matches');
const phases = [...historyEntities.map(entity => [entity, false]),
  ...historyEntities.filter(entity => !undeletable.has(entity)).reverse().map(entity => [entity, true]),
  ['matches', false], ['matches', true]];
function snapshotPage(db, cursor, limit) {
  let { phase, after } = cursor;
  const entries = [];
  for (; phase < phases.length; phase++, after = null) {
    const [entity, deleted] = phases[phase];
    const remaining = limit - entries.length;
    const page = deleted
      ? db.prepare(`SELECT id, identity AS coordinate FROM sync_versions
          WHERE entity = ? AND identity > ? AND deleted AND ${localOnly('sync_versions')}
          ORDER BY identity LIMIT ?`).all(entity, after ?? '', remaining)
      : db.prepare(`SELECT id, id AS coordinate FROM ${entity}
          WHERE id > ? AND ${shareable(entity)} ${entity === 'messages' ? 'AND id NOT IN (SELECT message_id FROM local_only_messages)' : ''}
          ORDER BY id LIMIT ?`).all(after ?? '', remaining);
    entries.push(...page.map(entry => ({ ...entry, entity, deleted, phase })));
    if (entries.length === limit) break;
  }
  return { phase, entries, done: phase === phases.length };
}

function snapshotRow(db, entry) {
  if (entry.deleted) {
    return db.prepare(`SELECT entity, id, clock, 'wire:' || identity AS deleted_key, device, origin
      FROM sync_versions WHERE entity = ? AND identity = ?`).get(entry.entity, entry.coordinate);
  }
  // synthesized: no outbox entry was read, so publishing this row consumes none.
  return resolve(db, entry) ?? { entity: entry.entity, id: entry.id, clock: 1, device: null, deleted_key: null, synthesized: true };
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
  return db.prepare(`SELECT ${columns} FROM sync_versions INDEXED BY sync_versions_local WHERE entity = ? AND id = ? ORDER BY identity LIMIT 1`)
    .get(entry.entity, entry.id) ?? null;
}

const queued = db => Boolean(db.prepare(`SELECT EXISTS (SELECT 1 FROM sync_outbox) OR EXISTS (SELECT 1 FROM sync_snapshot)
  OR (SELECT pending IS NOT NULL FROM sync_config) AS queued`).get().queued);

const hasTombstones = db => Boolean(db.prepare(`SELECT EXISTS (SELECT 1 FROM sync_versions WHERE deleted)
  OR EXISTS (SELECT 1 FROM sync_outbox WHERE deleted_key IS NOT NULL) AS found`).get().found);

const hash = identity => createHash('sha256').update(identity).digest('hex');
// Bulk identity scans need the first alias by local ID. The import table is
// keyed by source ID, so a correlated lookup would rescan it for each row.
const importedTypes = { conversations: 'conversation', memory_entries: 'memory', checkpoints: 'checkpoint' };
function readIdentities(db, table) {
  // An opening on a busy hub can have skipped them; then the read is only slower.
  const by = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name) ? `INDEXED BY ${name}` : '';
  const pieces = `pieces AS MATERIALIZED (SELECT max(id) AS id, max(conversation_id) AS conversation_id, max(provider_account_id) AS provider_account_id, max(native_id) AS native_id FROM (
     SELECT rowid AS k, NULL AS id, NULL AS conversation_id, provider_account_id, native_id FROM conversation_segments INDEXED BY sqlite_autoindex_conversation_segments_2
     UNION ALL SELECT rowid, id, conversation_id, NULL, NULL FROM conversation_segments ${by('segments_by_conversation')}) GROUP BY k)`;
  // Lists are grouped, never joined: SQLite guesses their size too small and then reads one of them again for every row of the other.
  if (table === 'conversation_segments') {
    return db.prepare(`WITH ${pieces}
    SELECT pieces.id, CASE WHEN a.id IS NOT NULL THEN json_array('segment', a.provider, a.label, pieces.native_id) END AS identity FROM pieces LEFT JOIN provider_accounts a ON a.id = pieces.provider_account_id`).iterate();
  }
  const type = importedTypes[table];
  if (!type) return db.prepare(`SELECT * FROM sync_identity_${table}`).iterate();
  const sessions = table === 'conversations' ? `,
    sessions AS MATERIALIZED (
      SELECT pieces.conversation_id, json_array('session', a.provider, a.label, pieces.native_id) AS identity,
        row_number() OVER (PARTITION BY pieces.conversation_id ORDER BY a.provider, a.label, pieces.native_id) AS n
      FROM pieces JOIN provider_accounts a ON a.id = pieces.provider_account_id)` : '';
  return db.prepare(`WITH imported AS MATERIALIZED (
      SELECT local_id, min(source_id) AS source_id FROM (
        SELECT max(source_id) AS source_id, max(local_id) AS local_id FROM (
          SELECT rowid AS k, source_id, NULL AS local_id FROM import_keys INDEXED BY sqlite_autoindex_import_keys_1 WHERE type = ?
          UNION ALL SELECT rowid, NULL, local_id FROM import_keys ${by('import_local')} WHERE type = ?)
        GROUP BY k)
      GROUP BY local_id)${table === 'conversations' ? `, ${pieces}${sessions}` : ''}
    SELECT id, coalesce(max(imported), max(session), json_array('id', id)) AS identity FROM (
      SELECT id, NULL AS imported, NULL AS session, 1 AS own FROM ${table}
      UNION ALL SELECT local_id, json_array(?, source_id), NULL, 0 FROM imported${sessions ? `
      UNION ALL SELECT conversation_id, NULL, identity, 0 FROM sessions WHERE n = 1` : ''}
    ) GROUP BY id HAVING max(own) = 1`).iterate(type, type, type);
}

// maps may outlive the transaction that built it (the sync worker keeps it across
// chunks). A row added since then is looked up on its own.
function outgoingIdentities(db, maps) {
  const saved = db.prepare('SELECT identity FROM sync_versions INDEXED BY sync_versions_local WHERE entity = ? AND id = ? ORDER BY identity LIMIT 1');
  const single = (table, id) => hash(db.prepare(`SELECT identity FROM sync_identity_${table} WHERE id = ?`).get(id).identity);
  return (table, id) => {
    const version = saved.get(table, id);
    if (version) return version.identity;
    if (!Object.hasOwn(importedTypes, table)) return single(table, id);
    if (!maps.has(table)) maps.set(table, new Map(Array.from(readIdentities(db, table), row => [row.id, row.identity])));
    const identity = maps.get(table).get(id);
    return identity === undefined ? single(table, id) : hash(identity);
  };
}

// The redaction pattern for credential values in the environment. Building it
// scans every variable, so bulk callers build it once per chunk.
const knownCredentials = () => require('./redact').knownValues(process.env);

function identityOf(db, table, id) {
  const saved = db.prepare('SELECT identity FROM sync_versions INDEXED BY sync_versions_local WHERE entity = ? AND id = ? ORDER BY identity LIMIT 1').get(table, id);
  if (saved) return saved.identity;
  return hash(db.prepare(`SELECT identity FROM sync_identity_${table} WHERE id = ?`).get(id).identity);
}

function recordLocal(db, changes, rows, check) {
  const save = versionWriter(db);
  // The caller removed the outbox entries it published. One still queued for the
  // same row is an edit made after the batch was read, and it must win over the
  // version recorded here, so its clock moves past it.
  const later = db.prepare('UPDATE sync_outbox SET clock = ? WHERE entity = ? AND id = ? AND clock <= ?');
  for (const [index, change] of changes.entries()) {
    check();
    if (rows[index].device) continue;
    save.run(change.entity, change.identity, rows[index].id, change.clock, change.device, Number(!change.row), change.origin);
    later.run(change.clock + 1, change.entity, rows[index].id, change.clock);
  }
}

function outgoing(db, change, localDevice, lookupIdentity = (table, id) => identityOf(db, table, id), known = undefined) {
  const { entity, id, clock, deleted_key: deleted } = change;
  if (entity === 'messages' && db.prepare('SELECT 1 FROM local_only_messages WHERE message_id = ?').get(id)) return null;
  if (shareable(entity) !== '1' && db.prepare(`SELECT 1 FROM ${entity} WHERE id = ? AND NOT (${shareable(entity)})`).get(id)) return null;
  const device = change.device ?? localDevice;
  const origin = change.origin ?? db.prepare('SELECT origin FROM sync_versions INDEXED BY sync_versions_local WHERE entity = ? AND id = ? ORDER BY identity LIMIT 1')
    .get(entity, id)?.origin ?? device;
  if (deleted) return { entity, identity: deleted.startsWith('wire:') ? deleted.slice(5) : hash(deleted),
    clock, device, origin, row: null };
  const row = wireRow(db, entity, id, lookupIdentity, known);
  if (!row) return null;
  return { entity, identity: lookupIdentity(entity, id), clock, device, origin, row };
}

const matchIdentity = id => hash(JSON.stringify(['match', id]));
const matchUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const terminalStates = new Set(['finished', 'failed', 'cancelled', 'interrupted']);
const primitive = value => ['string', 'number', 'boolean'].includes(typeof value) || value === null;
const pick = (record, fields) => Object.fromEntries(fields.filter(field => primitive(record?.[field]))
  .map(field => [field, record[field]]));

function matchHeader(record) {
  return {
    ...pick(record, tables.matches.filter(field => field !== 'conversation_id')),
    players: record.players.map(player => pick(player, ['side', 'id', 'provider', 'surface', 'profile',
      'requested_model', 'reported_model', 'reasoning_effort', 'sign_in', 'api_keys_allowed', 'cli_version'])),
    // A synced owner can record a decision without receiving the branch name or repo path.
    ...((record.git?.spar_branch || record.has_spar_branch === true) && { has_spar_branch: true }),
    ...(record.branch_outcome && { branch_outcome: pick(record.branch_outcome, ['value', 'recorded_at', 'source']) }),
    ...(record.host && { host: pick(record.host, ['os', 'platform']) }),
    ...(record.outcome && { outcome: {
      ...pick(record.outcome, ['ended_reason', 'error_code', 'completed_turns', 'stood', 'refused', 'stopped']),
      ...(record.outcome.score && { score: pick(record.outcome.score, ['left', 'right', 'p3', 'p4']) })
    } })
  };
}

function privateTurns(db, id) {
  const { sharedMessage, withoutArtifacts } = require('./search');
  return db.prepare(`SELECT 1 FROM matches r JOIN conversation_segments s ON s.conversation_id = r.id
    JOIN messages m ON m.segment_id = s.id WHERE r.id = ? AND NOT (${sharedMessage}) ${withoutArtifacts}`).get(id);
}

function wireMatch(db, id, lookupIdentity, known) {
  const saved = db.prepare(`SELECT mode, raw_json FROM matches WHERE id = ? AND ${finished('raw_json')}`).get(id);
  if (!saved) return null;
  let record = JSON.parse(saved.raw_json);
  if (!matchUuid.test(record.id)) return null;
  // Sync carries held messages for the owner, but never local-only replies
  // or their cached models, totals and timestamps.
  if (privateTurns(db, id)) {
    record = require('./matches').archiveHeader(db, id, record, {
      // The owner's own paired computer gets the task of a match that ran here.
      filtered: true, ran: require('./quarantine').ranHere(db, id), condition: require('./search').sharedHistory, params: []
    });
  }
  if (!Array.isArray(record.players)) return null;
  const header = matchHeader({ ...record, mode: saved.mode, status: require('./matches').statusOf(record) });
  if (typeof header.task !== 'string' || typeof header.started_at !== 'string' ||
      header.players.some(player => typeof player?.id !== 'string' || typeof player.side !== 'string')) return null;
  if (Object.hasOwn(header, 'branch_outcome') && !validBranchOutcome(header.branch_outcome)) delete header.branch_outcome;
  return { ...require('./redact').redactCredentials(header, process.env, known),
    conversation_id: lookupIdentity('conversations', id) };
}

function applyMatch(db, row, prior, natural, origin) {
  const parent = lookup(db, 'conversations', row.conversation_id, natural);
  if (parent.deleted) return parent;
  if (!parent.id || !db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(parent.id)) {
    throw Object.assign(new Error('Missing history reference.'), { code: 'SPAR_SYNC_MISSING' });
  }
  if (prior.id && prior.id !== parent.id) throw new Error('Run conversation changed.');
  const saved = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(parent.id);
  const existing = saved && JSON.parse(saved.raw_json);
  if (existing && existing.id !== row.id) throw new Error('Run conversation already has a different match.');
  const header = matchHeader(row);
  // A copy can report an outcome, but its timeline, models and count cover only shared turns.
  let record;
  if (existing && !existing.sync_origin) {
    record = existing;
    if (header.branch_outcome) record.branch_outcome = header.branch_outcome;
    if (Number.isSafeInteger(header.revision) && header.revision > (record.revision ?? 0)) record.revision = header.revision;
  } else {
    record = { ...header, task: existing?.task ?? header.task, sync_origin: existing?.sync_origin ?? origin };
    // The release covered the header as it was. A new revision number alone shows nothing new.
    const seen = ({ revision, ...rest }) => JSON.parse(JSON.stringify(rest));
    if (!existing || !isDeepStrictEqual(seen(existing), seen(record))) require('./quarantine').hold(db, parent.id);
  }
  const q = require('./quarantine');
  // A match that ran here keeps its proof through a decision recorded elsewhere only in spar's own shape.
  const proven = Boolean(existing && !existing.sync_origin) && q.ranHere(db, parent.id) &&
    (record.branch_outcome == null || isDeepStrictEqual(q.plainOutcome(record.branch_outcome), record.branch_outcome));
  db.prepare(`INSERT INTO matches (id, mode, raw_json) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, raw_json = excluded.raw_json`)
    .run(parent.id, record.mode, JSON.stringify(record));
  if (proven) q.markMatch(db, parent.id);
  return parent;
}

// The allowlisted columns of a local row as they go on the wire. Only
// recognized credentials are redacted. Prose keeps its markup and paths, and
// path columns never enter the allowlist. Identity fields stay exact.
function wireRow(db, entity, id, lookupIdentity = (table, id) => identityOf(db, table, id), known = undefined) {
  if (entity === 'matches') return wireMatch(db, id, lookupIdentity, known);
  const fields = tables[entity];
  const legacyArtifact = entity === 'messages' ? `AND NOT (coalesce(native_id, '') LIKE 'artifact:%'
    AND EXISTS (SELECT 1 FROM conversation_segments s WHERE s.id = segment_id AND s.imported_from = 'spar-match'))` : '';
  const row = db.prepare(`SELECT ${fields.join(', ')} FROM ${entity} WHERE id = ? ${legacyArtifact}`).get(id);
  if (!row) return null;
  if (entity === 'conversations' && privateTurns(db, id)) {
    const dates = require('./quarantine').readerDates(db, id, require('./search').sharedHistory);
    Object.assign(row, dates);
  }
  if (entity === 'messages' && row.role === 'user' && row.model != null &&
      db.prepare(`SELECT 1 FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
        WHERE s.id = ? AND s.imported_from = 'spar-match' AND m.position = ? AND m.role = 'assistant'
          AND NOT (${require('./search').sharedMessage})`).get(row.segment_id, row.position + 1)) {
    row.model = null;
  }
  for (const field of fields) {
    if (row[field] != null && Object.hasOwn(references, field)) {
      row[field] = lookupIdentity(references[field], row[field]);
    }
  }
  // known undefined builds the pattern per call, as redactCredentials always did.
  const redactCredentials = value => require('./redact').redactCredentials(value, process.env, known);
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
    for (const { id, identity } of readIdentities(db, table)) {
      entries.set(hash(identity), id);
    }
    natural.set(table, entries);
  }
  for (const { entity, identity, row } of changes) {
    if (!row && undeletable.has(entity)) continue;
    if (entity !== 'messages') index(entity, identity);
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

function messageLookup(db) {
  const byKey = predicate => db.prepare(`SELECT id, identity FROM sync_identity_messages WHERE id =
    (SELECT id FROM messages WHERE segment_id = ? AND ${predicate})`);
  const native = byKey('native_id = ?');
  const positional = byKey('native_id IS NULL AND position = ?');
  return (row, identity, natural) => {
    const segment = lookup(db, 'conversation_segments', row.segment_id, natural);
    if (!segment.id || segment.deleted) return;
    const match = row.native_id === null ? positional.get(segment.id, row.position) : native.get(segment.id, row.native_id);
    if (match && hash(match.identity) === identity) return match.id;
  };
}

// Tombstones have no coordinates. Project only index columns and the implicit
// rowid, then fetch the text primary key only for a requested identity.
function* deletedMessages(db, wanted) {
  if (!wanted.size) return;
  const read = db.prepare('SELECT id FROM messages WHERE rowid = ?');
  for (const source of [
    'native_id, NULL AS position FROM messages INDEXED BY sqlite_autoindex_messages_2 WHERE native_id IS NOT NULL',
    'NULL AS native_id, position FROM messages INDEXED BY message_position WHERE native_id IS NULL'
  ]) {
    const rows = db.prepare(`SELECT r.key, ${relations.messages} AS identity
      FROM (SELECT rowid AS key, segment_id, ${source}) r`);
    for (const row of rows.iterate()) {
      const identity = hash(row.identity);
      if (!wanted.delete(identity)) continue;
      yield { identity, id: read.get(row.key).id };
      if (!wanted.size) return;
    }
  }
}

const childrenOf = {
  conversations: [['conversation_segments', 'conversation_id'], ['matches', 'id']],
  conversation_segments: [['messages', 'segment_id']]
};

function removalPlan(db, entity, id, limit, identify) {
  const rows = [];
  function visit(table, id, child) {
    for (const [childTable, foreignKey] of childrenOf[table] ?? []) {
      for (const row of db.prepare(`SELECT id FROM ${childTable} WHERE ${foreignKey} = ? LIMIT ?`).iterate(id, limit + 1)) {
        if (!visit(childTable, row.id, true)) return false;
      }
    }
    if (rows.length === limit) return false;
    rows.push({ table, id, identity: child ? identify(table, id) : null });
    return true;
  }
  const complete = visit(entity, id, false);
  return { rows, complete };
}

const related = {
  conversations: [
    ['checkpoints', 'conversation_id'], ['memory_entries', 'conversation_id']
  ],
  memory_entries: [['memory_entries', 'supersedes_id']],
  messages: [['attachments', 'message_id', true], ['memory_entries', 'source_message_id']]
};

function removeRow(db, entity, id, budget) {
  const update = (sql, ...parameters) => {
    if (!budget.left) return;
    budget.check();
    budget.left -= db.prepare(sql).run(...parameters, budget.left).changes;
  };
  for (const [table, key, remove] of related[entity] ?? []) {
    const command = remove ? `DELETE FROM ${table}` : `UPDATE ${table} SET ${key} = NULL`;
    update(`${command} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${key} = ? LIMIT ?)`, id);
  }
  const type = importedTypes[entity] ?? { conversation_segments: 'segment', messages: 'message' }[entity];
  if (type) update('DELETE FROM import_keys WHERE rowid IN (SELECT rowid FROM import_keys WHERE type = ? AND local_id = ? LIMIT ?)', type, id);
  if (!budget.left) return false;
  budget.check();
  db.prepare(`DELETE FROM ${entity} WHERE id = ?`).run(id);
  db.prepare('DELETE FROM sync_outbox WHERE entity = ? AND id = ?').run(entity, id);
  budget.left--;
  return true;
}

function versionWriter(db) {
  return db.prepare(`INSERT INTO sync_versions VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity, identity) DO UPDATE SET id = excluded.id, clock = excluded.clock,
      device = excluded.device, deleted = max(sync_versions.deleted, excluded.deleted), origin = excluded.origin`);
}

const sameRow = (fields, local, incoming, keptCheck = () => false) => Boolean(local) && fields.every(field => local[field] === incoming[field] || keptCheck(field));

// sync_versions is keyed by (entity, identity), and two entities can carry the
// same identity hash, so every per-change plan uses the same pair as its key.
const planKey = (entity, identity) => entity + '\0' + identity;

// identities: an outgoing identity cache the caller keeps across slices.
function prepareApply(db, changes, natural, limit, identities = new Map()) {
  const wire = new Map();
  const removals = new Map();
  const wanted = new Set();
  let findMessage;
  const identify = outgoingIdentities(db, identities);
  const known = knownCredentials();
  for (const { entity, identity, row } of changes) {
    if (row && entity === 'messages') {
      findMessage ??= messageLookup(db);
      continue;
    }
    if ((row && entity === 'matches') || (!row && undeletable.has(entity))) continue;
    const { id, deleted } = lookup(db, entity, identity, natural);
    if (!id && entity === 'messages') wanted.add(identity);
    if (!id || deleted) continue;
    if (row) wire.set(planKey(entity, identity), wireRow(db, entity, id, identify, known));
    else removals.set(planKey(entity, identity), removalPlan(db, entity, id, limit, identify));
  }
  for (const { identity, id } of deletedMessages(db, wanted)) {
    removals.set(planKey('messages', identity), removalPlan(db, 'messages', id, limit, identify));
  }
  return { wire, removals, findMessage };
}

function apply(db, localDevice, changes, natural, check, prepared, limit) {
  const budget = { left: limit, check };
  let secrets;
  const remember = versionWriter(db);
  const pending = db.prepare('SELECT clock, deleted_key FROM sync_outbox WHERE entity = ? AND id = ?');
  const wins = (prior, clock, device) => prior.clock > clock || (prior.clock === clock && prior.device >= device);
  // An unfinished slice records in prepared.resume how many changes it fully
  // applied, so the caller can resume after them. A caller without a plan gets
  // one built here, so local text is still protected (sameRow) and resume starts at 0.
  prepared ??= prepareApply(db, changes, natural, limit);
  prepared.resume = 0;
  for (const [index, { entity, identity, clock, device, origin, row }] of changes.entries()) {
    const unfinished = () => { prepared.resume = index; return false; };
    check();
    if (!budget.left) return unfinished();
    // Ignore tombstones for entities that never produce them.
    if (!row && undeletable.has(entity)) continue;
    const fields = tables[entity];
    const prior = lookup(db, entity, identity, natural);
    if (!prior.id && entity === 'messages') {
      prior.id = row ? prepared.findMessage(row, identity, natural) : prepared.removals.get(planKey(entity, identity))?.rows[0]?.id;
    }
    const id = prior.id ?? randomUUID();
    const local = pending.get(entity, id);
    if (entity === 'messages' && db.prepare('SELECT 1 FROM local_only_messages WHERE message_id = ?').get(id)) continue;
    if (prior.deleted || (row && (local?.deleted_key || (local && wins({ ...local, device: localDevice }, clock, device)) ||
        wins(prior, clock, device)))) continue;
    if (row && entity === 'matches') {
      const parent = applyMatch(db, row, prior, natural, origin);
      remember.run(entity, identity, parent.id, clock, device, Number(Boolean(parent.deleted)), origin);
      if (local) db.prepare('DELETE FROM sync_outbox WHERE entity = ? AND id = ?').run(entity, id);
      budget.left--;
      continue;
    }
    // Keep a machine's own text. Captured messages never change after capture,
    // and a row whose wire form matches the incoming row only differs by redaction.
    const existing = row && prior.id && db.prepare(`SELECT ${fields.join(', ')} FROM ${entity} WHERE id = ?`).get(id);
    const wire = existing && prepared.wire.get(planKey(entity, identity));
    // A copy that another computer masked does not replace the fuller text here.
    const kept = existing && entity !== 'messages' ? keptTexts(entity, existing, row, wire, () => (secrets ??= { known: knownCredentials() }).known) : {};
    if (row) budget.left--;
    if (existing && (entity === 'messages' || sameRow(fields, wire, row, field => row[field] === existing[field] || (Object.hasOwn(kept, field) && kept[field] === existing[field])))) {
      remember.run(entity, identity, id, clock, device, 0, origin);
      if (local) db.prepare('DELETE FROM sync_outbox WHERE entity = ? AND id = ?').run(entity, id);
      continue;
    }
    if (!row) {
      const plan = prepared.removals.get(planKey(entity, identity));
      if (plan) {
        for (const child of plan.rows) {
          if (!db.prepare(`SELECT 1 FROM ${child.table} WHERE id = ?`).get(child.id)) continue;
          if (!removeRow(db, child.table, child.id, budget)) return unfinished();
          if (child.identity) remember.run(child.table, child.identity, child.id, clock, device, 1, origin);
        }
        if (!plan.complete) return unfinished();
      } else {
        // A previous change in this slice may have created the row.
        if (prior.id && db.prepare(`SELECT 1 FROM ${entity} WHERE id = ?`).get(id)) return unfinished();
        budget.left--;
      }
    } else {
      let removedParent = false;
      const values = fields.map(field => {
        if (entity === 'provider_accounts' && field === 'label') {
          const existing = db.prepare('SELECT id FROM provider_accounts WHERE label = ?').get(row.label);
          if (existing && existing.id !== id) return `${row.label} (sync ${identity.slice(0, 12)})`;
        }
        if (Object.hasOwn(kept, field)) return kept[field];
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
      if (entity === 'messages') {
        db.prepare("UPDATE history_revision SET capture_run = 'sync' WHERE message_id = ?").run(id);
      }
      // Mark every message on an account change. Keep marking other edits to app chats too.
      if (entity === 'conversation_segments' && existing) {
        // A message saved before revisions has no row yet, so the mark makes one.
        db.prepare(`INSERT INTO history_revision SELECT m.id, hex(randomblob(16)), 'sync'
          FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
          WHERE s.id = ? AND (s.provider_account_id IS NOT ? OR s.imported_from = 'spar-app')
          ON CONFLICT(message_id) DO UPDATE SET capture_run = excluded.capture_run`).run(id, existing.provider_account_id);
      }
    }
    remember.run(entity, identity, id, clock, device, Number(!row), origin);
    if (local) db.prepare('DELETE FROM sync_outbox WHERE entity = ? AND id = ?').run(entity, id);
  }
  return true;
}

function validBranchOutcome(outcome) {
  if (!['merged', 'discarded', 'kept'].includes(outcome?.value) || outcome.source !== 'owner') return false;
  const date = outcome.recorded_at;
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(date) &&
    Number.isFinite(Date.parse(date)) && new Date(date.slice(0, 10)).toISOString().startsWith(date.slice(0, 10));
}

function validate(changes) {
  if (!Array.isArray(changes) || changes.length > maxChanges) throw new Error('Invalid history batch.');
  for (const change of changes) {
    if (!change || !Object.hasOwn(tables, change.entity) || !/^[a-f0-9]{64}$/.test(change.identity) ||
        !/^[a-f0-9]{32}$/.test(change.device) || !/^[a-f0-9]{32}$/.test(change.origin) ||
        !Number.isSafeInteger(change.clock) || change.clock < 1) throw new Error('Invalid history change.');
    if (change.row === null) continue;
    if (change.entity === 'matches') {
      const row = change.row;
      if (typeof row?.id !== 'string' || !matchUuid.test(row.id) || matchIdentity(row.id) !== change.identity ||
          !/^[a-f0-9]{64}$/.test(row.conversation_id) || !['chat', 'code'].includes(row.mode) ||
          !terminalStates.has(row.status) || typeof row.task !== 'string' || typeof row.started_at !== 'string' ||
          (Object.hasOwn(row, 'branch_outcome') && !validBranchOutcome(row.branch_outcome)) ||
          (Object.hasOwn(row, 'has_spar_branch') && row.has_spar_branch !== true) ||
          !Array.isArray(row.players) || row.players.some(player => typeof player?.id !== 'string' ||
            typeof player.side !== 'string')) throw new Error('Invalid run record.');
      continue;
    }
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

module.exports = { refreshMatchCapture, markLocalMessage, hash, readIdentities, matchIdentity, migrateSync, installMatchCapture, select, tables, outgoing, outgoingIdentities, recordLocal, indexChanges, prepareApply, apply, validate,
  preserveDeleteKey, deletedAtSource, versionFor, snapshotPage, snapshotRow, snapshotEntries, snapshotPending, resolve, queued,
  hasTombstones, maxChanges, knownCredentials };
