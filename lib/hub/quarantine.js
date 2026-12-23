'use strict';

const { transaction, now } = require('./store');

// Sync advances a message's version without replacing its text. Checkpoints can change.
const foreign = column => `(sv.${column} IS NOT sc.device AND NOT EXISTS (
  SELECT 1 FROM local_sync_devices d WHERE d.device = sv.${column}))`;
const incoming = (entity, id) => `EXISTS (SELECT 1 FROM sync_versions sv
  LEFT JOIN sync_config sc ON sc.singleton = 1
  WHERE sv.entity = '${entity}' AND sv.id = ${id}
    AND (${foreign('origin')}${entity === 'checkpoints' ? ' OR ' + foreign('device') : ''}))`;

// Source labels describe the archive. They never authorize release.
const sourceRevision = 'LEFT JOIN history_revision rev ON rev.message_id = m.id';
const webSources = "('chatgpt-web','gemini-web','claude-web')";
// The web name of a segment, or NULL. Imports and older captures share this rule.
// Either a web name of the account's own provider, or a file named websync.jsonl. Both compare case.
const webName = `CASE WHEN s.imported_from IN ${webSources} AND s.imported_from IN (a.provider, a.provider || '-web')
    THEN s.imported_from
  WHEN a.provider IN ('chatgpt','gemini','claude') AND (s.imported_from = 'websync.jsonl'
    OR substr(s.imported_from, -14) IN ('/websync.jsonl', '\\websync.jsonl')) THEN a.provider || '-web' END`;
const source = `CASE
  WHEN EXISTS (SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = m.id)
    THEN coalesce(${webName}, 'export')
  WHEN rev.capture_run = 'sync' OR ${incoming('messages', 'm.id')} THEN 'sync'
  WHEN rev.capture_run = 'app' THEN 'app-capture'
  WHEN a.provider IN ${webSources} THEN a.provider
  WHEN rev.capture_run IS NOT NULL THEN coalesce((SELECT CASE i.format WHEN 'gemini' THEN 'gemini-cli-capture'
    WHEN 'codex' THEN 'codex-capture' WHEN 'claude-code' THEN 'claude-code-capture' END
    FROM import_runs i WHERE i.id = rev.capture_run), 'export')
  WHEN EXISTS (SELECT 1 FROM import_keys WHERE type = 'segment' AND local_id = s.id) THEN 'export'
  -- Older captures have no run ID. Keep their original labels.
  WHEN s.imported_from = 'spar-app' THEN 'app-capture'
  WHEN s.imported_from IN ('codex-capture','claude-code-capture','gemini-cli-capture') THEN s.imported_from
  WHEN s.imported_from IN ('codex','claude-code','gemini-cli') THEN s.imported_from || '-capture'
  WHEN a.provider IN ('codex','claude-code') AND s.imported_from LIKE '%.jsonl' THEN a.provider || '-capture'
  WHEN a.provider = 'gemini' AND s.imported_from LIKE '%.db' THEN 'gemini-cli-capture'
  WHEN ${webName} IS NOT NULL THEN ${webName}
  WHEN s.imported_from IS NULL THEN 'sync'
  ELSE 'export' END`;

const historyQuery = access => `SELECT m.id AS message_id, s.conversation_id,
    CASE WHEN ${access} THEN CASE WHEN h.source = 'spar-run' THEN h.source ELSE ${source} END END AS source, coalesce(h.trust, 'quarantined') AS trust
  FROM main.messages m JOIN conversation_segments s ON s.id = m.segment_id
  JOIN provider_accounts a ON a.id = s.provider_account_id
  ${sourceRevision}
  LEFT JOIN history_trust h ON h.message_id = m.id`;
const history = historyQuery('1');

const localSelect = `
      SELECT m.id, 'spar-run', 'released' FROM conversation_segments s JOIN matches r ON r.id = s.conversation_id
      JOIN main.messages m ON m.segment_id = s.id
      WHERE s.imported_from = 'spar-match' AND instr(s.native_id, 'spar-match:' || r.id || ':') = 1
        AND (m.native_id IS NULL OR m.native_id LIKE 'artifact:%')
        AND CASE WHEN json_valid(r.raw_json) THEN json_extract(r.raw_json, '$.sync_origin') IS NULL ELSE 0 END
        AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = m.id)`;

const localRuns = 'INSERT OR IGNORE INTO history_trust ' + localSelect;

function install(db) {
  require('./history-files').install(db, localSelect);
  // Older writers insert four values by position into history_release_log.
  db.exec(`CREATE TABLE IF NOT EXISTS history_release_counts (
    log_id INTEGER PRIMARY KEY, files INTEGER NOT NULL, checkpoints INTEGER NOT NULL)`);
  // A table of its own: older writers also insert into the counts table by position.
  db.exec(`CREATE TABLE IF NOT EXISTS history_release_targets (
    log_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, checkpoint_id TEXT)`);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='history_segment' AND sql LIKE '%history_revision%'").get()) return;
  transaction(db, () => {
    // Upgrade existing v12 hubs too. A sibling segment could otherwise keep the new name visible.
    db.exec(`
      CREATE INDEX IF NOT EXISTS segments_by_conversation ON conversation_segments(conversation_id, id);
      DROP TRIGGER IF EXISTS history_segment;
      CREATE TRIGGER history_segment AFTER UPDATE OF conversation_id, native_title, provider_account_id ON conversation_segments
      WHEN new.conversation_id IS NOT old.conversation_id OR new.native_title IS NOT old.native_title
        OR new.provider_account_id IS NOT old.provider_account_id BEGIN
        DELETE FROM history_trust WHERE message_id IN (
          SELECT m.id FROM main.messages m JOIN conversation_segments s ON s.id = m.segment_id
          WHERE s.conversation_id IN (old.conversation_id, new.conversation_id));
        INSERT INTO history_revision SELECT m.id, hex(randomblob(16)), NULL
          FROM main.messages m JOIN conversation_segments s ON s.id = m.segment_id
          WHERE s.conversation_id IN (old.conversation_id, new.conversation_id)
          ON CONFLICT(message_id) DO UPDATE SET revision = excluded.revision;
      END;
    `);
  });
}

function markArtifact(db, messageId, attachmentId) {
  db.prepare(`UPDATE attachment_trust SET released = 1 WHERE attachment_id = ?
    AND EXISTS (${localSelect} AND m.id = ? AND m.id = (SELECT message_id FROM attachments WHERE id = attachment_id))
    AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'attachment' AND local_id = ?)`)
    .run(attachmentId, messageId, attachmentId);
}

// Additive like attachment_keys. Older v12 writers maintain this index too.
function installIndex(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS import_local ON import_keys(type, local_id);
    CREATE INDEX IF NOT EXISTS history_activity ON messages(segment_id, created_at, id);`);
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
        SELECT m.id FROM main.messages m JOIN conversation_segments s ON s.id = m.segment_id
        WHERE s.conversation_id = new.id);
    END;
    ${localRuns}
        AND (m.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'message'));
  `);
}

function markRun(db, id) {
  db.prepare(localRuns + ' AND m.id = ?').run(id);
}

const releasedFor = alias => `EXISTS (SELECT 1 FROM history_trust h WHERE h.message_id = ${alias}.id AND h.trust = 'released')`;
const released = releasedFor('m');

const heldAttachment = (messageReleased = released) => `(t.released IS NOT 1 OR NOT (${messageReleased}))`;

// saveArtifacts identifies the source by checksum and hashed path. A sibling
// with identical bytes is still a different file. Ambiguous links fail closed.
const visibleText = `(coalesce(m.native_id,'') NOT LIKE 'artifact:%' OR (
  SELECT count(*) = 1 AND max(${heldAttachment()}) = 0 FROM attachments
  LEFT JOIN attachment_trust t ON t.attachment_id = attachments.id
  WHERE attachments.message_id = m.id AND attachments.kind = 'spar-file'
    AND CASE WHEN json_valid(attachments.note) AND json_type(attachments.note, '$.path') = 'text' THEN
      m.native_id = 'artifact:' || json_extract(attachments.note, '$.sha256') || ':' || spar_sync_hash(json_extract(attachments.note, '$.path'))
    END))`;
const searchable = `${released} AND ${visibleText}`;

function held(db, conversation, remote = false) {
  const count = db.prepare(`SELECT count(*) n FROM main.messages m JOIN conversation_segments s ON s.id = m.segment_id
    JOIN attachments f ON f.message_id = m.id LEFT JOIN attachment_trust t ON t.attachment_id = f.id
    WHERE s.conversation_id = ? AND ${heldAttachment(released)} ${remote ? 'AND ' + require('./search').sharedHistory : ''}`).get(conversation).n;
  return count ? { held_attachments: count } : {};
}

function counts(db) {
  return db.prepare(`SELECT source, sum(trust = 'quarantined') AS held, sum(trust = 'released') AS ready
    FROM (${history}) GROUP BY source ORDER BY source`).all();
}

function status(db, output) {
  const files = db.prepare(`SELECT r.source, count(*) n FROM (${history}) r
    JOIN attachments f ON f.message_id = r.message_id LEFT JOIN attachment_trust t ON t.attachment_id = f.id
    WHERE ${heldAttachment("r.trust = 'released'")} GROUP BY r.source`).all();
  for (const row of counts(db)) {
    const held = files.find(file => file.source === row.source)?.n ?? 0;
    output(`History ${row.source} | Messages held ${row.held}, released ${row.ready} | Attachments held ${held}`);
    if (held) output(`Older files stay held after upgrade until you run spar history release --source ${row.source}.`);
  }
}

// Use the underlying messages even on the recall connection, whose view hides held rows.
const titleMessages = `FROM main.conversation_segments ts JOIN main.messages tm ON tm.segment_id = ts.id
  WHERE ts.conversation_id = c.id`;
const emptyLocalMatch = `EXISTS (SELECT 1 FROM matches tr WHERE tr.id = c.id
    AND CASE WHEN json_valid(tr.raw_json) THEN json_extract(tr.raw_json, '$.sync_origin') IS NULL ELSE 0 END)
  AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = c.id)
  AND NOT EXISTS (SELECT 1 ${titleMessages})`;
// Compare the first readable message with the original first, even in pinned recall.
const firstDate = condition => `(SELECT CASE WHEN m.id = (
    SELECT tm.id ${titleMessages} ORDER BY ts.created_at, ts.rowid, tm.position, tm.rowid LIMIT 1
  ) THEN c.created_at ELSE m.created_at END
  FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
  WHERE s.conversation_id = c.id AND ${condition}
  ORDER BY s.created_at, s.rowid, m.position, m.rowid LIMIT 1)`;
const segmentDate = readable => `(SELECT min(m.created_at) FROM messages m
  WHERE m.segment_id = s.id AND ${readable})`;

// Walk history_activity backwards only to the first readable row of each segment.
const latestDate = (condition = released) => `coalesce((
  SELECT max((SELECT m.created_at FROM messages m WHERE m.segment_id = s.id AND ${condition}
    ORDER BY m.created_at DESC LIMIT 1)) FROM conversation_segments s WHERE s.conversation_id = c.id), CASE WHEN ${emptyLocalMatch} THEN c.created_at END)`;
function readerDates(db, id, condition, params = []) {
  return db.prepare(`SELECT coalesce(${firstDate(condition)}, c.created_at) AS created_at,
    coalesce(${latestDate(condition)}, c.created_at) AS updated_at
    FROM conversations c WHERE c.id = ?`).get(...params, ...params, id);
}

const visibleTitle = `(EXISTS (SELECT 1 ${titleMessages} AND EXISTS (
    SELECT 1 FROM history_trust th WHERE th.message_id = tm.id AND th.trust = 'released'))
  OR (${emptyLocalMatch}))`;

// Canonical imports can copy the account and source label. Check both keys,
// including messages imported into an existing local segment.
const ownMessage = alias => `(s.provider_account_id = ? AND s.imported_from = 'spar-app'
  AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'segment' AND local_id = s.id)
  AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = ${alias}.id)
  AND NOT ${incoming('messages', alias + '.id')}
  AND NOT EXISTS (SELECT 1 FROM history_revision v WHERE v.message_id = ${alias}.id AND v.capture_run <> 'app'))`;
const readableMessage = readerMessage(false);
const ownChat = `EXISTS (SELECT 1 FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
  WHERE s.conversation_id = c.id AND ${ownMessage('m')})`;
const readableTitle = `(${visibleTitle} OR ${ownChat})`;

// The account exception binds one parameter. A player passes null.
function readerMessage(remote, account = true, alias = 'm') {
  const base = account ? `(${releasedFor(alias)} OR ${ownMessage(alias)})` : releasedFor(alias);
  if (!remote) return base;
  return `${base} AND ${require('./search').sharedHistoryFor(alias)}`;
}

// Prompts can cache a reply's model even when sync has removed the segment label.
const readerModel = "CASE WHEN m.role = 'assistant' THEN m.model END";

function readerTitle(remote, account = true) {
  if (!remote) return account ? readableTitle : visibleTitle;
  // Local file copies do not turn an otherwise empty public match into a private chat.
  return `((EXISTS (SELECT 1 FROM matches r WHERE r.id = c.id
    AND json_extract(r.raw_json, '$.sync_origin') IS NULL AND json_extract(r.raw_json, '$.local_only') IS NOT 1)
    AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = c.id)
    AND NOT EXISTS (SELECT 1 ${titleMessages} AND (ts.imported_from IS NOT 'spar-match'
      OR coalesce(tm.native_id, '') NOT LIKE 'artifact:%' OR NOT EXISTS (
        SELECT 1 FROM history_trust h WHERE h.message_id = tm.id AND h.source = 'spar-run' AND h.trust = 'released'))))
    OR EXISTS (
    SELECT 1 FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
    WHERE s.conversation_id = c.id AND ${readerMessage(remote, account)}))`;
}

// Only project this after authorizing the chat or message. Pre-revision saves
// have no row until an edit. A later append cannot vouch for the original title.
const displayTitle = `CASE WHEN ${visibleTitle} OR (
  NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = c.id)
  AND NOT EXISTS (SELECT 1 ${titleMessages} AND EXISTS (
    SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = tm.id))
  AND EXISTS (SELECT 1 FROM conversation_segments app JOIN messages saved ON saved.segment_id = app.id
    LEFT JOIN history_revision v ON v.message_id = saved.id
    WHERE app.conversation_id = c.id AND NOT ${incoming('messages', 'saved.id')} AND (v.message_id IS NULL OR
      (v.capture_run = 'app' AND v.revision GLOB 'app-title:*'))
    AND NOT EXISTS (SELECT 1 FROM conversation_segments sibling
      WHERE sibling.conversation_id = c.id AND sibling.id <> app.id)))
  THEN c.title ELSE 'Your saved chat (title held)' END`;

// Plans have no archive yet. Once saved, a run follows its match's visibility.
const visibleRun = (remote = false) => `(NOT EXISTS (SELECT 1 FROM matches m WHERE m.id = r.id)
  OR EXISTS (SELECT 1 FROM main.conversations c WHERE c.id = r.id AND ${readerTitle(remote, false)}))`;

function titleVisible(db, id) {
  return Boolean(db.prepare(`SELECT 1 FROM main.conversations c WHERE c.id = ? AND ${visibleTitle}`).get(id));
}

function heldTitles(db, { sql, params }, accountId, remote = false) {
  const visible = readerTitle(remote, accountId != null);
  const shared = remote ? `AND (NOT EXISTS (SELECT 1 ${titleMessages}) OR EXISTS (
    SELECT 1 FROM main.messages m JOIN conversation_segments s ON s.id = m.segment_id
    WHERE s.conversation_id = c.id AND ${require('./search').sharedHistory}))` : '';
  const { n } = db.prepare(`SELECT count(*) n FROM main.conversations c
    WHERE (${sql}) ${shared} AND NOT ${visible}`).get(...params, ...(accountId == null ? [] : [accountId]));
  return n + ' held conversation' + (n === 1 ? '' : 's') + '.';
}

function marker(db, id, reader, remote = false) {
  const query = reader === undefined ? history : historyQuery(readerMessage(remote)) +
    (remote ? ' WHERE ' + require('./search').sharedHistory : '');
  const rows = db.prepare(`SELECT DISTINCT source, trust FROM (${query}) WHERE conversation_id = ?`)
    .all(...(reader === undefined ? [] : [reader]), id);
  if (!rows.length && db.prepare(`SELECT 1 FROM main.conversations c WHERE c.id = ? AND ${emptyLocalMatch}`).get(id)) {
    return { source: 'spar-run', trust: 'released' };
  }
  const sources = new Set(rows.map(row => row.source).filter(Boolean));
  return { source: sources.size > 1 ? 'mixed' : sources.values().next().value ?? 'unknown',
    trust: rows.length && rows.every(row => row.trust === 'released') ? 'released' : 'quarantined' };
}

// A later edit can come back from a peer with this machine as the original author.
const externalCheckpoint = `(${incoming('checkpoints', 'k.id')} OR EXISTS (
  SELECT 1 FROM import_keys WHERE type = 'checkpoint' AND local_id = k.id))`;

function fingerprintOf(row) {
  return require('node:crypto').createHash('sha256').update(JSON.stringify(row)).digest('hex');
}

function checkpointApproved(db, row) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='checkpoint_trust'").get()) return false;
  return db.prepare('SELECT revision FROM checkpoint_trust WHERE id = ?').get(row.id)?.revision === fingerprintOf(row);
}

function pendingCheckpoints(db, conversation, checkpointOnly = false) {
  if (checkpointOnly) {
    const row = db.prepare(`SELECT k.* FROM checkpoints k WHERE k.id = ? AND ${externalCheckpoint}`).get(conversation);
    return row && !checkpointApproved(db, row) ? [row] : [];
  }
  return db.prepare(`SELECT k.* FROM main.conversations c JOIN checkpoints k
    ON k.project_id = c.project_id AND k.conversation_id = c.id
    WHERE c.id = ? AND ${externalCheckpoint}
    UNION ALL SELECT k.* FROM checkpoints k WHERE k.id = ? AND k.conversation_id IS NULL
      AND k.project_id IS NOT NULL AND ${externalCheckpoint}
      AND NOT EXISTS (SELECT 1 FROM main.conversations WHERE id = k.id)`).all(conversation, conversation)
    .filter(row => !checkpointApproved(db, row));
}

function preview(db, conversation, sourceName, checkpointOnly = false) {
  const rows = checkpointOnly ? [] : db.prepare(`SELECT r.*, v.revision, c.project_id, s.id AS segment, s.provider_account_id,
      s.imported_from, v.capture_run, ${incoming('messages', 'm.id')} AS incoming,
      EXISTS (SELECT 1 FROM local_only_messages WHERE message_id = m.id) AS local_only,
      EXISTS (SELECT 1 FROM import_keys WHERE type = 'segment' AND local_id = s.id) AS imported_segment,
      EXISTS (SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = m.id) AS imported_message,
      f.id AS file, f.name, t.revision AS file_revision, t.released,
      ${heldAttachment("r.trust = 'released'")} AS file_held
    FROM (${history}) r JOIN main.messages m ON m.id = r.message_id
    JOIN conversation_segments s ON s.id = m.segment_id JOIN main.conversations c ON c.id = s.conversation_id
    LEFT JOIN history_revision v ON v.message_id = m.id
    LEFT JOIN attachments f ON f.message_id = m.id
    LEFT JOIN attachment_trust t ON t.attachment_id = f.id
    WHERE r.${sourceName ? 'source' : 'conversation_id'} = ? ORDER BY r.message_id, f.id`).all(sourceName || conversation);
  // Grants can change while the question is on screen. Keep this part
  // of the preview separate from durable checkpoint approvals.
  const audiences = new Map();
  const grants = db.prepare(`SELECT g.provider_account_id, a.provider FROM access_grants g
    JOIN provider_accounts a ON a.id = g.provider_account_id WHERE g.project_id IS ? ORDER BY g.provider_account_id`);
  function audience(project) {
    if (!audiences.has(project)) audiences.set(project, fingerprintOf([project, grants.all(project)]));
    return audiences.get(project);
  }
  const messages = new Map();
  const files = new Map();
  const messageIds = new Set();
  const fileIds = new Set();
  for (const row of rows) {
    messageIds.add(row.message_id);
    if (row.file != null) fileIds.add(row.file);
    const fingerprint = JSON.stringify([row.revision, row.source, audience(row.project_id), row.conversation_id,
      row.segment, row.provider_account_id, row.imported_from, row.capture_run, row.incoming, row.imported_segment, row.imported_message, row.local_only]);
    if (row.trust !== 'released') {
      if (!messages.has(row.message_id)) messages.set(row.message_id, { fingerprint, source: row.source, revisions: [] });
      if (row.file != null) messages.get(row.message_id).revisions.push([row.file, row.file_revision]);
    }
    if (row.file != null && row.file_held) files.set(row.file, {
      message: row.message_id, name: row.name, fingerprint: JSON.stringify([row.message_id, fingerprint, row.file_revision]), granted: row.released === 1
    });
  }
  for (const message of messages.values()) {
    message.fingerprint = fingerprintOf([message.fingerprint, message.revisions]);
    delete message.revisions;
  }
  const checkpoints = new Map();
  if (conversation && !sourceName) {
    // Hash the entire row, including that project, conversation and source links.
    for (const row of pendingCheckpoints(db, conversation, checkpointOnly)) {
      const revision = fingerprintOf(row);
      checkpoints.set(row.id, { revision, fingerprint: revision + audience(row.project_id) });
    }
  }
  return { messages, files, messageIds, fileIds, checkpoints, exists: Boolean(rows.length || checkpoints.size) };
}

// An ID selects a checkpoint when asked to, or when no chat has that ID.
function checkpointTarget(db, id, found, checkpointOnly) {
  return checkpointOnly || (found.checkpoints.has(id) && !db.prepare('SELECT 1 FROM main.conversations WHERE id = ?').get(id));
}

function release(db, conversation, sourceName, before, checkpointOnly = false) {
  return transaction(db, () => {
    const current = preview(db, conversation, sourceName, checkpointOnly);
    before ??= current;
    if (!before.exists) throw new Error('Unknown conversation or history source.');
    const approve = db.prepare("INSERT OR REPLACE INTO history_trust VALUES (?, ?, 'released')");
    const allow = db.prepare('UPDATE attachment_trust SET released = 1 WHERE attachment_id = ?');
    let released = 0;
    let attachments = 0;
    // Confirm a held message together with its files, including retained grants.
    const blocked = new Set();
    for (const [id, row] of current.messages) {
      if (before.messages.get(id)?.fingerprint !== row.fingerprint) blocked.add(id);
      else released += approve.run(id, row.source).changes;
    }
    let changedFiles = 0;
    for (const [id, file] of current.files) {
      if (before.files.get(id)?.fingerprint !== file.fingerprint) {
        if (!file.granted) changedFiles++;
      } else if (!blocked.has(file.message)) attachments += allow.run(id).changes;
    }
    const kind = sourceName ? 'source'
      : checkpointTarget(db, conversation, before, checkpointOnly) ? 'checkpoint' : 'conversation';
    let approved = 0;
    if (current.checkpoints.size) {
      db.exec(`CREATE TABLE IF NOT EXISTS checkpoint_trust (
        id TEXT PRIMARY KEY REFERENCES checkpoints(id) ON DELETE CASCADE, revision TEXT NOT NULL)`);
      const save = db.prepare('INSERT OR REPLACE INTO checkpoint_trust VALUES (?, ?)');
      for (const [id, { revision, fingerprint }] of current.checkpoints) {
        if (before.checkpoints.get(id)?.fingerprint === fingerprint) approved += save.run(id, revision).changes;
      }
    }
    const log = db.prepare('INSERT INTO history_release_log VALUES (?, ?, ?, ?)')
      .run(now(), kind === 'conversation' ? conversation : null, sourceName ?? null, released);
    db.prepare('INSERT INTO history_release_counts VALUES (?, ?, ?)').run(log.lastInsertRowid, attachments, approved);
    db.prepare('INSERT INTO history_release_targets VALUES (?, ?, ?)')
      .run(log.lastInsertRowid, kind, kind === 'checkpoint' ? conversation : null);
    let changed = current.checkpoints.size - approved + current.messages.size + changedFiles - released;
    // A relink can move a previewed item out of the selected group altogether.
    // Ignore deletions and releases by another owner session.
    const movedMessage = db.prepare(`SELECT 1 FROM main.messages m LEFT JOIN history_trust h ON h.message_id = m.id
      WHERE m.id = ? AND h.trust IS NOT 'released'`);
    const movedFile = db.prepare(`SELECT 1 FROM attachments f JOIN main.messages m ON m.id = f.message_id
      LEFT JOIN attachment_trust t ON t.attachment_id = f.id WHERE f.id = ? AND ${heldAttachment()}`);
    for (const id of before.checkpoints.keys()) {
      if (current.checkpoints.has(id)) continue;
      const row = db.prepare(`SELECT k.* FROM checkpoints k WHERE k.id = ? AND ${externalCheckpoint}`).get(id);
      if (row && !checkpointApproved(db, row)) changed++;
    }
    for (const id of before.messageIds) if (!current.messageIds.has(id) && movedMessage.get(id)) changed++;
    for (const id of before.fileIds) if (!current.fileIds.has(id) &&
      !blocked.has(before.files.get(id)?.message) && movedFile.get(id)) changed++;
    return { released, attachments, changed, ...(approved && { checkpoints: approved }) };
  });
}

module.exports = { segmentDate, readerDates, readerModel, readerMessage, readerTitle, heldAttachment, pendingCheckpoints, externalCheckpoint, checkpointApproved, firstDate, latestDate, emptyLocalMatch, ownChat, readableMessage, displayTitle, readableTitle, visibleTitle, visibleRun, titleVisible, heldTitles, status, released, visibleText, searchable, held, sourceRevision, source, counts, installIndex, install, migrate, markRun, markArtifact, marker, checkpointTarget, preview, release };
