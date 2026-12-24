'use strict';

const { transaction } = require('./store');

// A fresh random revision fingerprints each write, including delete and reinsert
// with the same ID. No payload has to be loaded into JS during confirmation.
function install(db, localRuns, upgrading = () => {}) {
  const installed = () => db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'attachment_trust'").get();
  const current = () => installed() && db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'history_revoke'").get();
  const segmentTrigger = 'history_conversation_segments_revision';
  const previous = db.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(segmentTrigger);
  if (current() && previous && !previous.sql.includes('current_leaf_native_id')) return;
  transaction(db, () => {
    if (!installed()) upgrading();
    // The file grants below look up import keys by local ID. A busy open can have skipped the index.
    require('./quarantine').installIndex(db);
    // Older hubs revoked the entire segment when the active branch advanced.
    db.exec('DROP TRIGGER IF EXISTS ' + segmentTrigger);
    // Earlier hubs only cleared message grants on content and segment moves.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS history_revoke AFTER UPDATE ON messages BEGIN
        DELETE FROM history_trust WHERE message_id = new.id;
      END;
    `);
    // Changing a title and then restoring it must still invalidate a preview.
    // Older messages may have no revision yet. Keep their capture provenance.
    for (const [table, fields, where] of [
      ['conversations', ['title'], 's.conversation_id = new.id'],
      ['conversation_segments', ['conversation_id', 'native_title', 'native_id', 'provider_account_id',
        'imported_from'], 's.id = new.id'],
      ['provider_accounts', ['provider', 'label'], 's.provider_account_id = new.id']
    ]) {
      const affected = `FROM messages m JOIN conversation_segments s ON s.id = m.segment_id WHERE ${where}`;
      db.exec(`CREATE TRIGGER IF NOT EXISTS history_${table}_revision AFTER UPDATE OF ${fields.join(', ')} ON ${table}
        WHEN ${fields.map(field => `new.${field} IS NOT old.${field}`).join(' OR ')} BEGIN
        DELETE FROM history_trust WHERE message_id IN (SELECT m.id ${affected});
        INSERT INTO history_revision SELECT m.id, hex(randomblob(16)), NULL ${affected}
          ON CONFLICT(message_id) DO UPDATE SET revision = excluded.revision;
      END`);
    }
    if (installed()) return;
    const { ensureChunkTable, ensureBlobTables } = require('./artifacts');
    ensureChunkTable(db);
    ensureBlobTables(db);
    db.exec(`
      CREATE TABLE history_revision (
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON UPDATE CASCADE ON DELETE CASCADE,
        revision TEXT NOT NULL, capture_run TEXT
      );
      CREATE TABLE attachment_trust (
        attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON UPDATE CASCADE ON DELETE CASCADE,
        revision TEXT NOT NULL, released INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX history_blob ON artifact_sources(sha256);
      CREATE INDEX history_note ON attachments(CASE WHEN json_valid(note) THEN json_extract(note, '$.sha256') END);
      CREATE TRIGGER history_new_revision AFTER INSERT ON messages BEGIN
        INSERT OR REPLACE INTO history_revision VALUES (new.id, hex(randomblob(16)), NULL);
      END;
      CREATE TRIGGER history_message_revision AFTER UPDATE ON messages BEGIN
        INSERT INTO history_revision VALUES (new.id, hex(randomblob(16)), NULL)
          ON CONFLICT(message_id) DO UPDATE SET revision = excluded.revision;
      END;
      CREATE TRIGGER history_file_new AFTER INSERT ON attachments BEGIN
        INSERT OR REPLACE INTO attachment_trust VALUES (new.id, hex(randomblob(16)), 0);
      END;
      CREATE TRIGGER history_file_edit AFTER UPDATE ON attachments BEGIN
        UPDATE attachment_trust SET revision = hex(randomblob(16)), released = 0 WHERE attachment_id = new.id;
      END;
      INSERT INTO attachment_trust SELECT id, hex(randomblob(16)), 0 FROM attachments;
      UPDATE attachment_trust SET released = 1 WHERE attachment_id IN (
        SELECT f.id FROM attachments f JOIN (${localRuns}) r ON r.id = f.message_id
        WHERE NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'attachment' AND local_id = f.id)
      );
    `);
    for (const [table, ids] of [
      ['attachment_chunks', row => `${row}.attachment_id`],
      ['artifact_sources', row => `SELECT id FROM attachments WHERE message_id = ${row}.message_id`],
      ['artifact_blobs', row => `SELECT f.id FROM artifact_sources b JOIN attachments f ON f.message_id = b.message_id
        WHERE b.sha256 = ${row}.sha256
        UNION SELECT id FROM attachments WHERE CASE WHEN json_valid(note) THEN json_extract(note, '$.sha256') END = ${row}.sha256`]
    ]) {
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        const rows = event === 'UPDATE' ? ['old', 'new'] : [event === 'INSERT' ? 'new' : 'old'];
        db.exec(`CREATE TRIGGER history_${table}_${event} AFTER ${event} ON ${table} BEGIN
          ${rows.map(row => `UPDATE attachment_trust SET revision = hex(randomblob(16)), released = 0
            WHERE attachment_id IN (${ids(row)});`).join('\n')}
        END`);
      }
    }
  });
}

module.exports = { install };
