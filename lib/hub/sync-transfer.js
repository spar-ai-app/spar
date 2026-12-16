'use strict';

// Sending and receiving the parts of one attachment (PR 3 of the file sync design), on top of the sealed
// objects in sync-objects.js and the private staging in sync-stage.js. File sync stays disabled: nothing in
// the normal sync path calls this file, and it never decides which file wins (that is PR 4).
//
// Sending hashes the stored bytes part by part and keeps each part digest in a private table, so a restart
// continues from the last hashed part and, after that, from the last sealed part. The file digest is the
// SHA-256 of the part digests in order (stage.fileDigest), so the part digests are all the state hashing
// needs. A Node Hash object cannot be saved, and no running hash is ever kept across a restart.
// Receiving authenticates each object before use, stages the verified parts, and verifies the whole copy.
// Every refusal is a fixed word. Corrupt, short, moved or foreign objects are reported and skipped, and
// the parts that did arrive stay staged, so a later good object completes the copy.

const { createHash } = require('node:crypto');
const { transaction } = require('./store');
const files = require('./sync-files');
const stage = require('./sync-stage');
const objects = require('./sync-objects');

const { partBytes, fileDigest } = stage;
// Bump this when the saved send state changes shape. State from another version restarts from zero.
const stateVersion = 1;
const hex = /^[a-f0-9]{64}$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const partLength = (size, parts, position) => position === parts - 1 ? size - position * partBytes : partBytes;
const refusal = reason => ({ ok: false, reason });

// Created when the first file is sent, so a hub that never sends has no new tables. Deleted and private
// files lose their send state at once, in the same transaction, like staged bytes do.
function ensure(db) {
  if (files.exists(db, 'file_send_jobs') && files.exists(db, 'file_send_parts')) return;
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS file_send_jobs(local_id TEXT PRIMARY KEY, A TEXT NOT NULL, generation INTEGER NOT NULL,
      size INTEGER NOT NULL, parts INTEGER NOT NULL, state_version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS file_send_parts(local_id TEXT NOT NULL, position INTEGER NOT NULL CHECK(position >= 0),
      sha256 TEXT NOT NULL, sealed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(local_id, position)) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS file_send_gone AFTER DELETE ON attachments BEGIN
      DELETE FROM file_send_parts WHERE local_id = old.id;
      DELETE FROM file_send_jobs WHERE local_id = old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS file_send_private AFTER INSERT ON local_only_messages BEGIN
      DELETE FROM file_send_parts WHERE local_id IN (SELECT id FROM attachments WHERE message_id = new.message_id);
      DELETE FROM file_send_jobs WHERE local_id IN (SELECT id FROM attachments WHERE message_id = new.message_id);
    END;
  `));
}

function forget(db, id) {
  db.prepare('DELETE FROM file_send_parts WHERE local_id = ?').run(id);
  db.prepare('DELETE FROM file_send_jobs WHERE local_id = ?').run(id);
}

function chunkedSource(row, chunks, db) {
  if (chunks.some((chunk, index) => chunk.position !== index)) return { error: 'inconsistent' };
  const starts = [];
  let size = 0;
  for (const chunk of chunks) {
    starts.push(size);
    size += chunk.n;
  }
  const query = db.prepare('SELECT content FROM attachment_chunks WHERE attachment_id = ? AND position = ?');
  return { size, read: (offset, length) => {
    const pieces = [];
    let index = starts.findLastIndex(start => start <= offset);
    while (index < chunks.length - 1 && starts[index] + chunks[index].n <= offset) index++;
    for (let at = offset; at < offset + length && index < chunks.length; index++) {
      const found = query.get(row.id, index);
      // A chunk that moved or changed length since the layout was read means the copy changed.
      if (!found || found.content.length !== chunks[index].n) return null;
      const content = Buffer.from(found.content);
      const piece = content.subarray(at - starts[index], offset + length - starts[index]);
      pieces.push(piece);
      at += piece.length;
    }
    return Buffer.concat(pieces);
  } };
}

// Everything that decides which bytes a send sees: the slot, its generation, the attachment fields, the
// queued generation and the size or layout of the stored copy. Cheap, and compared as one string. Null when
// the file has no slot or row any more.
function stamp(db, id) {
  const slot = files.exists(db, 'file_slots') && db.prepare('SELECT A, parent, generation FROM file_slots WHERE local_id = ?').get(id);
  const row = db.prepare('SELECT message_id, status, kind, note FROM attachments WHERE id = ?').get(id);
  if (!slot || !row) return null;
  const queued = files.exists(db, 'file_changes')
    ? db.prepare('SELECT generation, deleted FROM file_changes WHERE local_id = ?').get(id) : undefined;
  const inline = db.prepare('SELECT length(CAST(content AS BLOB)) AS n FROM attachments WHERE id = ?').get(id).n;
  const chunks = files.exists(db, 'attachment_chunks')
    ? db.prepare('SELECT count(*) AS n, coalesce(sum(length(content)), 0) AS bytes, coalesce(max(position), -1) AS last FROM attachment_chunks WHERE attachment_id = ?').get(id)
    : undefined;
  const copy = inline === null && !chunks?.n && row.kind === 'spar-file' && files.exists(db, 'artifact_sources')
    ? db.prepare('SELECT s.sha256, length(b.content) AS n FROM artifact_sources s JOIN artifact_blobs b USING(sha256) WHERE s.message_id = ?').get(row.message_id)
    : undefined;
  return JSON.stringify([slot, row, queued, inline, chunks, copy]);
}

// Where the committed bytes of an attachment are: inline (including a zero-length BLOB), in ordered
// chunks, or the retained copy of a spar-file. Returns null when no bytes are stored, { error } when the
// copies disagree, and otherwise the size and a reader for a byte range.
function stored(db, row) {
  const inline = db.prepare('SELECT length(CAST(content AS BLOB)) AS n FROM attachments WHERE id = ?').get(row.id).n;
  const chunks = files.exists(db, 'attachment_chunks')
    ? db.prepare('SELECT position, length(content) AS n FROM attachment_chunks WHERE attachment_id = ? ORDER BY position').all(row.id)
    : [];
  if (inline !== null) {
    if (chunks.length) return { error: 'inconsistent' };
    const query = db.prepare('SELECT substr(CAST(content AS BLOB), ?, ?) AS part FROM attachments WHERE id = ?');
    return { size: inline, read: (offset, length) => query.get(offset + 1, length, row.id)?.part };
  }
  if (chunks.length) return chunkedSource(row, chunks, db);
  const note = row.kind === 'spar-file' ? stage.sparNote(row.note) : null;
  if (!note || !files.exists(db, 'artifact_sources')) return null;
  const copy = `FROM artifact_sources s JOIN artifact_blobs b USING(sha256) WHERE s.message_id = ? AND s.sha256 = ?`;
  const blob = db.prepare(`SELECT length(b.content) AS n ${copy}`).get(row.message_id, note.sha256);
  if (!blob) return null;
  const query = db.prepare(`SELECT substr(b.content, ?, ?) AS part ${copy}`);
  return { size: blob.n, read: (offset, length) => query.get(offset + 1, length, row.message_id, note.sha256)?.part };
}

// The slot, the stored bytes and a reader for one part, or the reason this file cannot be sent now. The
// slot, the layout and the stamp are read in one snapshot, so they describe the same copy.
function prepare(db, id) {
  ensure(db);
  const found = transaction(db, () => {
    const slot = files.exists(db, 'file_slots') && db.prepare('SELECT A, parent, generation FROM file_slots WHERE local_id = ?').get(id);
    if (!slot) return refusal('unindexed');
    const row = db.prepare(`SELECT a.id, a.message_id, a.status, a.kind, a.note ${files.parents}
      WHERE a.id = ? AND ${files.eligible}`).get(id);
    if (!row) return refusal('gone');
    if (row.status !== 'present') return refusal('not_present');
    const source = stored(db, row);
    if (!source) return refusal('no_bytes');
    if (source.error) return refusal(source.error);
    return { slot, row, source, first: stamp(db, id) };
  }, true);
  if (found.reason) return found;
  const { slot, row, source, first } = found;
  const { size } = source;
  const parts = Math.ceil(size / partBytes);
  // Each part is read in its own snapshot, and only while the copy is still the one that was measured: a
  // longer or shorter copy written by another process in between would otherwise be cut to the old layout.
  const read = position => transaction(db, () => {
    if (stamp(db, id) !== first) return null;
    const bytes = source.read(position * partBytes, partLength(size, parts, position));
    return bytes && bytes.length === partLength(size, parts, position) ? Buffer.from(bytes) : null;
  }, true);
  const unchanged = () => transaction(db, () => stamp(db, id) === first, true);
  return { ok: true, db, id, slot, row, size, parts, read, unchanged };
}

// The checksum in a spar-file note covers every byte, so the whole copy is read once per call. It is small.
function checkSparFile({ row, size, parts, read }) {
  const note = stage.sparNote(row.note);
  const whole = createHash('sha256');
  for (let position = 0; position < parts; position++) {
    const bytes = read(position);
    if (!bytes) return 'changed';
    whole.update(bytes);
  }
  return !note || note.size !== size || whole.digest('hex') !== note.sha256 ? 'checksum' : null;
}

// Send state that no longer describes this file is dropped, and hashing starts again from the first part.
function openJob({ db, id, slot, size, parts }) {
  const generation = Math.max(1, slot.generation);
  const saved = db.prepare('SELECT * FROM file_send_jobs WHERE local_id = ?').get(id);
  if (saved) {
    const count = db.prepare('SELECT count(*) AS n, coalesce(max(position), -1) AS last FROM file_send_parts WHERE local_id = ?').get(id);
    const sealedAny = db.prepare('SELECT 1 FROM file_send_parts WHERE local_id = ? AND sealed = 1').get(id);
    if (saved.A === slot.A && saved.generation === generation && saved.size === size && saved.parts === parts &&
        saved.state_version === stateVersion && count.n === count.last + 1 && count.n <= parts &&
        (!sealedAny || count.n === parts)) return;
  }
  // Parts never outlive their job: rows left without a job (a redaction in another process, an interrupted
  // run) must not be read as the state of this new job.
  transaction(db, () => {
    forget(db, id);
    db.prepare('INSERT INTO file_send_jobs VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, slot.A, generation, size, parts, stateVersion, Date.now());
  });
}

function summary(job, done) {
  const { list } = job;
  return { ok: true, done, A: job.slot.A, parent: job.slot.parent, generation: Math.max(1, job.slot.generation),
    size: job.size, parts: job.parts, digest: list.length === job.parts ? fileDigest(list.map(part => part.sha256)) : null,
    hashed: list.length, sealed: list.filter(part => part.sealed).length, work: job.work };
}

// Hash the parts that have no saved digest yet. Returns an outcome to stop with, or null when all are hashed.
function hashParts(job) {
  const insert = job.db.prepare('INSERT INTO file_send_parts(local_id, position, sha256) VALUES (?, ?, ?)');
  const live = job.db.prepare('SELECT 1 FROM file_send_jobs WHERE local_id = ?');
  for (let position = job.list.length; position < job.parts; position++) {
    if (job.spent >= job.budget) return summary(job, false);
    const bytes = job.read(position);
    if (!bytes) {
      forget(job.db, job.id);
      return refusal('changed');
    }
    const digest = sha256(bytes);
    // The job row is checked in the same transaction as the insert. A job that vanished (a redaction in
    // another process dropped the send state) means this send no longer describes saved state.
    const kept = transaction(job.db, () => live.get(job.id) ? insert.run(job.id, position, digest).changes === 1 : false);
    if (!kept) return refusal('changed');
    job.list.push({ position, sha256: digest, sealed: 0 });
    job.work.hashed++;
    job.spent++;
    job.step('hashed');
  }
  return null;
}

// Seal the parts that have no receipt, or whose object has gone. Returns an outcome to stop with, or null
// when every part is sealed.
function sealParts(job) {
  const { db, t, slot } = job;
  const digest = fileDigest(job.list.map(part => part.sha256));
  const receipt = db.prepare('UPDATE file_send_parts SET sealed = 1 WHERE local_id = ? AND position = ?');
  const live = db.prepare('SELECT 1 FROM file_send_jobs WHERE local_id = ?');
  for (const part of job.list) {
    const name = objects.nameOf(t, { A: slot.A, digest, position: part.position });
    // A receipt is trusted only while its object is still there. A missing object is sealed again.
    if (part.sealed && objects.exists(t, name)) continue;
    if (job.spent >= job.budget) return summary(job, false);
    const bytes = job.read(part.position);
    if (!bytes || sha256(bytes) !== part.sha256) {
      // The stored bytes changed since they were hashed, so the saved digests no longer describe them.
      forget(db, job.id);
      return refusal('changed');
    }
    const header = { A: slot.A, parent: slot.parent, digest, position: part.position, parts: job.parts, size: job.size,
      length: bytes.length, sha256: part.sha256 };
    // An object that cannot be replaced safely stops the send. The saved digests stay, and a later call retries.
    const stopped = publish(t, name, header, bytes, job.work);
    if (stopped) return stopped;
    job.step('written');
    // A receipt that matches no row means the job or the part vanished, so the saved state is not ours.
    const kept = transaction(db, () => live.get(job.id) ? receipt.run(job.id, part.position).changes === 1 : false);
    if (!kept) return refusal('changed');
    part.sealed = 1;
    job.work.sealed++;
    job.spent++;
    job.step('sealed');
  }
  return null;
}

// The prepared file with its saved send state loaded, or the reason it cannot be sent now.
function start(db, t, id, { budget, step }) {
  const job = prepare(db, id);
  if (!job.ok) return job;
  const reason = job.row.kind === 'spar-file' ? checkSparFile(job) : null;
  if (reason) return refusal(reason);
  openJob(job);
  const list = db.prepare('SELECT position, sha256, sealed FROM file_send_parts WHERE local_id = ? ORDER BY position').all(id);
  return Object.assign(job, { t, budget, step, spent: 0, list: list.map(part => ({ ...part })),
    work: { hashed: 0, sealed: 0, wrote: 0, reused: 0 } });
}

// Hash the stored bytes part by part, with the same saved state as send, and report the whole-file digest
// and the layout. Nothing is sealed and no object is written, so this is how a manifest learns the digest
// before any part is uploaded, and how a merge compares a local copy with a peer's. done is false when the
// budget ran out before every part was hashed. A repeated call continues from the saved digests.
function measure(db, id, { budget = Infinity, step = () => {} } = {}) {
  const job = start(db, null, id, { budget, step });
  if (!job.ok) return job;
  const stopped = hashParts(job);
  if (stopped) return stopped;
  if (!job.unchanged()) {
    forget(db, id);
    return refusal('changed');
  }
  return summary(job, true);
}

// Hash and seal the stored bytes of one attachment into the shared folder. budget is the most parts to
// hash or seal in this call, and step(name) runs after each durable step so tests can stop between them.
// A call can be repeated at any time: hashed parts are not hashed again and sealed parts are not sent again.
// work counts what this call did: parts hashed, receipts made, objects written and authentic ones reused.
function send(db, t, id, { budget = Infinity, step = () => {} } = {}) {
  const job = start(db, t, id, { budget, step });
  if (!job.ok) return job;
  const stopped = hashParts(job) ?? sealParts(job);
  if (stopped) return stopped;
  // Once more before reporting done: a copy that changed after its last part was read is not what was sent.
  if (!job.unchanged()) {
    forget(db, id);
    return refusal('changed');
  }
  return summary(job, true);
}

const keys = ['A', 'parent', 'digest', 'position', 'parts', 'size', 'length', 'sha256'];
const matches = (actual, expected) => keys.every(key => actual[key] === expected[key]);

// Write one part unless an authentic copy of it is already there. Only a copy that was read and then failed
// authentication is replaced. A copy that cannot be read now (not downloaded yet, a folder in its place), or
// that is authentic but describes something else, is left alone and the send stops with a fixed reason
// (unavailable, unreadable or conflict) to be retried later. Returns null when the part is in place.
function publish(t, name, header, bytes, work) {
  const sealed = objects.seal(t, name, header, bytes);
  const put = objects.publish(t, name, sealed, existing => {
    const opened = objects.open(t, name, existing);
    if (!opened.ok) return 'bad';
    return matches(opened.header, header) ? 'same' : 'other';
  });
  if (!put.ok) return refusal(put.reason);
  work[put.wrote ? 'wrote' : 'reused']++;
  return null;
}

const validOffer = offer => offer !== null && typeof offer === 'object' && hex.test(offer.A) && hex.test(offer.parent) &&
  hex.test(offer.digest) && Number.isSafeInteger(offer.size) && offer.size >= 0 &&
  Number.isSafeInteger(offer.version) && offer.version >= 1;
const failed = reason => ({ ...refusal(reason), refused: [], waiting: [] });

// Fetch the parts of one offered file from the shared folder into private staging and verify the copy.
// offer is { A, parent, digest, size, version }, what a manifest carries (sync-merge.js builds it, and the
// manifest's version is the same on every computer). The staging job is named by A and numbered by version. Nothing is swapped here: the stage tick does that. Never throws.
// refused lists { position, reason } for objects that failed, and waiting lists positions not there yet.
function receive(db, t, offer) {
  try {
    if (!validOffer(offer)) return failed('offer');
    const slot = files.exists(db, 'file_slots') && db.prepare('SELECT local_id, parent FROM file_slots WHERE A = ?').get(offer.A);
    if (!slot) return failed('unknown_slot');
    if (slot.parent !== offer.parent) return failed('parent');
    const job = offer.A;
    const begun = stage.begin(db, { job, version: offer.version, id: slot.local_id, size: offer.size, digest: offer.digest });
    if (!begun.ok) return failed(begun.reason);
    const refused = [];
    const waiting = [];
    if (begun.state === 'staging') fetch(db, t, offer, begun, { refused, waiting });
    let state = begun.state;
    if (state === 'staging' && !refused.length && !waiting.length) {
      const verified = stage.verify(db, job, offer.version);
      if (verified.ok) state = 'verified';
      else refused.push({ position: null, reason: verified.reason });
    }
    const have = stage.staged(db, job, offer.version)?.have ?? [];
    return { ok: state === 'verified', state, parts: begun.parts, have, refused, waiting };
  } catch (error) {
    // The staging job refuses an offer that cannot be a real file (for example size 0 with another digest).
    return failed(error instanceof TypeError ? 'offer' : 'error');
  }
}

function fetch(db, t, offer, begun, { refused, waiting }) {
  for (let position = 0; position < begun.parts; position++) {
    if (begun.have.includes(position)) continue;
    const name = objects.nameOf(t, { A: offer.A, digest: offer.digest, position });
    const found = objects.read(t, name);
    if (!found.ok) {
      // An object that is not there yet, or not downloaded yet, is waited for. Anything else is refused.
      if (found.reason === 'missing' || found.reason === 'unavailable') waiting.push(position);
      else refused.push({ position, reason: found.reason });
      continue;
    }
    const opened = objects.open(t, name, found.bytes);
    if (!opened.ok) {
      refused.push({ position, reason: opened.reason });
      continue;
    }
    const expected = { A: offer.A, parent: offer.parent, digest: offer.digest, position, parts: begun.parts,
      size: offer.size, length: partLength(offer.size, begun.parts, position), sha256: opened.header.sha256 };
    if (!matches(opened.header, expected)) {
      refused.push({ position, reason: 'mismatch' });
      continue;
    }
    const staged = stage.stagePart(db, offer.A, offer.version, position, opened.bytes, opened.header.sha256);
    if (!staged.ok) refused.push({ position, reason: staged.reason });
  }
}

module.exports = { send, measure, receive };
