'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { now, transaction, withPrivateUmask } = require('./store');
const { checkpointFields } = require('./continuity');

function compact(db) {
  const file = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
  const sizes = () => ({
    database_bytes: fs.statSync(file).size,
    wal_bytes: fs.statSync(file + '-wal', { throwIfNoEntry: false })?.size ?? 0
  });
  const before = sizes();
  withPrivateUmask(() => {
    const checkpoint = () => {
      if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) {
        throw new Error('Hub is busy. Close other hub sessions and retry compaction.');
      }
    };
    checkpoint();
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'artifact_blobs'").get()) {
      db.exec('DELETE FROM artifact_blobs WHERE NOT EXISTS (SELECT 1 FROM artifact_sources WHERE artifact_sources.sha256 = artifact_blobs.sha256)');
    }
    db.exec('VACUUM');
    // VACUUM writes to the WAL, so truncate it again before measuring.
    checkpoint();
  });
  return { before, after: sizes() };
}

function rebuildIndex(db) {
  transaction(db, () => db.exec(`
    INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
    INSERT INTO memory_entries_fts(memory_entries_fts) VALUES ('rebuild');
  `));
}

function deleteConversation(db, id) {
  return transaction(db, () => {
    if (!db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(id)) throw new Error('Unknown conversation.');
    const match = db.prepare(`SELECT json_extract(raw_json, '$.status') AS status FROM matches WHERE id = ?`).get(id);
    if (match?.status === 'running') throw new Error('Wait for the match to finish.');
    if (match) {
      const { hasPendingMatch, removePendingStages } = require('./matches');
      if (hasPendingMatch(db, id)) throw new Error('Finish importing pending match history before deleting it.');
      removePendingStages(db, id);
    }
    const messages = 'SELECT id FROM messages WHERE segment_id IN (SELECT id FROM conversation_segments WHERE conversation_id = ?)';
    db.prepare(`UPDATE memory_entries SET source_message_id = NULL WHERE source_message_id IN (${messages})`).run(id);
    db.prepare('UPDATE memory_entries SET conversation_id = NULL WHERE conversation_id = ?').run(id);
    db.prepare('UPDATE checkpoints SET conversation_id = NULL WHERE conversation_id = ?').run(id);
    db.prepare(`DELETE FROM import_keys WHERE type = 'attachment' AND local_id IN (
      SELECT id FROM attachments WHERE message_id IN (${messages}))`).run(id);
    db.prepare(`DELETE FROM import_keys WHERE type = 'message' AND local_id IN (${messages})`).run(id);
    db.prepare(`DELETE FROM attachments WHERE message_id IN (${messages})`).run(id);
    db.prepare(`DELETE FROM messages WHERE id IN (${messages})`).run(id);
    db.prepare(`DELETE FROM import_keys WHERE type = 'segment' AND local_id IN (
      SELECT id FROM conversation_segments WHERE conversation_id = ?)`).run(id);
    db.prepare('DELETE FROM conversation_segments WHERE conversation_id = ?').run(id);
    db.prepare("DELETE FROM import_keys WHERE type = 'conversation' AND local_id = ?").run(id);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    return { deleted: true };
  });
}

function changeMemory(db, id, action, content) {
  return transaction(db, () => {
    const entry = db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id);
    if (!entry) throw new Error('Unknown memory.');
    const updated = now();
    if (action === 'delete') {
      db.prepare('UPDATE memory_entries SET supersedes_id = NULL WHERE supersedes_id = ?').run(id);
      db.prepare("DELETE FROM import_keys WHERE type = 'memory' AND local_id = ?").run(id);
      db.prepare('DELETE FROM memory_entries WHERE id = ?').run(id);
      return { deleted: true };
    }
    const status = action === 'verify' ? 'verified' : 'rejected';
    if (action !== 'correct' && entry.status !== 'pending') throw new Error('Memory entry is not pending.');
    db.prepare('UPDATE memory_entries SET status = ?, updated_at = ? WHERE id = ?').run(status, updated, id);
    if (action !== 'correct') return { id, status };
    const replacement = randomUUID();
    db.prepare('INSERT INTO memory_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(replacement, entry.scope, entry.project_id, entry.conversation_id, entry.kind, 'verified',
        content, entry.source, entry.source_message_id, id, updated, updated, entry.owner_account_id);
    return { id: replacement, status: 'verified', supersedes_id: id };
  });
}

function exportCanonical(db, file) {
  const fd = withPrivateUmask(() => fs.openSync(file, 'wx', 0o600));
  try {
    transaction(db, () => {
      const write = (type, row) => fs.writeFileSync(fd, JSON.stringify({ type, ...row }) + '\n');
      const scan = (sql, ...args) => {
        const statement = db.prepare(sql);
        return statement.iterate ? statement.iterate(...args) : statement.all(...args);
      };
      const blobs = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'artifact_blobs'").get();
      const attachments = blobs ? `SELECT a.*, coalesce(a.content, b.content) AS payload
        FROM attachments a LEFT JOIN artifact_sources s ON s.message_id = a.message_id
        LEFT JOIN artifact_blobs b ON b.sha256 = s.sha256 WHERE a.message_id = ? ORDER BY a.rowid` :
        'SELECT *, content AS payload FROM attachments WHERE message_id = ? ORDER BY rowid';
      for (const row of scan('SELECT * FROM provider_accounts ORDER BY rowid')) write('account', row);
      for (const row of scan('SELECT * FROM projects ORDER BY rowid')) write('project', row);
      for (const conversation of scan('SELECT * FROM conversations ORDER BY rowid')) {
        const match = db.prepare('SELECT mode, raw_json FROM matches WHERE id = ?').get(conversation.id);
        write('conversation', match ? { ...conversation, match } : conversation);
        for (const segment of scan('SELECT * FROM conversation_segments WHERE conversation_id = ? ORDER BY rowid', conversation.id)) {
          write('segment', segment);
          for (const message of scan('SELECT *, CAST(content AS BLOB) AS content FROM messages WHERE segment_id = ? ORDER BY rowid', segment.id)) {
            write('message', { ...message, content: Buffer.from(message.content).toString('utf8') });
            for (const { content, payload, ...row } of scan(attachments, message.id)) {
              write('attachment', { ...row, content_base64: payload === null ? null : Buffer.from(payload).toString('base64') });
            }
          }
        }
      }
      fs.writeFileSync(fd, '\n');
      for (const { owner_account_id, ...row } of scan('SELECT *, CAST(content AS BLOB) AS content FROM memory_entries ORDER BY rowid')) {
        write('memory', { ...row, content: Buffer.from(row.content).toString('utf8'), provider_account_id: owner_account_id });
      }
      for (const row of scan('SELECT * FROM checkpoints ORDER BY rowid')) {
        for (const key of checkpointFields) row[key] = JSON.parse(row[key]);
        write('checkpoint', row);
      }
      for (const { granted_at, ...row } of scan('SELECT * FROM access_grants ORDER BY rowid')) {
        write('grant', { id: JSON.stringify([row.provider_account_id, row.project_id]), ...row, created_at: granted_at });
      }
    }, true);
  } catch (err) {
    fs.closeSync(fd);
    fs.unlinkSync(file);
    throw err;
  }
  fs.closeSync(fd);
  return { exported: true };
}

module.exports = { compact, rebuildIndex, deleteConversation, changeMemory, exportCanonical };
