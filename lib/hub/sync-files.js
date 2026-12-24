'use strict';

const eligible = `NOT EXISTS (SELECT 1 FROM local_only_messages WHERE message_id = m.id)
  AND NOT (coalesce(m.native_id, '') LIKE 'artifact:%' AND s.imported_from IS 'spar-match')`;
const parents = `FROM attachments a JOIN messages m ON m.id = a.message_id
  JOIN conversation_segments s ON s.id = m.segment_id`;

// Also works on a pre-index hub. NOT IN builds a lookup table instead of scanning keys per row.
function withoutProvenance(db) {
  return db.prepare(`SELECT count(*) AS n ${parents}
    WHERE a.id NOT IN (SELECT local_id FROM import_keys WHERE type = 'attachment' AND local_id IS NOT NULL)
      AND ${eligible}`).get().n;
}

if (require.main === module) {
  const db = require('./store').openHubReadOnly();
  try { console.log(withoutProvenance(db)); } finally { db.close(); }
}

const { hash, outgoingIdentities } = require('./sync-data');
const { transaction } = require('./store');
const address = (parent, source) => hash(JSON.stringify(['attachment', parent, source]));

function exists(db, name) {
  return !!db.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?').get('table', name);
}

const parentOf = column => `coalesce((SELECT identity FROM sync_versions WHERE entity = 'messages'
  AND id = ${column} ORDER BY identity LIMIT 1),
  (SELECT spar_sync_hash(identity) FROM sync_identity_messages WHERE id = ${column}))`;

// Optional local index. Older readers still see exactly the same schema version and payloads.
function install(db, upgrading) {
  if (!exists(db, 'file_slots')) installIndex(db, upgrading);
  // Private staging for verified parts. No reader looks at it, and it is not a schema version.
  require('./sync-stage').install(db);
}

function installIndex(db, upgrading = () => {}) {
  transaction(db, () => {
    if (exists(db, 'file_slots')) return;
    upgrading();
    db.exec(`
      CREATE INDEX IF NOT EXISTS attachment_keys ON import_keys(type, local_id, source_id)
        WHERE type = 'attachment';
      CREATE TABLE file_slots(A TEXT PRIMARY KEY, local_id TEXT UNIQUE NOT NULL,
        parent TEXT NOT NULL, winner TEXT, digest TEXT, size INTEGER, generation INTEGER NOT NULL);
      CREATE TABLE file_changes(local_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 1,
        deleted INTEGER DEFAULT 0, dirty INTEGER DEFAULT 1, parent TEXT, A TEXT, status TEXT, size INTEGER, problem TEXT);
      CREATE INDEX file_dirty ON file_changes(local_id) WHERE dirty = 1;
      CREATE TRIGGER file_private AFTER INSERT ON local_only_messages BEGIN
        DELETE FROM file_changes WHERE local_id IN (SELECT id FROM attachments WHERE message_id = new.message_id);
        DELETE FROM file_slots WHERE local_id IN (SELECT id FROM attachments WHERE message_id = new.message_id);
      END;
      CREATE TRIGGER file_applied AFTER DELETE ON attachments WHEN EXISTS (SELECT 1 FROM sync_config WHERE applying)
      BEGIN
        DELETE FROM file_changes WHERE local_id = old.id;
        DELETE FROM file_slots WHERE local_id = old.id;
      END;
    `);
    for (const event of ['INSERT', 'UPDATE']) {
      db.exec(`CREATE TRIGGER file_${event} AFTER ${event} ON attachments
        WHEN EXISTS (SELECT 1 FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
          WHERE m.id = new.message_id AND ${eligible})
        BEGIN
          INSERT INTO file_changes(local_id, generation)
          VALUES (new.id, NOT EXISTS (SELECT 1 FROM sync_config WHERE applying))
          ON CONFLICT(local_id) DO UPDATE SET generation = generation + excluded.generation,
            deleted = 0, dirty = 1;
        END;`);
    }
    db.exec(`CREATE TRIGGER file_DELETE BEFORE DELETE ON attachments
      WHEN NOT EXISTS (SELECT 1 FROM sync_config WHERE applying)
        AND (EXISTS (SELECT 1 FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
          WHERE m.id = old.message_id AND ${eligible})
          OR EXISTS (SELECT 1 FROM file_changes WHERE local_id = old.id AND NOT deleted AND parent IS NOT NULL)
          OR EXISTS (SELECT 1 FROM file_slots WHERE local_id = old.id))
      BEGIN
        INSERT INTO file_changes(local_id, deleted, parent, A) VALUES (old.id, 1,
          ${parentOf('old.message_id')},
          coalesce((SELECT A FROM file_slots WHERE local_id = old.id),
            (SELECT spar_sync_hash(json_array('attachment', ${parentOf('old.message_id')}, min(source_id)))
              FROM import_keys WHERE type = 'attachment' AND local_id = old.id HAVING count(*) > 0)))
        ON CONFLICT(local_id) DO UPDATE SET generation = generation + 1,
          deleted = 1, parent = coalesce(excluded.parent, file_changes.parent,
            (SELECT parent FROM file_slots WHERE local_id = old.id)),
          A = coalesce((SELECT A FROM file_slots WHERE local_id = old.id), file_changes.A, excluded.A),
          dirty = 1;
        DELETE FROM file_slots WHERE local_id = old.id;
      END;`);
    db.exec(`CREATE TRIGGER file_key_INSERT AFTER INSERT ON import_keys
      WHEN new.type = 'attachment'
      BEGIN
        UPDATE file_changes SET dirty = 1 WHERE local_id = new.local_id AND NOT deleted;
      END;`);
    db.exec(`CREATE TRIGGER file_key_DELETE BEFORE DELETE ON import_keys
      WHEN old.type = 'attachment'
      BEGIN
        UPDATE file_changes SET dirty = 1,
          A = coalesce((SELECT A FROM file_slots WHERE local_id = old.local_id), A,
            (SELECT spar_sync_hash(json_array('attachment', ${parentOf('a.message_id')},
              (SELECT min(source_id) FROM import_keys WHERE type = 'attachment' AND local_id = old.local_id)))
            FROM attachments a JOIN messages m ON m.id = a.message_id JOIN conversation_segments s ON s.id = m.segment_id
            WHERE a.id = old.local_id AND ${eligible}))
        WHERE local_id = old.local_id AND NOT deleted;
      END;`);
    // Covering primary key scan only. Resolve provenance and sizes later in pages.
    db.exec('INSERT INTO file_changes(local_id) SELECT id FROM attachments');
  });
}

function sources(db, id) {
  return db.prepare("SELECT source_id FROM import_keys WHERE type = 'attachment' AND local_id = ? ORDER BY source_id")
    .all(id).map(row => row.source_id);
}

function slot(db, id, parent, ids, generation, size, incoming) {
  const old = db.prepare('SELECT * FROM file_slots WHERE local_id = ?').get(id);
  if (old && old.parent !== parent) return null;
  const pinned = old?.A ?? address(parent, ids[0]);
  const A = incoming && incoming < pinned ? incoming : pinned;
  if (db.prepare('SELECT 1 FROM file_slots WHERE A = ? AND local_id <> ?').get(A, id)) return null;
  db.prepare(`INSERT INTO file_slots(A,local_id,parent,generation,size) VALUES (?,?,?,?,?)
    ON CONFLICT(local_id) DO UPDATE SET A = excluded.A, generation = excluded.generation, size = excluded.size`)
    .run(A, id, parent, generation, size);
  return A;
}

// Reconcile two indexed copies. Only a shared import key can authorize adoption.
function adopt(db, messageId, incoming) {
  return transaction(db, () => {
    if (!db.prepare('SELECT 1 FROM messages WHERE id = ?').get(messageId)) return null;
    const parent = outgoingIdentities(db, new Map())('messages', messageId);
    const { A, ids } = incoming ?? {};
    if (parent !== incoming?.parent || !Array.isArray(ids) || !ids.length ||
        ids.some(source => typeof source !== 'string' || !source.trim()) ||
        !ids.some(source => address(parent, source) === A)) return null;
    const lookup = db.prepare("SELECT local_id FROM import_keys WHERE type = 'attachment' AND source_id = ?");
    const matches = new Set(ids.map(source => lookup.get(source)?.local_id).filter(Boolean));
    if (matches.size !== 1) return null;
    const [id] = matches;
    const row = db.prepare(`SELECT c.generation, c.size ${parents} JOIN file_changes c ON c.local_id = a.id
      WHERE a.id = ? AND m.id = ? AND ${eligible} AND NOT c.deleted`).get(id, messageId);
    if (!row) return null;
    const winner = slot(db, id, parent, sources(db, id), row.generation, row.size, A);
    if (!winner) return null;
    db.prepare('UPDATE file_changes SET A = ? WHERE local_id = ?').run(winner, id);
    const save = db.prepare("INSERT OR IGNORE INTO import_keys VALUES ('attachment', ?, ?)");
    for (const source of ids) save.run(source, id);
    return { A: winner, parent, ids: sources(db, id), local_id: id };
  });
}

function storedSize(db, row) {
  if (row.status !== 'present') return 0;
  if (row.bytes !== null) return row.bytes;
  if (exists(db, 'attachment_chunks')) {
    const bytes = db.prepare('SELECT sum(length(content)) AS n FROM attachment_chunks WHERE attachment_id = ?').get(row.id).n;
    if (bytes !== null) return bytes;
  }
  if (row.kind === 'spar-file' && exists(db, 'artifact_sources')) {
    return db.prepare(`SELECT length(b.content) AS n FROM artifact_sources s JOIN artifact_blobs b USING(sha256)
      WHERE s.message_id = ? AND s.sha256 = CASE WHEN json_valid(?) THEN json_extract(?, '$.sha256') END`)
      .get(row.message_id, row.note, row.note)?.n ?? null;
  }
  return null;
}

// Keep reads of cold pages and chunk lengths out of the writer transaction.
function readPage(db) {
  const changes = db.prepare('SELECT local_id, generation, deleted FROM file_changes WHERE dirty = 1 ORDER BY local_id LIMIT 64').all();
  const identify = outgoingIdentities(db, new Map());
  const rows = db.prepare(`SELECT a.id, a.message_id, a.status, a.kind,
    CASE WHEN a.kind = 'spar-file' THEN a.note END AS note, length(a.content) AS bytes
    ${parents} WHERE a.id = ? AND ${eligible}`);
  return changes.map(({ local_id: id, generation, deleted }) => {
    const row = !deleted && rows.get(id);
    if (!row) return { id, deleted };
    return { id, generation, status: row.status, parent: identify('messages', row.message_id),
      ids: sources(db, id), size: storedSize(db, row) };
  });
}

function indexPage(db, page) {
  for (const { id, generation, deleted, parent, ids, size, status } of page) {
    if (deleted) {
      db.prepare('UPDATE file_changes SET dirty = 0 WHERE local_id = ?').run(id);
      continue;
    }
    if (!ids) {
      db.prepare('DELETE FROM file_changes WHERE local_id = ?').run(id);
      db.prepare('DELETE FROM file_slots WHERE local_id = ?').run(id);
      continue;
    }
    let problem = null;
    let assigned = null;
    if (!ids.length) problem = 'no_key';
    else if (!(assigned = slot(db, id, parent, ids, generation, size))) problem = 'conflict';
    db.prepare(`UPDATE file_changes SET dirty = 0, parent = ?, A = ?, status = ?, size = ?, problem = ?
      WHERE local_id = ?`).run(parent, assigned, status, size, problem, id);
  }
}

function status(db) {
  const version = db.prepare('PRAGMA data_version');
  let retries = 0;
  for (;;) {
    const before = version.get().data_version;
    const page = transaction(db, () => readPage(db), true);
    if (!page.length) break;
    // An import, fill or delete may have committed while we read the page.
    transaction(db, () => {
      if (before !== version.get().data_version) {
        retries++;
        return;
      }
      indexPage(db, page);
      retries = 0;
    });
    if (retries === 3) return { enabled: false, indexing: true };
  }
  const totals = db.prepare(`SELECT
    count(*) FILTER (WHERE dirty = 1) AS dirty,
    count(*) FILTER (WHERE status = 'present' AND problem IS NULL AND size IS NOT NULL) AS present_files,
    coalesce(sum(size) FILTER (WHERE problem IS NULL), 0) AS present_bytes,
    count(*) FILTER (WHERE problem IS NULL AND (status <> 'present' OR size IS NULL)) AS pending,
    count(*) FILTER (WHERE problem = 'no_key') AS without_provenance,
    count(*) FILTER (WHERE problem = 'conflict') AS conflicts
    FROM file_changes WHERE deleted = 0`).get();
  const { dirty, ...counts } = totals;
  return dirty ? { enabled: false, indexing: true } : { enabled: false, ...counts };
}

module.exports = { install, status, adopt, sources, withoutProvenance, exists, storedSize, eligible, parents };
