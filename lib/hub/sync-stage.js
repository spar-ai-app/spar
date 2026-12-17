'use strict';

// Private staging for attachment bytes that arrive from a paired computer (PR 2 of the file sync design).
// Verified parts wait here, keyed by job and job version, and no existing reader looks at these tables.
// One short transaction then swaps the verified copy into the attachment's normal storage. Nothing here
// is connected to the sync worker yet, and file sync stays disabled.

const { createHash } = require('node:crypto');
const { transaction } = require('./store');
const files = require('./sync-files');

// Files are cut into parts of exactly this size, except the last. Copies up to one part are stored inline.
const partBytes = 1024 * 1024;
// The size of a stored attachment chunk, the same as the importer writes (a multiple of six bytes).
const chunkBytes = 48 * 1024;
// A staged job nobody has touched for this long is abandoned.
const idleMs = 7 * 24 * 60 * 60 * 1000;
const digestPattern = /^[a-f0-9]{64}$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const emptyDigest = sha256('');
const rankOf = { missing: 0, inaccessible: 1, present: 2 };

// The file digest is SHA-256 over the 32-byte part digests in order. A file without parts has the digest
// of empty input.
function fileDigest(partDigests) {
  const hash = createHash('sha256');
  for (const digest of partDigests) hash.update(Buffer.from(digest, 'hex'));
  return hash.digest('hex');
}

const jobRank = job => job.status === 'present' ? 3 : rankOf[job.status];
// A present file with stored bytes outranks a present file known only by its metadata.
function localRank(db, row) {
  if (row.status !== 'present') return rankOf[row.status];
  return files.storedSize(db, row) === null ? 2 : 3;
}

function install(db) {
  if (files.exists(db, 'file_stage_jobs') && files.exists(db, 'file_stage_parts')) return;
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS file_stage_jobs(job TEXT NOT NULL, job_version INTEGER NOT NULL,
        local_id TEXT NOT NULL, message_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('present','missing','inaccessible')),
        size INTEGER NOT NULL, parts INTEGER NOT NULL, digest TEXT,
        state TEXT NOT NULL CHECK(state IN ('staging','verified')), content_sha256 TEXT,
        updated_at INTEGER NOT NULL, PRIMARY KEY(job, job_version));
      CREATE INDEX IF NOT EXISTS file_stage_local ON file_stage_jobs(local_id);
      CREATE TABLE IF NOT EXISTS file_stage_parts(job TEXT NOT NULL, job_version INTEGER NOT NULL,
        position INTEGER NOT NULL CHECK(position >= 0), sha256 TEXT NOT NULL, content BLOB NOT NULL,
        PRIMARY KEY(job, job_version, position));
      -- Deleted and private files lose their staged bytes at once, in the same transaction.
      CREATE TRIGGER IF NOT EXISTS file_stage_gone AFTER DELETE ON attachments BEGIN
        DELETE FROM file_stage_parts WHERE (job, job_version) IN
          (SELECT job, job_version FROM file_stage_jobs WHERE local_id = old.id);
        DELETE FROM file_stage_jobs WHERE local_id = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS file_stage_private AFTER INSERT ON local_only_messages BEGIN
        DELETE FROM file_stage_parts WHERE (job, job_version) IN (SELECT job, job_version FROM file_stage_jobs
          WHERE local_id IN (SELECT id FROM attachments WHERE message_id = new.message_id));
        DELETE FROM file_stage_jobs WHERE local_id IN (SELECT id FROM attachments WHERE message_id = new.message_id);
      END;
    `);
  });
}

const jobRow = (db, job, version) => db.prepare('SELECT * FROM file_stage_jobs WHERE job = ? AND job_version = ?')
  .get(job, version);
const have = (db, job, version) => db.prepare(`SELECT position FROM file_stage_parts
  WHERE job = ? AND job_version = ? ORDER BY position`).all(job, version).map(row => row.position);

function discard(db, job, version) {
  db.prepare('DELETE FROM file_stage_parts WHERE job = ? AND job_version = ?').run(job, version);
  db.prepare('DELETE FROM file_stage_jobs WHERE job = ? AND job_version = ?').run(job, version);
}

const attachmentRow = (db, id) => db.prepare(`SELECT a.id, a.message_id, a.status, a.kind, a.note,
  length(a.content) AS bytes ${files.parents} WHERE a.id = ? AND ${files.eligible}`).get(id);
const tombstoned = (db, id) => files.exists(db, 'file_changes') &&
  Boolean(db.prepare('SELECT 1 FROM file_changes WHERE local_id = ? AND deleted = 1').get(id));

// The checksum and size a spar-file copy must have, from its stored note.
function sparNote(note) {
  let value;
  try { value = JSON.parse(note ?? ''); } catch { return null; }
  return value && digestPattern.test(value.sha256) && Number.isSafeInteger(value.size) && value.size >= 0 ? value : null;
}

const partLength = (row, position) => position === row.parts - 1 ? row.size - position * partBytes : partBytes;

// Open a job for one attachment. Starting an existing job again resumes it, and a newer version of a job
// replaces the older ones. Races with a delete or a newer version are refused, not thrown.
function begin(db, { job, version, id, status = 'present', size = 0, digest = null }) {
  const present = status === 'present';
  if (typeof job !== 'string' || !job || job.length > 200 || !Number.isSafeInteger(version) || version < 1 ||
      typeof id !== 'string' || !Object.hasOwn(rankOf, status) || !Number.isSafeInteger(size) || size < 0 ||
      (present ? !digestPattern.test(digest) || (size === 0 && digest !== emptyDigest) : size !== 0 || digest !== null)) {
    throw new TypeError('Invalid staging job.');
  }
  const parts = present ? Math.ceil(size / partBytes) : 0;
  return transaction(db, () => {
    const row = attachmentRow(db, id);
    if (!row || tombstoned(db, id)) return { ok: false, reason: 'deleted' };
    const newest = db.prepare('SELECT max(job_version) AS version FROM file_stage_jobs WHERE job = ?').get(job).version;
    if (newest !== null && newest > version) return { ok: false, reason: 'version' };
    const same = jobRow(db, job, version);
    if (same) {
      if (same.local_id !== id || same.status !== status || same.size !== size || same.digest !== digest) {
        return { ok: false, reason: 'conflict' };
      }
      return { ok: true, state: same.state, parts, have: have(db, job, version) };
    }
    if (present && row.kind === 'spar-file') {
      const note = sparNote(row.note);
      if (!note || note.size !== size) return { ok: false, reason: 'checksum' };
    }
    for (const { job_version: older } of db.prepare('SELECT job_version FROM file_stage_jobs WHERE job = ?').all(job)) {
      discard(db, job, older);
    }
    db.prepare(`INSERT INTO file_stage_jobs(job, job_version, local_id, message_id, status, size, parts, digest, state, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(job, version, id, row.message_id, status, size, parts, digest,
      present ? 'staging' : 'verified', Date.now());
    return { ok: true, state: present ? 'staging' : 'verified', parts, have: [] };
  });
}

// Keep one part that arrived with its expected digest. The digest is computed here, never trusted.
function stagePart(db, job, version, position, bytes, expected) {
  if (!Number.isSafeInteger(position) || position < 0 || !(bytes instanceof Uint8Array) || !digestPattern.test(expected)) {
    throw new TypeError('Invalid staged part.');
  }
  return transaction(db, () => {
    const row = jobRow(db, job, version);
    if (!row) return { ok: false, reason: 'gone' };
    if (row.state !== 'staging') return { ok: false, reason: 'frozen' };
    if (position >= row.parts) return { ok: false, reason: 'position' };
    if (bytes.length !== partLength(row, position)) return { ok: false, reason: 'length' };
    if (sha256(bytes) !== expected) return { ok: false, reason: 'digest' };
    const inserted = db.prepare(`INSERT INTO file_stage_parts VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(job, job_version, position) DO NOTHING`).run(job, version, position, expected, bytes).changes;
    if (!inserted && db.prepare(`SELECT sha256 FROM file_stage_parts WHERE job = ? AND job_version = ? AND position = ?`)
      .get(job, version, position).sha256 !== expected) return { ok: false, reason: 'conflict' };
    db.prepare('UPDATE file_stage_jobs SET updated_at = ? WHERE job = ? AND job_version = ?').run(Date.now(), job, version);
    return { ok: true };
  });
}

// What a restart needs to continue a download: which positions are already kept.
function staged(db, job, version) {
  const row = jobRow(db, job, version);
  return row ? { state: row.state, parts: row.parts, size: row.size, have: have(db, job, version) } : null;
}

// Hash the staged bytes one part at a time. Runs on a read snapshot, so it never holds the write lock.
function inspect(db, row) {
  const count = db.prepare('SELECT count(*) AS n FROM file_stage_parts WHERE job = ? AND job_version = ?')
    .get(row.job, row.job_version).n;
  if (count !== row.parts) return { ok: false, reason: 'incomplete' };
  const next = db.prepare(`SELECT position, sha256, content FROM file_stage_parts
    WHERE job = ? AND job_version = ? AND position > ? ORDER BY position LIMIT 1`);
  const digests = [];
  const whole = createHash('sha256');
  let total = 0;
  for (let position = 0; position < row.parts; position++) {
    const part = next.get(row.job, row.job_version, position - 1);
    if (!part || part.position !== position) return { ok: false, reason: 'incomplete' };
    const actual = sha256(part.content);
    if (actual !== part.sha256 || part.content.length !== partLength(row, position)) {
      return { ok: false, reason: 'part', discard: true };
    }
    digests.push(actual);
    whole.update(part.content);
    total += part.content.length;
  }
  if (total !== row.size || fileDigest(digests) !== row.digest) return { ok: false, reason: 'digest', discard: true };
  const content = whole.digest('hex');
  const target = attachmentRow(db, row.local_id);
  if (!target) return { ok: false, reason: 'deleted', discard: true };
  if (target.kind === 'spar-file') {
    // The checksum in the note covers the bytes themselves, so it is checked here, before any write.
    const note = sparNote(target.note);
    if (!note || note.sha256 !== content || note.size !== total) return { ok: false, reason: 'checksum', discard: true };
  }
  return { ok: true, content };
}

// Check every staged part, the file digest and, for a spar-file, its checksum. Opens no write transaction
// except for the small updates that record the result. A copy that fails is dropped so it is fetched again.
function verify(db, job, version) {
  const row = jobRow(db, job, version);
  if (!row) return { ok: false, reason: 'gone' };
  if (row.state === 'verified') return { ok: true };
  const result = transaction(db, () => inspect(db, row), true);
  if (!result.ok) {
    // Two plain deletes, parts first, so a refusal never opens a write transaction. If one is interrupted
    // the job is left without parts, and the next cleanup or restart handles it.
    if (result.discard) discard(db, job, version);
    return { ok: false, reason: result.reason };
  }
  const changed = db.prepare(`UPDATE file_stage_jobs SET state = 'verified', content_sha256 = ?
    WHERE job = ? AND job_version = ? AND state = 'staging' AND digest IS ?`).run(result.content, job, version, row.digest).changes;
  return changed ? { ok: true } : { ok: false, reason: 'gone' };
}

// Everything the swap must still find true once it holds the write lock. No hashing happens here.
function recheck(db, row) {
  const target = attachmentRow(db, row.local_id);
  if (!target || tombstoned(db, row.local_id)) return { reason: 'deleted' };
  if (target.message_id !== row.message_id) return { reason: 'parent' };
  const newer = db.prepare('SELECT 1 FROM file_stage_jobs WHERE job = ? AND job_version > ?').get(row.job, row.job_version);
  if (newer) return { reason: 'version' };
  // Equal rank replaces a copy. Only a lower rank is refused, so a present file is never downgraded.
  const local = localRank(db, target);
  if (jobRank(row) < local || (row.status !== 'present' && jobRank(row) === local)) return { reason: 'rank' };
  if (row.state !== 'verified') return { reason: 'incomplete' };
  if (row.status === 'present') {
    const shape = db.prepare('SELECT count(*) AS n, sum(length(content)) AS bytes FROM file_stage_parts WHERE job = ? AND job_version = ?')
      .get(row.job, row.job_version);
    if (shape.n !== row.parts || (shape.bytes ?? 0) !== row.size) return { reason: 'incomplete' };
    if (target.kind === 'spar-file' && sparNote(target.note)?.sha256 !== row.content_sha256) return { reason: 'checksum' };
    // A small spar-file is kept as one retained copy per message. Another checksum there is refused here,
    // so the swap itself never has to throw and the job is dropped instead of failing every tick.
    if (target.kind === 'spar-file' && row.size <= partBytes && files.exists(db, 'artifact_sources')) {
      const kept = db.prepare('SELECT sha256 FROM artifact_sources WHERE message_id = ?').get(target.message_id);
      if (kept && kept.sha256 !== row.content_sha256) return { reason: 'checksum' };
    }
  }
  return { target };
}

// Replace the attachment's stored copy with the verified staged one. A copy that fails verification is
// refused before the write transaction opens. After that it is one transaction: it either commits fully or
// leaves the old copy and the staged rows untouched. step(name) runs after each step so tests can stop
// between them, and it must not be used to interrupt a swap in production. guard(row, target) runs in the same
// transaction after the recheck and returns a reason to refuse the swap, so the merge rules of PR 4 can
// check what only they know. It must be cheap and must not write.
function swap(db, job, version, { step = () => {}, guard = () => null } = {}) {
  const verified = verify(db, job, version);
  if (!verified.ok) return { swapped: false, reason: verified.reason };
  return transaction(db, () => {
    const row = jobRow(db, job, version);
    if (!row) return { swapped: false, reason: 'gone' };
    const checked = recheck(db, row);
    const reason = checked.reason ?? guard(row, checked.target);
    if (reason) {
      discard(db, job, version);
      return { swapped: false, reason };
    }
    const { target } = checked;
    step('rechecked');
    const id = row.local_id;
    const present = row.status === 'present';
    const chunked = present && row.size > partBytes;
    const retained = present && target.kind === 'spar-file';
    if (present && files.exists(db, 'attachment_chunks')) {
      db.prepare('DELETE FROM attachment_chunks WHERE attachment_id = ?').run(id);
    }
    step('old-chunks-deleted');
    if (chunked) {
      // Creates the table on a hub that has never stored a chunk.
      require('./artifacts').ensureChunkTable(db);
      // Stored chunks are cut across part boundaries, because the owner export writes each chunk as base64
      // and only chunks of a multiple of three bytes join without padding in the middle.
      const insert = db.prepare('INSERT INTO attachment_chunks VALUES (?, ?, ?)');
      const read = db.prepare('SELECT content FROM file_stage_parts WHERE job = ? AND job_version = ? AND position = ?');
      let carry = Buffer.alloc(0);
      let position = 0;
      for (let part = 0; part < row.parts; part++) {
        const bytes = Buffer.concat([carry, read.get(job, version, part).content]);
        let offset = 0;
        for (; bytes.length - offset >= chunkBytes; offset += chunkBytes) {
          insert.run(id, position++, bytes.subarray(offset, offset + chunkBytes));
        }
        carry = bytes.subarray(offset);
      }
      if (carry.length) insert.run(id, position++, carry);
    } else if (retained) {
      require('./artifacts').ensureBlobTables(db);
      const sha = row.content_sha256;
      if (row.size === 0) db.prepare('INSERT OR IGNORE INTO artifact_blobs VALUES (?, zeroblob(0))').run(sha);
      else db.prepare(`INSERT OR IGNORE INTO artifact_blobs SELECT ?, content FROM file_stage_parts
        WHERE job = ? AND job_version = ? AND position = 0`).run(sha, job, version);
      db.prepare('INSERT OR IGNORE INTO artifact_sources VALUES (?, ?)').run(target.message_id, sha);
      if (db.prepare('SELECT sha256 FROM artifact_sources WHERE message_id = ?').get(target.message_id)?.sha256 !== sha) {
        throw new Error('Retained copy belongs to a different file.');
      }
    }
    step('staged-rows-inserted');
    // A receive must not queue the same file for upload again, so the capture trigger's bump is undone.
    const capture = files.exists(db, 'file_changes');
    const generation = capture ? db.prepare('SELECT generation FROM file_changes WHERE local_id = ?').get(id) : undefined;
    const inline = present && !chunked && !retained;
    const changed = present
      ? db.prepare(`UPDATE attachments SET status = 'present', content = CASE WHEN ? = 0 THEN NULL WHEN ? = 0 THEN zeroblob(0)
          ELSE (SELECT content FROM file_stage_parts WHERE job = ? AND job_version = ? AND position = 0) END
        WHERE id = ?`).run(Number(inline), row.size, job, version, id).changes
      : db.prepare(`UPDATE attachments SET status = ? WHERE id = ? AND status <> 'present'`).run(row.status, id).changes;
    if (changed !== 1) throw new Error('Attachment changed during the swap.');
    if (capture) db.prepare('UPDATE file_changes SET generation = ? WHERE local_id = ?').run(generation?.generation ?? 0, id);
    // Saved send state describes the bytes that were just replaced, and a swap leaves the generation as it was,
    // so the state is dropped here and the file is hashed again from what it holds now.
    if (files.exists(db, 'file_send_jobs') && files.exists(db, 'file_send_parts')) {
      db.prepare('DELETE FROM file_send_parts WHERE local_id = ?').run(id);
      db.prepare('DELETE FROM file_send_jobs WHERE local_id = ?').run(id);
    }
    step('attachment-updated');
    discard(db, job, version);
    step('staging-deleted');
    return { swapped: true, status: row.status, bytes: present ? row.size : null };
  });
}

// Remove staging that can no longer be used: the attachment is gone, deleted, private or moved out of the
// way, the job was replaced by a newer version, nobody touched it for a week, or its parts lost their job
// (an interrupted run).
function cleanup(db, now = Date.now()) {
  const gone = `SELECT j.job, j.job_version FROM file_stage_jobs j WHERE
    NOT EXISTS (SELECT 1 ${files.parents} WHERE a.id = j.local_id AND ${files.eligible})
    ${files.exists(db, 'file_changes') ? 'OR EXISTS (SELECT 1 FROM file_changes c WHERE c.local_id = j.local_id AND c.deleted = 1)' : ''}
    OR j.job_version < (SELECT max(job_version) FROM file_stage_jobs n WHERE n.job = j.job) OR j.updated_at < ?`;
  return transaction(db, () => {
    db.prepare(`DELETE FROM file_stage_parts WHERE (job, job_version) IN (${gone})`).run(now - idleMs);
    const jobs = db.prepare(`DELETE FROM file_stage_jobs WHERE (job, job_version) IN (${gone})`).run(now - idleMs).changes;
    const orphans = db.prepare(`DELETE FROM file_stage_parts WHERE NOT EXISTS (SELECT 1 FROM file_stage_jobs j
      WHERE j.job = file_stage_parts.job AND j.job_version = file_stage_parts.job_version)`).run().changes;
    return { jobs, orphans };
  });
}

// One slice of file work: cleanup, then verification, and the swaps last. A deadline stops new work from
// starting, but a swap that has started always finishes, because it is a single transaction.
function tick(db, { deadline = Infinity, now = Date.now, trace = () => {} } = {}) {
  const result = { cleaned: 0, verified: 0, swapped: 0, refused: [], deferred: 0 };
  const list = state => db.prepare('SELECT job, job_version FROM file_stage_jobs WHERE state = ? ORDER BY job, job_version').all(state);
  trace('cleanup');
  const removed = cleanup(db, now());
  result.cleaned = removed.jobs + removed.orphans;
  trace('verify');
  for (const { job, job_version: version } of list('staging')) {
    if (now() >= deadline) {
      result.deferred++;
      continue;
    }
    const outcome = verify(db, job, version);
    if (outcome.ok) result.verified++;
    else if (outcome.reason !== 'incomplete') result.refused.push({ job, reason: outcome.reason });
  }
  trace('swap');
  for (const { job, job_version: version } of list('verified')) {
    if (now() >= deadline) {
      result.deferred++;
      continue;
    }
    // A swap that throws has rolled back. It is reported by job and never stops the swaps after it.
    // The message is left out because it can carry file details.
    let outcome;
    try { outcome = swap(db, job, version, { step: trace }); }
    catch { outcome = { swapped: false, reason: 'error' }; }
    if (outcome.swapped) result.swapped++;
    else result.refused.push({ job, reason: outcome.reason });
  }
  return result;
}

// Drop every staged copy so each one is fetched again. The redaction sweep never reads staged bytes, so
// none of them may be swapped in after it. With dryRun nothing is removed. Returns the number of jobs.
function discardAll(db, { dryRun = false } = {}) {
  if (!files.exists(db, 'file_stage_jobs') || !files.exists(db, 'file_stage_parts')) return 0;
  const jobs = db.prepare('SELECT count(*) AS n FROM file_stage_jobs').get().n;
  if (!dryRun) {
    db.prepare('DELETE FROM file_stage_parts').run();
    db.prepare('DELETE FROM file_stage_jobs').run();
  }
  return jobs;
}

// Drop the saved send state (part digests and receipts) so every file is hashed again from the bytes it
// has now. A redacted file must never be sent from digests of the text it had before. The sealed objects
// already in the shared folder are not touched here. With dryRun nothing is removed. Returns the number of
// files that had send state.
function discardSends(db, { dryRun = false } = {}) {
  if (!files.exists(db, 'file_send_jobs') || !files.exists(db, 'file_send_parts')) return 0;
  const jobs = db.prepare('SELECT count(*) AS n FROM file_send_jobs').get().n;
  if (!dryRun) {
    db.prepare('DELETE FROM file_send_parts').run();
    db.prepare('DELETE FROM file_send_jobs').run();
  }
  return jobs;
}

module.exports = { partBytes, emptyDigest, fileDigest, sparNote, attachmentRow, localRank, install, begin, stagePart, staged, verify, swap, cleanup, tick, discardAll, discardSends };
