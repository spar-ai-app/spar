'use strict';

const { transaction, now } = require('./store');

// Source labels describe the archive. They never authorize release.
const source = `CASE
  WHEN a.provider IN ('chatgpt-web','gemini-web','claude-web') THEN a.provider
  WHEN s.imported_from = 'spar-app' THEN 'app-capture'
  WHEN s.imported_from IN ('chatgpt-web','gemini-web','claude-web') THEN s.imported_from
  WHEN s.imported_from IN ('codex-capture','claude-code-capture','gemini-cli-capture') THEN s.imported_from
  WHEN s.imported_from IN ('codex','claude-code','gemini-cli') THEN s.imported_from || '-capture'
  WHEN a.provider IN ('codex','claude-code') AND s.imported_from LIKE '%.jsonl' THEN a.provider || '-capture'
  WHEN a.provider = 'gemini' AND s.imported_from LIKE '%.db' THEN 'gemini-cli-capture'
  WHEN a.provider IN ('chatgpt','gemini','claude') AND
    (s.imported_from LIKE '%websync%' OR s.imported_from LIKE '%-web%') THEN a.provider || '-web'
  WHEN s.imported_from IS NULL THEN 'sync'
  ELSE 'export' END`;

const history = `SELECT m.id AS message_id, s.conversation_id,
    coalesce(h.source, ${source}) AS source, coalesce(h.trust, 'quarantined') AS trust
  FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
  JOIN provider_accounts a ON a.id = s.provider_account_id
  LEFT JOIN history_trust h ON h.message_id = m.id`;

const localRuns = `INSERT OR IGNORE INTO history_trust
      SELECT m.id, 'spar-run', 'released' FROM conversation_segments s JOIN matches r ON r.id = s.conversation_id
      JOIN messages m ON m.segment_id = s.id
      WHERE s.imported_from = 'spar-match' AND instr(s.native_id, 'spar-match:' || r.id || ':') = 1
        AND (m.native_id IS NULL OR m.native_id LIKE 'artifact:%')
        AND CASE WHEN json_valid(r.raw_json) THEN json_extract(r.raw_json, '$.sync_origin') IS NULL ELSE 0 END
        AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = m.id)`;

// Additive like attachment_keys. Older v12 writers maintain this index too.
function installIndex(db) {
  db.exec('CREATE INDEX IF NOT EXISTS import_local ON import_keys(type, local_id)');
}

function migrate(db) {
  installIndex(db);
  // local_id is NOT NULL and the join excludes NULL match IDs. A nullable TEXT
  // message primary key passed NOT IN only with an empty set. markRun already requires m.id = ?.
  db.exec(`
    CREATE TABLE IF NOT EXISTS history_trust (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      source TEXT NOT NULL, trust TEXT NOT NULL CHECK(trust IN ('quarantined','released'))
    );
    CREATE TABLE IF NOT EXISTS history_release_log (
      released_at TEXT NOT NULL, conversation_id TEXT, source TEXT, messages INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS history_insert AFTER INSERT ON messages BEGIN
      DELETE FROM history_trust WHERE message_id = new.id;
    END;
    CREATE TRIGGER IF NOT EXISTS history_edit AFTER UPDATE OF content, segment_id ON messages
      WHEN new.content IS NOT old.content OR new.segment_id IS NOT old.segment_id BEGIN
      DELETE FROM history_trust WHERE message_id = new.id;
    END;
    CREATE TRIGGER IF NOT EXISTS history_title AFTER UPDATE OF title ON conversations
      WHEN new.title IS NOT old.title BEGIN
      DELETE FROM history_trust WHERE message_id IN (
        SELECT m.id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
        WHERE s.conversation_id = new.id);
    END;
    CREATE TRIGGER IF NOT EXISTS history_segment AFTER UPDATE OF conversation_id, native_title, provider_account_id ON conversation_segments
      WHEN new.conversation_id IS NOT old.conversation_id OR new.native_title IS NOT old.native_title
        OR new.provider_account_id IS NOT old.provider_account_id BEGIN
      DELETE FROM history_trust WHERE message_id IN (
        SELECT id FROM messages WHERE segment_id = new.id);
    END;
    ${localRuns}
        AND (m.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'message'));
  `);
}

function markRun(db, id) {
  db.prepare(localRuns + ' AND m.id = ?').run(id);
}

function counts(db) {
  return db.prepare(`SELECT source, sum(trust = 'quarantined') AS held, sum(trust = 'released') AS ready
    FROM (${history}) GROUP BY source ORDER BY source`).all();
}

function marker(db, id) {
  const rows = db.prepare(`SELECT DISTINCT source, trust FROM (${history}) WHERE conversation_id = ?`).all(id);
  if (!rows.length) {
    const match = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(id);
    if (match && !JSON.parse(match.raw_json).sync_origin &&
        !db.prepare("SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = ?").get(id)) {
      return { source: 'spar-run', trust: 'released' };
    }
  }
  const sources = new Set(rows.map(row => row.source));
  return { source: sources.size > 1 ? 'mixed' : rows[0]?.source ?? 'unknown',
    trust: rows.length && rows.every(row => row.trust === 'released') ? 'released' : 'quarantined' };
}

function release(db, conversation, sourceName) {
  return transaction(db, () => {
    const selected = history + (sourceName ? ` WHERE coalesce(h.source, ${source}) = ?` : ' WHERE s.conversation_id = ?');
    const target = sourceName || conversation;
    if (!db.prepare(`SELECT 1 FROM (${selected})`).get(target)) throw new Error('Unknown conversation or history source.');
    const { changes } = db.prepare(`INSERT OR REPLACE INTO history_trust
      SELECT message_id, source, 'released' FROM (${selected}) WHERE trust = 'quarantined'`).run(target);
    db.prepare('INSERT INTO history_release_log VALUES (?, ?, ?, ?)').run(now(), conversation ?? null, sourceName ?? null, changes);
    return { released: changes };
  });
}

module.exports = { source, counts, installIndex, migrate, markRun, marker, release };
