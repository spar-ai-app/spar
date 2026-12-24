'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { backupDatabase, now, sqlite, transaction, withPrivateUmask } = require('./store');
const { checkpointFields } = require('./continuity');
const { redactor, redactBytes } = require('./redact');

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

const rebuildIndexes = `
  INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
  INSERT INTO memory_entries_fts(memory_entries_fts) VALUES ('rebuild');
`;

function rebuildIndex(db) {
  transaction(db, () => db.exec(rebuildIndexes));
}

// Every place the hub stores free text: table, text columns, byte columns. IDs, native IDs, labels,
// names, checkpoint file paths and checkpoint source references identify things and stay as they are.
const redactTargets = [
  ['messages', ['content', 'raw_json'], []],
  ['matches', ['raw_json'], []],
  ['memory_entries', ['content', 'source'], []],
  ['checkpoints', ['objective', ...checkpointFields.filter(key => key !== 'source_refs' && key !== 'files')], []],
  ['conversations', ['title'], []],
  ['conversation_segments', ['native_title'], []],
  ['attachments', ['note'], ['content']],
  ['projects', ['instructions'], []],
  ['import_runs', ['problems'], []],
];

// Replaces credentials already stored in the hub. The report holds counts and names only.
// The replaced text and the rebuilt search indexes commit together or not at all. The private copy
// made before the first change is removed again when nothing was committed.
function redactHub(db, { dryRun = false } = {}) {
  const patterns = {};
  const rows = {};
  const redact = redactor({ counts: patterns });
  const file = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
  const prefix = path.basename(file) + '.';
  const existingBackups = fs.readdirSync(path.dirname(file), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.startsWith(prefix) && /\.(?:bak|partial)$/.test(entry.name))
    .map(entry => entry.name).sort();
  let unscanned = 0;
  let backup = null;
  const change = (table, assignments, values, rowid) => {
    rows[table] = (rows[table] || 0) + 1;
    if (dryRun) return;
    // One private copy, taken before the first change while this transaction holds the write lock.
    backup ??= withPrivateUmask(() => backupDatabase(sqlite(), file, 'pre-redact'));
    db.prepare(`UPDATE ${table} SET ${assignments} WHERE rowid = ?`).run(...values, rowid);
  };
  // Redaction is spar's own change: a match proven to have run here stays proven.
  const q = require('./quarantine');
  const proven = new Map();
  const notes = [];
  const matchOf = {
    matches: 'SELECT id FROM matches WHERE rowid = ?',
    messages: `SELECT s.conversation_id AS id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
      JOIN matches r ON r.id = s.conversation_id WHERE m.rowid = ?`
  };
  const remember = (table, rowid) => {
    if (dryRun) return;
    if (Object.hasOwn(matchOf, table)) {
      const id = db.prepare(matchOf[table]).get(rowid)?.id;
      if (id !== undefined && !proven.has(id)) proven.set(id, q.ranHere(db, id));
    } else if (table === 'attachments') {
      const row = db.prepare('SELECT id, note FROM attachments WHERE rowid = ?').get(rowid);
      if (row.note !== null && q.wroteNote(db, row.id, row.note)) notes.push(row.id);
    }
  };
  const work = () => {
    for (const [table, texts, blobs] of redactTargets) {
      // Read text as bytes: Node SQLite can cut TEXT short at a NUL.
      const columns = [...texts.map(column => `CAST(${column} AS BLOB) AS ${column}`), ...blobs];
      const page = db.prepare(`SELECT rowid AS n FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT 500`);
      const read = db.prepare(`SELECT ${table === 'matches' ? 'id, ' : ''}${columns.join(', ')} FROM ${table} WHERE rowid = ?`);
      for (let last = 0, found; (found = page.all(last)).length; last = found.at(-1).n) {
        for (const { n } of found) {
          // One row in memory at a time: a message or attachment can be hundreds of MiB.
          const row = read.get(n);
          const changed = [];
          for (const column of texts) {
            if (row[column] === null) continue;
            const text = Buffer.from(row[column]).toString('utf8');
            // A match keeps its own ID inside its record. Everything else in the record is redacted.
            const clean = table === 'matches' ? redact(text, { id: row.id }) : redact(text);
            if (clean !== text) changed.push([column, clean]);
          }
          for (const column of blobs) {
            if (row[column] === null) continue;
            const bytes = Buffer.from(row[column]);
            const clean = redactBytes(redact, bytes, () => { unscanned++; });
            if (clean !== bytes) changed.push([column, clean]);
          }
          if (changed.length) {
            remember(table, n);
            change(table, changed.map(([column]) => `${column} = ?`).join(', '), changed.map(([, value]) => value), n);
          }
        }
      }
    }
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'attachment_chunks'").get()) {
      unscanned += db.prepare('SELECT count(DISTINCT attachment_id) AS count FROM attachment_chunks').get().count;
    }
    // Hubs written before 0.1.4 kept the bytes of an unfinished session line next to the capture
    // cursor. Capture reads that line again from the file, so the stored bytes are dropped. Codex
    // keeps one line of session context in front of them.
    const tails = db.prepare(`
      SELECT s.rowid AS n, s.partial, a.provider FROM capture_state s
      JOIN provider_accounts a ON a.id = s.account_id WHERE length(s.partial) > 0
    `).all();
    for (const tail of tails) {
      const partial = Buffer.from(tail.partial);
      const keep = tail.provider === 'codex' ? partial.indexOf(10) + 1 : 0;
      if (keep === partial.length || (tail.provider === 'codex' && !keep)) continue;
      // Counted as a finding, so a dry run never reports nothing while a real run would change rows.
      patterns.unfinished_line = (patterns.unfinished_line || 0) + 1;
      change('capture_state', 'partial = CASE WHEN ? = 0 THEN zeroblob(0) ELSE substr(partial, 1, ?) END', [keep, keep], tail.n);
    }
    // Bytes staged from a paired computer were never scanned above. They are dropped here, in the same
    // transaction, so they are fetched again instead of being swapped in unredacted later.
    const stage = require('./sync-stage');
    const staged = stage.discardAll(db, { dryRun });
    if (staged) rows.file_stage_jobs = staged;
    // Saved send state describes the text before redaction, so it is dropped too and files are hashed again.
    const sends = stage.discardSends(db, { dryRun });
    if (sends) rows.file_send_jobs = sends;
    // The old text is still in the index until it is rewritten. Rebuilding inside this transaction
    // leaves no moment where the tables are clean and the index is not, and no second wait for the
    // write lock that another hub session could win.
    if (!dryRun) db.exec(rebuildIndexes);
    for (const [id, was] of proven) if (was) q.markMatch(db, id);
    for (const id of notes) q.markNote(db, id, db.prepare('SELECT note FROM attachments WHERE id = ?').get(id).note);
  };
  try {
    transaction(db, work, dryRun);
  } catch (error) {
    // Nothing was committed, so the copy would only be one more place that holds the original text.
    if (backup) {
      try {
        fs.rmSync(backup, { force: true });
      } catch {
        error.message += ` Nothing was changed. A backup that holds the original text was left at ${backup}. Delete it.`;
      }
    }
    throw error;
  }

  const report = {
    dry_run: dryRun,
    found: Object.values(patterns).reduce((sum, count) => sum + count, 0),
    patterns: Object.fromEntries(Object.entries(patterns).sort(([a], [b]) => a.localeCompare(b))),
    rows,
    backup,
    existing_backups: existingBackups,
    ...(unscanned ? { unscanned_attachments: unscanned } : {}),
  };
  if (dryRun) return report;
  // The redaction is committed. Old text can remain in freed pages and in the WAL until compaction,
  // so a failure here is reported next to the counts and the backup path instead of thrown.
  try {
    report.compacted = compact(db);
  } catch (error) {
    report.compacted = null;
    report.compact_error = error.message;
  }
  return report;
}

function deleteConversation(db, id) {
  return transaction(db, () => removeConversation(db, id));
}

// Call inside a write transaction.
function removeConversation(db, id) {
  if (!db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(id)) throw new Error('Unknown conversation.');
  const match = db.prepare(`SELECT json_extract(raw_json, '$.status') AS status FROM matches WHERE id = ?`).get(id);
  if (match?.status === 'running') throw new Error('Wait for the match to finish.');
  if (match) {
    const { hasPendingMatch, removePendingStages } = require('./matches');
    if (hasPendingMatch(db, id)) throw new Error('Finish importing pending match history before deleting it.');
    removePendingStages(db, id);
  }
  require('./sync-data').preserveDeleteKey(db, 'conversations', id);
  require('./quarantine').forget(db, id);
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
}

function changeMemory(db, id, action, content) {
  return transaction(db, () => {
    const entry = db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id);
    if (!entry) throw new Error('Unknown memory.');
    const updated = now();
    if (action === 'delete') {
      require('./sync-data').preserveDeleteKey(db, 'memory_entries', id);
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
      const chunks = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'attachment_chunks'").get()
        ? db.prepare('SELECT content FROM attachment_chunks WHERE attachment_id = ? ORDER BY position') : null;
      const blobs = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'artifact_blobs'").get();
      const fileGrant = db.prepare(`SELECT NOT ${require('./quarantine').heldAttachment('?')} AS released FROM attachment_trust t WHERE attachment_id = ?`);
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
          for (const { local_only, released, ...message } of scan(`
            SELECT m.*, CAST(m.content AS BLOB) AS content, l.message_id IS NOT NULL AS local_only,
              ${require('./quarantine').released} AS released
            FROM messages m LEFT JOIN local_only_messages l ON l.message_id = m.id
            WHERE m.segment_id = ? ORDER BY m.rowid
          `, segment.id)) {
            write('message', { ...message, content: Buffer.from(message.content).toString('utf8'),
              ...(!released && { trust: 'quarantined' }), ...(local_only ? { local_only: true } : {}) });
            for (const { content, payload, ...row } of scan(attachments, message.id)) {
              if (!fileGrant.get(released, row.id)?.released) row.trust = 'quarantined';
              let streamed = false;
              for (const { content: part } of chunks?.iterate(row.id) ?? []) {
                if (!streamed) {
                  const header = JSON.stringify({ type: 'attachment', ...row });
                  fs.writeFileSync(fd, header.slice(0, -1) + ',"content_base64":"');
                  streamed = true;
                }
                fs.writeFileSync(fd, Buffer.from(part).toString('base64'));
              }
              if (streamed) fs.writeFileSync(fd, '"}\n');
              else write('attachment', { ...row, content_base64: payload === null ? null : Buffer.from(payload).toString('base64') });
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

module.exports = { compact, rebuildIndex, redactHub, deleteConversation, removeConversation, changeMemory, exportCanonical };
