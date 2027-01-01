'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { transaction } = require('./store');
const sources = Object.freeze(['chatgpt-web', 'claude-web', 'gemini-web', 'app-capture', 'codex-capture', 'claude-code-capture', 'gemini-cli-capture']);
function tableExists(db, name) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !== undefined;
}
function watermark(db) {
  if (!tableExists(db, 'history_arrival') || !tableExists(db, 'sqlite_sequence')) return 0;
  return db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'history_arrival'").get()?.seq ?? 0;
}
function hasKeptSource(db) {
  return !!db.prepare("SELECT 1 FROM pragma_table_info('history_arrival') WHERE name = 'kept_source'").get();
}
// Capture the release before the title triggers revoke it. Deletion alone proves no rename.
const renameTrigger = `CREATE TRIGGER history_arrival_lost BEFORE UPDATE OF title ON conversations
  WHEN new.title IS NOT old.title AND EXISTS (SELECT 1 FROM history_standing) BEGIN
    INSERT INTO history_arrival (message_id, kept, kept_source)
      SELECT m.id, 1, h.source FROM conversation_segments s
      JOIN main.messages m ON m.segment_id = s.id
      JOIN history_trust h ON h.message_id = m.id
      JOIN history_standing enabled ON enabled.source = h.source
      WHERE s.conversation_id = old.id AND h.trust = 'released'
      ON CONFLICT(message_id) DO NOTHING;
  END`;
function installed(db) {
  const triggers = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name IN ('history_arrival_new', 'history_arrival_edit', 'history_arrival_lost')").all();
  return triggers.length === 3 && triggers.some(t => t.sql === renameTrigger)
    && tableExists(db, 'history_standing') && hasKeptSource(db);
}
function install(db, upgrading = () => {}, { readOnly = false } = {}) {
  if (readOnly || installed(db)) return;
  transaction(db, () => {
    if (installed(db)) return;
    upgrading();
    db.exec(`CREATE TABLE IF NOT EXISTS history_standing (source TEXT PRIMARY KEY NOT NULL, after INTEGER NOT NULL)`);
    db.exec(`CREATE TABLE IF NOT EXISTS history_arrival (seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON UPDATE CASCADE ON DELETE CASCADE, kept INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT (unixepoch()), kept_source TEXT)`);
    if (!hasKeptSource(db)) db.exec('ALTER TABLE history_arrival ADD COLUMN kept_source TEXT');
    // The old deletion trigger could queue withdrawals as well as renames.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'history_arrival_lost' AND tbl_name = 'history_trust'").get()) {
      db.exec('UPDATE history_arrival SET kept_source = NULL WHERE kept = 1');
    }
    db.exec('DROP TRIGGER IF EXISTS history_arrival_lost');
    db.exec(renameTrigger);
    // Nothing is queued while every source is off, and switching on can never release older messages.
    db.exec(`CREATE TRIGGER IF NOT EXISTS history_arrival_new AFTER INSERT ON messages WHEN EXISTS (SELECT 1 FROM history_standing) BEGIN INSERT INTO history_arrival (message_id) VALUES (new.id) ON CONFLICT(message_id) DO NOTHING; END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS history_arrival_edit AFTER UPDATE OF content ON messages WHEN new.content IS NOT old.content AND EXISTS (SELECT 1 FROM history_standing) BEGIN DELETE FROM history_arrival WHERE message_id = new.id; INSERT INTO history_arrival (message_id) VALUES (new.id); END`);
    if (!installed(db)) throw new Error('Release on arrival upgrade failed.');
  });
}
// The web sync writes each import into a new private folder of its own, ~/.spar/websync/.run-*, and removes it afterwards.
// A file that only has the same name lies elsewhere.
function fromWebsync(file, fd) {
  if (process.env.SPAR_PLAYER || path.basename(file) !== 'websync.jsonl') return false;
  try {
    const run = fs.realpathSync(path.dirname(path.resolve(file)));
    if (!path.basename(run).startsWith('.run-') || path.dirname(run) !== fs.realpathSync(path.join(os.homedir(), '.spar', 'websync'))) return false;
    const opened = fs.fstatSync(fd, { bigint: true });
    const entry = fs.lstatSync(path.join(run, 'websync.jsonl'), { bigint: true });
    if (!opened.isFile() || !entry.isFile() || opened.nlink !== 1n || entry.nlink !== 1n || opened.dev !== entry.dev) return false;
    // Without a file number nothing proves that both are the same file.
    return opened.ino !== 0n && opened.ino === entry.ino;
  } catch { return false; }
}
function settle(db, { websyncAfter = null } = {}) {
  if (!tableExists(db, 'history_arrival')) return 0;
  if (!db.prepare('SELECT 1 FROM history_arrival LIMIT 1').get()) return 0;
  // Earlier upgrade steps can settle before install has upgraded the queue.
  if (!installed(db)) return 0;
  const quarantine = require('./quarantine');
  // A capture writes its run record last, and only that names the source.
  const waiting = `rev.capture_run IS NOT NULL AND rev.capture_run NOT IN ('sync', 'app') AND NOT EXISTS (SELECT 1 FROM import_runs r WHERE r.id = rev.capture_run)`;
  // A name or a piece from another computer keeps the chat's messages held.
  const rows = db.prepare(`SELECT m.id, (${quarantine.source}) AS source, a.provider AS provider, q.seq, q.kept, q.kept_source FROM history_arrival q CROSS JOIN main.messages m ON m.id = q.message_id JOIN conversation_segments s ON s.id = m.segment_id JOIN provider_accounts a ON a.id = s.provider_account_id ${quarantine.sourceRevision} LEFT JOIN history_trust h ON h.message_id = m.id WHERE h.trust IS NOT 'released' AND rev.capture_run IS NOT 'sync' AND NOT (${waiting}) AND q.at > unixepoch() - 86400 AND NOT (${quarantine.incoming('messages', 'm.id')}) AND NOT (${quarantine.incoming('conversations', 's.conversation_id')}) AND NOT (${quarantine.incoming('conversation_segments', 's.id')})`).all();
  let standing = new Map();
  if (tableExists(db, 'history_standing')) {
    standing = new Map(db.prepare('SELECT source, after FROM history_standing').all().map((r) => [r.source, r.after]));
  }
  const clearAttachments = db.prepare('UPDATE attachment_trust SET released = 0 WHERE attachment_id IN (SELECT id FROM attachments WHERE message_id = ?)');
  const releaseMessage = db.prepare(`INSERT OR REPLACE INTO history_trust VALUES (?, ?, 'released')`);
  let released = 0;
  for (const row of rows) {
    const freshWebsync = websyncAfter !== null && row.seq > websyncAfter;
    const webSource = row.provider + '-web';
    const source = row.source === 'export' && ['chatgpt', 'claude', 'gemini'].includes(row.provider)
      ? webSource : row.source;
    if (row.kept && row.kept_source !== source) continue;
    if (!standing.has(source) || !sources.includes(source)) continue;
    // A label in a file proves nothing. Web chats count only from the web sync's own file.
    if (!row.kept && row.seq <= standing.get(source)) continue;
    if (['chatgpt-web', 'claude-web', 'gemini-web'].includes(source) && !row.kept && !freshWebsync) continue;
    clearAttachments.run(row.id);
    releaseMessage.run(row.id, source);
    released++;
  }
  // A capture that was stopped never writes its record. After a day its messages just stay held.
  db.prepare(`DELETE FROM history_arrival WHERE message_id NOT IN (SELECT rev.message_id FROM history_revision rev JOIN history_arrival q ON q.message_id = rev.message_id WHERE ${waiting} AND q.at > unixepoch() - 86400)`).run();
  return released;
}
function set(db, source, on) {
  if (!sources.includes(source)) throw Error('Unknown history source. Choose one of: ' + sources.join(', '));
  transaction(db, () => {
    settle(db);
    if (on) {
      if (db.prepare('SELECT 1 FROM history_standing WHERE source = ?').get(source)) return;
      // What waits now came before the owner said yes.
      const after = watermark(db);
      db.prepare('INSERT OR REPLACE INTO history_standing VALUES (?, ?)').run(source, after);
    } else {
      db.prepare('DELETE FROM history_standing WHERE source = ?').run(source);
    }
  });
}
function list(db) {
  let standing = new Set();
  if (tableExists(db, 'history_standing')) {
    standing = new Set(db.prepare('SELECT source FROM history_standing').all().map((r) => r.source));
  }
  return sources.map((source) => ({ source, standing: standing.has(source) }));
}
function cancel(db, conversation) {
  if (!tableExists(db, 'history_arrival')) return;
  db.prepare(`DELETE FROM history_arrival WHERE message_id IN (SELECT m.id FROM main.messages m JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ?)`).run(conversation);
}
function recover(db) {
  if (!tableExists(db, 'history_arrival')) return;
  if (!db.prepare('SELECT 1 FROM history_arrival LIMIT 1').get()) return;
  transaction(db, () => {});
}

module.exports = { sources, install, settle, set, list, cancel, recover, watermark, fromWebsync };
