'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { transaction, now, withPrivateUmask } = require('./store');

// Sync advances a message's version without replacing its text. Checkpoints and segments can change.
const foreign = column => `(sv.${column} IS NOT sc.device AND NOT EXISTS (
  SELECT 1 FROM local_sync_devices d WHERE d.device = sv.${column}))`;
const incoming = (entity, id) => `EXISTS (SELECT 1 FROM sync_versions sv
  LEFT JOIN sync_config sc ON sc.singleton = 1
  WHERE sv.entity = '${entity}' AND sv.id = ${id}
    AND (${foreign('origin')}${['checkpoints', 'conversation_segments', 'conversations'].includes(entity) ? ' OR ' + foreign('device') : ''}))`;

// Pieces first, then their messages, in this order always. Left to choose, SQLite can read every message
// for each chat, because it has no statistics.
const segmentMessages = 'conversation_segments s CROSS JOIN main.messages m ON m.segment_id = s.id';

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
  FROM ${segmentMessages}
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

// Proof that a match ran here. A reader other than the owner gets the raw record and raw turns only
// of a match that provably ran here and is fully released. Everything else, whatever its source, is
// rebuilt from a fixed list of plain fields and from released replies.
// local_writes holds digests of what this computer's own run wrote: one per match over its record and
// raw turns, one per file note, and the model names its own runs reported. Nothing exports, syncs or
// imports it, and a record or turn changed or added from outside no longer matches, so the default is
// "not here". Every digest is keyed with a random install ID kept in a file of its own beside the hub,
// so spar.db copied alone proves nothing. The ID is never exported, synced, logged or shown.
const idFiles = new WeakMap();
function idFile(db) {
  if (!idFiles.has(db)) {
    const { file } = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get();
    idFiles.set(db, file ? path.join(path.dirname(file), 'install-id') : null);
  }
  return idFiles.get(db);
}
// null for a file that is missing, empty, damaged or unreadable. Reading never creates it or throws.
function readId(file) {
  try {
    if (file === null || !fs.lstatSync(file).isFile()) return null;
    return /^([0-9a-f]{64})\n$/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? null;
  } catch { return null; }
}
// Only a writer calls this, inside the hub's write transaction. The file appears whole, and a link
// never replaces one that another process made first, so both end with the same ID.
function writerId(file) {
  const found = readId(file);
  if (found !== null || file === null) return found;
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    withPrivateUmask(() => fs.writeFileSync(temp, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 }));
    if (process.platform === 'win32') require('../players').privateWindowsAcl(temp);
    // A damaged file proves nothing, so replacing it loses nothing.
    if (fs.existsSync(file) && readId(file) === null) {
      try { fs.accessSync(file, fs.constants.R_OK); fs.unlinkSync(file); } catch {}
    }
    try { fs.linkSync(temp, file); }
    catch (error) {
      // A folder without hard links: an exclusive copy. A reader of a half copy finds it damaged.
      if (error.code !== 'EEXIST') fs.copyFileSync(temp, file, fs.constants.COPYFILE_EXCL);
    }
  } catch {
    // Without an ID nothing is proven. The save itself goes on.
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch {}
  }
  return readId(file);
}
const digest = (key, parts) => {
  const sum = createHash('sha256').update(key);
  for (const part of parts) sum.update('\0').update(part);
  return sum.digest('hex');
};
function markWrite(db, entity, id, parts, version = '') {
  // The table is missing only while the one-time pass waits for an install ID. It proves this save.
  if (!hasMarks(db)) return;
  const key = writerId(idFile(db));
  if (key === null) return;
  db.prepare('INSERT OR REPLACE INTO local_writes VALUES (?, ?, ?)').run(entity, id, version + digest(key, parts));
}
const marked = new WeakSet();
function hasMarks(db) {
  if (marked.has(db)) return true;
  const found = Boolean(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name = 'local_writes'").get());
  // Only a committed table is remembered: an open transaction can still take it back.
  if (found && !db.isTransaction) marked.add(db);
  return found;
}
const statements = new WeakMap();
function prepared(db, sql) {
  let known = statements.get(db);
  if (!known) statements.set(db, known = new Map());
  let statement = known.get(sql);
  if (!statement) known.set(sql, statement = db.prepare(sql));
  return statement;
}
const stored = (db, entity, id) => prepared(db, 'SELECT digest FROM local_writes WHERE entity = ? AND id = ?')
  .get(entity, id)?.digest;
function wrote(db, entity, id, parts, version = '') {
  if (!hasMarks(db)) return false;
  const expected = stored(db, entity, id);
  if (expected === undefined) return false;
  const key = readId(idFile(db));
  return key !== null && version + digest(key, parts()) === expected;
}
// Every turn message counts. A reply has no raw turn of its own, but the raw turn on its prompt holds a copy.
const turnRows = `SELECT m.id, m.segment_id, m.position, m.raw_json FROM ${segmentMessages}
  WHERE s.conversation_id = ? AND s.imported_from = 'spar-match'
    AND (m.raw_json IS NOT NULL OR coalesce(m.native_id, '') NOT LIKE 'artifact:%') ORDER BY m.id`;
const proofParts = (header, rows) => [header, ...rows.flatMap(row => [row.id, row.raw_json ?? ''])];
const matchParts = (db, id, header) => proofParts(header, prepared(db, turnRows).all(id));
// Stands before the digest of a match. A proof without it is older, never counts and is never renewed.
const proofVersion = '2:';
// For matches from before the proof table only. True when each prompt and reply the raw turns hold is
// still a message of its own: same segment, position, role and text. The positions follow insertMatch.
// SQLite compares the text, so a NUL cannot cut it short.
function turnsKept(db, rows, fast) {
  const own = prepared(db, `SELECT 1 FROM main.messages WHERE segment_id = ? AND position = ? AND native_id IS NULL
    AND role = ? AND content = ?`);
  for (const row of rows) {
    if (row.raw_json === null) continue;
    let attempts;
    try { attempts = JSON.parse(row.raw_json).attempts.map(({ prompt, reply }) => [prompt, reply ?? null]); }
    catch { return false; }
    let position = row.position;
    for (const [index, [prompt, reply]] of attempts.entries()) {
      if (fast) position = row.position + index * 2;
      if (typeof prompt !== 'string' || !own.get(row.segment_id, position, 'user', prompt)) return false;
      position++;
      if (reply === null) continue;
      if (typeof reply !== 'string' || !own.get(row.segment_id, position, 'assistant', reply)) return false;
      position++;
    }
  }
  return true;
}
const storedHeader = (db, id) => prepared(db, 'SELECT raw_json FROM matches WHERE id = ?').get(id)?.raw_json;
// header is the record about to be shown. It must be the one written here, not only one with the same ID.
function ranHere(db, id, header) {
  const record = header ?? storedHeader(db, id);
  return record !== undefined && wrote(db, 'match', id, () => matchParts(db, id, record), proofVersion);
}
const markMatch = (db, id) => markWrite(db, 'match', id, matchParts(db, id, storedHeader(db, id)), proofVersion);
const markNote = (db, id, note) => markWrite(db, 'note', id, [note]);
const wroteNote = (db, id, note) => wrote(db, 'note', id, () => [note]);
const markModel = (db, name) => markWrite(db, 'model', name, [name]);
const ranModel = (db, name) => wrote(db, 'model', name, () => [name]);
// The caller deletes this conversation in the same transaction.
function forget(db, id) {
  if (!hasMarks(db)) return;
  db.prepare(`DELETE FROM local_writes WHERE (entity = 'match' AND id = ?) OR (entity = 'note' AND id IN (
    SELECT a.id FROM attachments a JOIN main.messages m ON m.id = a.message_id
    JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ?))`).run(id, id);
}
// For spar's own changes to a record: the proof is kept, never created.
function keepingProof(db, id, write) {
  const proven = ranHere(db, id);
  const result = write();
  if (proven) markMatch(db, id);
  return result;
}

const outcomes = ['merged', 'discarded', 'kept'];
const isDate = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(value);
// A branch decision in the only shape spar writes, or undefined.
function plainOutcome(value) {
  if (!outcomes.includes(value?.value)) return undefined;
  return { value: value.value, ...(isDate(value.recorded_at) && { recorded_at: value.recorded_at }),
    ...(value.source === 'owner' && { source: 'owner' }) };
}

// Matches saved before local_writes existed. Proof comes from outside the record: the release rows
// that only a run here writes, and no import key, foreign sync origin or sync origin field. A record
// changed by an outside writer that left none of these cannot be told apart. See docs/DECISIONS.md.
// Returns why a match is not taken as run here, or null.
function earlierCheck(db, onProven) {
  const inChat = `FROM ${segmentMessages} WHERE s.conversation_id = ?`;
  const importedChat = db.prepare("SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = ?");
  const importedRow = db.prepare(`SELECT 1 ${inChat}
    AND EXISTS (SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = m.id)`);
  const foreignMatch = db.prepare(`SELECT 1 WHERE ${incoming('matches', '?')}`);
  const foreignRow = db.prepare(`SELECT 1 ${inChat} AND ${incoming('messages', 'm.id')}`);
  const ran = db.prepare(`SELECT 1 FROM ${segmentMessages}
    CROSS JOIN history_trust h ON h.message_id = m.id WHERE s.conversation_id = ? AND h.source = 'spar-run'`);
  const trusted = db.prepare("SELECT 1 FROM history_trust WHERE message_id = ? AND source = 'spar-run'");
  return (id, raw_json) => {
    let record;
    try { record = JSON.parse(raw_json); }
    catch { return 'record is not JSON'; }
    if (importedChat.get(id)) return 'imported conversation';
    if (record?.sync_origin != null) return 'record names a sync origin';
    if (importedRow.get(id)) return 'imported message';
    if (foreignMatch.get(id) || foreignRow.get(id)) return 'synced from another device';
    if (record?.branch_outcome != null && !plainOutcome(record.branch_outcome)) return 'unknown shape of branch decision';
    if (!ran.get(id)) return 'no row that a run here released';
    const rows = prepared(db, turnRows).all(id);
    if (!rows.every(row => row.raw_json === null || trusted.get(row.id))) return 'a raw turn that no run here released';
    if (!turnsKept(db, rows, record?.run_mode === 'fast')) return 'a raw turn with a message that is gone';
    onProven?.(id, raw_json, rows);
    return null;
  };
}

// Reuse the install ID and rows already checked in this upgrade transaction.
function upgradeWriter(db, key) {
  const save = db.prepare("INSERT OR REPLACE INTO local_writes VALUES ('match', ?, ?)");
  return (id, header, rows) => save.run(id, proofVersion + digest(key, proofParts(header, rows)));
}

function proveEarlierMatches(db, key) {
  const check = earlierCheck(db, upgradeWriter(db, key));
  const models = db.prepare(`SELECT DISTINCT m.model FROM ${segmentMessages}
    CROSS JOIN history_trust h ON h.message_id = m.id WHERE s.conversation_id = ? AND h.source = 'spar-run' AND m.model IS NOT NULL`);
  const files = db.prepare(`SELECT a.id, a.note FROM ${segmentMessages}
    CROSS JOIN attachments a ON a.message_id = m.id WHERE s.conversation_id = ? AND a.kind = 'spar-file'
      AND m.native_id LIKE 'artifact:%' AND a.note IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'attachment' AND local_id = a.id)`);
  for (const { id, raw_json } of db.prepare('SELECT id, raw_json FROM matches').all()) {
    if (check(id, raw_json) !== null) continue;
    for (const file of files.all(id)) markNote(db, file.id, file.note);
    for (const { model } of models.all(id)) markModel(db, model);
  }
}

function install(db, upgrading = () => {}) {
  require('./history-files').install(db, localSelect, upgrading);
  // Without an install ID nothing could be proven, so the one-time pass waits for the next open.
  if (!hasMarks(db)) transaction(db, () => {
    if (hasMarks(db)) return;
    const key = writerId(idFile(db));
    if (key === null) return;
    upgrading();
    // The proving pass looks up import keys and messages for every match.
    installIndex(db);
    db.exec(`CREATE TABLE local_writes (
      entity TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (entity, id))`);
    proveEarlierMatches(db, key);
  });
  // An old proof is never renewed. It goes, and the match is shown rebuilt. Every open looks, because an
  // older spar can still write one in this hub. Only an open that finds one writes.
  const older = `FROM local_writes WHERE entity = 'match' AND digest NOT GLOB '${proofVersion}*'`;
  if (hasMarks(db) && db.prepare(`SELECT 1 ${older} LIMIT 1`).get()) db.exec(`DELETE ${older}`);
  // Older writers insert four values by position into history_release_log.
  db.exec(`CREATE TABLE IF NOT EXISTS history_release_counts (
    log_id INTEGER PRIMARY KEY, files INTEGER NOT NULL, checkpoints INTEGER NOT NULL)`);
  // A table of its own: older writers also insert into the counts table by position.
  db.exec(`CREATE TABLE IF NOT EXISTS history_release_targets (
    log_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, checkpoint_id TEXT)`);
  // The account of an account release. A table of its own again: older writers fill the targets by position.
  db.exec(`CREATE TABLE IF NOT EXISTS history_release_accounts (
    log_id INTEGER PRIMARY KEY, account_id TEXT NOT NULL)`);
  installSavedBy(db, upgrading);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='history_segment' AND sql LIKE '%history_revision%'").get()) return;
  transaction(db, () => {
    // Upgrade existing v12 hubs too. A sibling segment could otherwise keep the new name visible.
    db.exec(`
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

// Something a reader of this conversation sees changed outside its messages. It needs a fresh release.
function hold(db, conversation) {
  const messages = `FROM ${segmentMessages} WHERE s.conversation_id = ?`;
  db.prepare(`DELETE FROM history_trust WHERE message_id IN (SELECT m.id ${messages})`).run(conversation);
  db.prepare(`INSERT INTO history_revision SELECT m.id, hex(randomblob(16)), NULL ${messages}
    ON CONFLICT(message_id) DO UPDATE SET revision = excluded.revision`).run(conversation);
  // A held chat waits for the owner, also when its source is released on arrival.
  require('./standing').cancel(db, conversation);
}

// Additive like attachment_keys. Older v12 writers maintain these indexes too.
function installIndex(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS import_local ON import_keys(type, local_id);
    CREATE INDEX IF NOT EXISTS history_activity ON messages(segment_id, created_at, id);
    CREATE INDEX IF NOT EXISTS segments_by_conversation ON conversation_segments(conversation_id, id);
    CREATE INDEX IF NOT EXISTS messages_readable ON messages(id, segment_id, native_id, created_at, role);`);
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

// A row that came from another computer is never released as part of a local run.
function markRun(db, id) {
  db.prepare(`${localRuns} AND m.id = ? AND NOT ${incoming('messages', 'm.id')}
    AND NOT EXISTS (SELECT 1 FROM history_revision rev WHERE rev.message_id = m.id AND rev.capture_run = 'sync')`).run(id);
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
  const count = db.prepare(`SELECT count(*) n FROM ${segmentMessages}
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
  for (const { source, standing } of require('./standing').list(db)) output(`Release on arrival ${source}: ${standing ? 'on' : 'off'}`);
}

// Use the underlying messages even on the recall connection, whose view hides held rows.
const titleMessages = `FROM main.conversation_segments ts CROSS JOIN main.messages tm ON tm.segment_id = ts.id
  WHERE ts.conversation_id = c.id`;
const emptyLocalMatch = `EXISTS (SELECT 1 FROM matches tr WHERE tr.id = c.id
    AND CASE WHEN json_valid(tr.raw_json) THEN json_extract(tr.raw_json, '$.sync_origin') IS NULL ELSE 0 END)
  AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = c.id)
  AND NOT EXISTS (SELECT 1 ${titleMessages})`;
// Compare the first readable message with the original first, even in pinned recall.
const firstDate = condition => `(SELECT CASE WHEN picked.id = (
    SELECT tm.id ${titleMessages} ORDER BY ts.created_at, ts.rowid, tm.position, tm.rowid LIMIT 1
  ) THEN c.created_at ELSE picked.created_at END
  FROM (SELECT m.id, m.created_at
    FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
    WHERE s.conversation_id = c.id AND ${condition}
    ORDER BY s.created_at, s.rowid, m.position, m.rowid LIMIT 1) picked)`;
const segmentDate = readable => `(SELECT min(m.created_at) FROM messages m
  WHERE m.segment_id = s.id AND ${readable})`;

// Walk history_activity backwards only to the first readable row of each segment.
const latestDate = (condition = released) => `coalesce((
  SELECT max((SELECT m.created_at FROM messages m WHERE m.segment_id = s.id AND ${condition}
    ORDER BY m.created_at DESC LIMIT 1)) FROM conversation_segments s WHERE s.conversation_id = c.id), CASE WHEN ${emptyLocalMatch} THEN c.created_at END)`;
// Newest created_at of any message, from the index, else the chat date. Upper bound for latestDate.
const newestAny = `coalesce((SELECT max((SELECT m.created_at FROM main.messages m WHERE m.segment_id = s.id ORDER BY m.created_at DESC LIMIT 1)) FROM main.conversation_segments s WHERE s.conversation_id = c.id), c.created_at)`;
function readerDates(db, id, condition, params = []) {
  return db.prepare(`SELECT coalesce(${firstDate(condition)}, c.created_at) AS created_at,
    coalesce(${latestDate(condition)}, c.created_at) AS updated_at
    FROM conversations c WHERE c.id = ?`).get(...params, ...params, id);
}

const visibleTitle = `(EXISTS (SELECT 1 ${titleMessages} AND EXISTS (
    SELECT 1 FROM history_trust th WHERE th.message_id = tm.id AND th.trust = 'released'))
  OR (${emptyLocalMatch}))`;

// saved_by holds the fixed ID of the account whose app saved a piece (a segment) on this computer. Only
// that save writes it, once, when the piece is made. No name, move, rename, import or sync touches it.
const everPaired = `(EXISTS (SELECT 1 FROM sync_versions) OR EXISTS (SELECT 1 FROM local_sync_devices) OR EXISTS (SELECT 1 FROM sync_peers))`;
// An app piece without a row. Imported pieces are held as imports and released by source.
const unprovenPiece = `s.imported_from = 'spar-app' AND NOT EXISTS (SELECT 1 FROM saved_by b WHERE b.segment_id = s.id)
  AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'segment' AND local_id = s.id)`;

// The upgrade, once. Without another computer no piece can have changed hands, so its holder saved it.
// In a hub that was ever paired nobody can tell, so no row is made. saved_by_notice waits for the owner.
// An older version may have left a history_unclear table. It stays, so that version does not mark again.
function installSavedBy(db, upgrading) {
  const done = () => db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name = 'saved_by'").get();
  if (done()) return;
  transaction(db, () => {
    if (done()) return;
    upgrading();
    // account_id has no foreign key: a row must not keep the owner from removing an unused account.
    db.exec(`
      CREATE TABLE saved_by (
        segment_id TEXT PRIMARY KEY REFERENCES conversation_segments(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE saved_by_notice (told INTEGER NOT NULL);
      INSERT INTO saved_by SELECT id, provider_account_id FROM conversation_segments
        WHERE imported_from = 'spar-app' AND NOT ${everPaired};
      INSERT INTO saved_by_notice SELECT 0 WHERE ${everPaired};
    `);
  });
}

// Call in the transaction that makes the piece.
const markSaved = (db, segment, account) => db.prepare('INSERT INTO saved_by VALUES (?, ?)').run(segment, account);

// Chats with a held message in an app piece without a row, each with the account that holds the piece.
const hiddenPieces = db => db.prepare(`SELECT DISTINCT s.conversation_id AS id, s.provider_account_id AS account
  FROM ${segmentMessages} WHERE ${unprovenPiece} AND NOT ${released} ORDER BY s.conversation_id`).all();
// An account ID limits the chats to the pieces it holds.
const hiddenChats = (db, account = null) => [...new Set(hiddenPieces(db)
  .filter(row => account === null || row.account === account).map(row => row.id))];

// Once, in the owner's own terminal. When a chat app made the upgrade, the notice waits for a terminal.
function tellHidden(db) {
  if (!db.prepare('SELECT 1 FROM saved_by_notice WHERE told = 0').get()) return;
  if (process.env.SPAR_PLAYER || !process.stderr.isTTY) return;
  try { require('./sync-pair').requireTerminal('this', { rejectAiSession: true }); }
  catch { return; }
  const pieces = hiddenPieces(db);
  const count = new Set(pieces.map(row => row.id)).size;
  const held = new Map();
  for (const { account } of pieces) held.set(account, (held.get(account) ?? 0) + 1);
  const accounts = db.prepare('SELECT id, label FROM provider_accounts ORDER BY label').all()
    .map(({ id, label }) => ({ label, chats: held.get(id) ?? 0 })).filter(row => row.chats);
  try {
    if (!db.prepare('UPDATE saved_by_notice SET told = 1 WHERE told = 0').run().changes) return;
  } catch (err) {
    // A busy hub shows the notice at the next open.
    if ((err.errcode & 255) !== 5) throw err;
    return;
  }
  if (!count) return;
  const one = count === 1;
  process.stderr.write(`${count} saved app chat${one ? ' is' : 's are'} now hidden from players and apps, because spar cannot be sure which account saved ${one ? 'it' : 'them'}. You still see ${one ? 'it' : 'them'}.
To release all of one account, run: spar history release --account=<account>
Hidden chats per account: ${accounts.map(row => JSON.stringify(row.label) + ' ' + row.chats).join(', ')}
`);
}

// An app reads a piece only when the account that asks holds it now and also saved it here (saved_by).
// The save tool adds to a piece by the same rule, so an app can always read what it saved.
// Binds one parameter, the account.
// The + keeps SQLite on the chat's own pieces. By the account index it would read all of them for each chat.
const ownPiece = `+s.provider_account_id = ? AND s.imported_from = 'spar-app'
  AND EXISTS (SELECT 1 FROM saved_by b WHERE b.segment_id = s.id AND b.account_id = s.provider_account_id)
  AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'segment' AND local_id = s.id)
  AND NOT ${incoming('conversation_segments', 's.id')}`;
// Text that came into the piece from an import or another computer stays held. Canonical imports can
// copy the account and source label, so both import keys count.
const ownMessage = alias => `(${ownPiece}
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
const titleShown = `(${visibleTitle} OR (
  NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = c.id)
  AND NOT EXISTS (SELECT 1 ${titleMessages} AND EXISTS (
    SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = tm.id))
  AND EXISTS (SELECT 1 FROM conversation_segments app JOIN messages saved ON saved.segment_id = app.id
    LEFT JOIN history_revision v ON v.message_id = saved.id
    WHERE app.conversation_id = c.id AND NOT ${incoming('messages', 'saved.id')} AND (v.message_id IS NULL OR
      (v.capture_run = 'app' AND v.revision GLOB 'app-title:*'))
    AND NOT EXISTS (SELECT 1 FROM conversation_segments sibling
      WHERE sibling.conversation_id = c.id AND sibling.id <> app.id))))`;
const displayTitle = `CASE WHEN ${titleShown} THEN c.title ELSE 'Your saved chat (title held)' END`;
const nativeTitle = `CASE WHEN ${titleShown} THEN s.native_title END`;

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

// account selects its app pieces without a saved_by row, across chats.
function preview(db, conversation, sourceName, checkpointOnly = false, account = null, messagesOnly = false) {
  const selected = account !== null ? `s.provider_account_id = ? AND ${unprovenPiece}`
    : `r.${sourceName ? 'source' : 'conversation_id'} = ?`;
  // The fixed join order starts inside the history read, so an account has to be chosen there too.
  const from = account !== null ? `${history} WHERE s.provider_account_id = ? AND s.imported_from = 'spar-app'` : history;
  const chosen = account !== null ? [account, account] : [sourceName || conversation];
  const rows = checkpointOnly ? [] : db.prepare(`SELECT r.*, v.revision, c.project_id, s.id AS segment, s.provider_account_id,
      s.imported_from, v.capture_run, ${incoming('messages', 'm.id')} AS incoming,
      EXISTS (SELECT 1 FROM local_only_messages WHERE message_id = m.id) AS local_only,
      EXISTS (SELECT 1 FROM import_keys WHERE type = 'segment' AND local_id = s.id) AS imported_segment,
      EXISTS (SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = m.id) AS imported_message,
      f.id AS file, f.name, t.revision AS file_revision, t.released,
      ${heldAttachment("r.trust = 'released'")} AS file_held
    FROM (${from}) r JOIN main.messages m ON m.id = r.message_id
    JOIN conversation_segments s ON s.id = m.segment_id JOIN main.conversations c ON c.id = s.conversation_id
    LEFT JOIN history_revision v ON v.message_id = m.id
    LEFT JOIN attachments f ON f.message_id = m.id
    LEFT JOIN attachment_trust t ON t.attachment_id = f.id
    WHERE ${selected} ORDER BY r.message_id, f.id`).all(...chosen);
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
  // The chats of everything below that waits, messages and files.
  const chats = new Set();
  for (const row of rows) {
    if (row.trust !== 'released' || (!messagesOnly && row.file != null && row.file_held)) chats.add(row.conversation_id);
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
  if (!messagesOnly && conversation && !sourceName) {
    // Hash the entire row, including that project, conversation and source links.
    for (const row of pendingCheckpoints(db, conversation, checkpointOnly)) {
      const revision = fingerprintOf(row);
      checkpoints.set(row.id, { revision, fingerprint: revision + audience(row.project_id) });
    }
  }
  return { messagesOnly, messages, files, chats, messageIds, fileIds, checkpoints, exists: Boolean(rows.length || checkpoints.size) };
}

// An ID selects a checkpoint when asked to, or when no chat has that ID.
function checkpointTarget(db, id, found, checkpointOnly) {
  return checkpointOnly || (found.checkpoints.has(id) && !db.prepare('SELECT 1 FROM main.conversations WHERE id = ?').get(id));
}

function release(db, conversation, sourceName, before, checkpointOnly = false, account = null) {
  return transaction(db, () => {
    const messagesOnly = before?.messagesOnly;
    const current = preview(db, conversation, sourceName, checkpointOnly, account, messagesOnly);
    before ??= current;
    if (!before.exists) throw new Error('Unknown conversation or history source.');
    const approve = db.prepare("INSERT OR REPLACE INTO history_trust VALUES (?, ?, 'released')");
    const setFile = db.prepare('UPDATE attachment_trust SET released = ? WHERE attachment_id = ?');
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
      if (messagesOnly) {
        // A retained approval becomes readable again when its parent is released.
        if (file.granted && current.messages.has(file.message) && !blocked.has(file.message)) setFile.run(0, id);
      } else if (before.files.get(id)?.fingerprint !== file.fingerprint) {
        if (!file.granted) changedFiles++;
      } else if (!blocked.has(file.message)) attachments += setFile.run(1, id).changes;
    }
    const kind = account !== null ? 'account' : sourceName ? 'source'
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
    if (account !== null) db.prepare('INSERT INTO history_release_accounts VALUES (?, ?)').run(log.lastInsertRowid, account);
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
    if (!messagesOnly) for (const id of before.fileIds) if (!current.fileIds.has(id) &&
      !blocked.has(before.files.get(id)?.message) && movedFile.get(id)) changed++;
    return { released, attachments, changed, ...(approved && { checkpoints: approved }) };
  });
}

module.exports = { segmentDate, readerDates, incoming, readerModel, readerMessage, readerTitle, heldAttachment, pendingCheckpoints, externalCheckpoint, checkpointApproved, firstDate, latestDate, newestAny, emptyLocalMatch, ownPiece, ownChat, readableMessage, titleShown, displayTitle, nativeTitle, readableTitle, visibleTitle, visibleRun, titleVisible, heldTitles, markSaved, hiddenChats, tellHidden, status, released, visibleText, searchable, held, sourceRevision, source, counts, installIndex, install, migrate, markRun, markArtifact, markMatch, markNote, wroteNote, markModel, ranModel, forget, ranHere, earlierCheck, keepingProof, plainOutcome, hold, marker, checkpointTarget, preview, release };
