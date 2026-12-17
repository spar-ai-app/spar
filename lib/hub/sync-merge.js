'use strict';

// Merge, tombstones and publishing for attachment files (PR 4 of the file sync design). This sits between the
// sealed manifests in sync-manifest.js and the staging and transport of PR 2 and PR 3. File sync stays
// disabled: nothing in the normal sync path calls it, and it starts no workers.
//
// A receiver decides from the manifests in the shared folder before it fetches anything:
// - a tombstone beats every manifest and loses to nothing, and a slot that has one is never filled again;
// - a present copy is never replaced by a lower rank, and a copy of equal rank is replaced only when the
//   peer's manifest has the larger version (the smaller canonical id, see sync-manifest.js), which both
//   computers work out the same way;
// - a copy that was fetched and found not to match its checksum or digest is remembered by slot and digest
//   and is not fetched again; a different manifest for the slot is not blocked.
// A staged copy is swapped in only after one more check in the swap's own transaction, so a local edit or a
// delete that landed meanwhile is never overwritten.

const { transaction } = require('./store');
const files = require('./sync-files');
const stage = require('./sync-stage');
const transfer = require('./sync-transfer');
const objects = require('./sync-objects');
const manifest = require('./sync-manifest');

const refusal = reason => ({ ok: false, reason });
// A copy that does not match the checksum or digest it promised will not match when fetched again.
const lasting = new Set(['checksum', 'digest']);
const tables = ['file_tombstones', 'file_refused', 'file_retired', 'file_candidates'];

// Created when the first file is merged, so a hub that never syncs files has no new tables. They hold slot
// addresses, digests and local IDs, never file names or bytes. Deleted and private files lose their rows.
function ensure(db) {
  if (tables.every(name => files.exists(db, name))) return;
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS file_tombstones(A TEXT PRIMARY KEY, parent TEXT NOT NULL,
      origin TEXT NOT NULL CHECK(origin IN ('local','peer')), at INTEGER NOT NULL, removed INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS file_refused(A TEXT NOT NULL, digest TEXT NOT NULL, local_id TEXT NOT NULL,
      local TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(A, digest));
    CREATE TABLE IF NOT EXISTS file_retired(A TEXT NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(A, digest));
    CREATE TABLE IF NOT EXISTS file_candidates(A TEXT PRIMARY KEY, local_id TEXT NOT NULL, version INTEGER NOT NULL, generation INTEGER);
    CREATE TRIGGER IF NOT EXISTS file_merge_gone AFTER DELETE ON attachments BEGIN
      DELETE FROM file_refused WHERE local_id = old.id;
      DELETE FROM file_candidates WHERE local_id = old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS file_merge_private AFTER INSERT ON local_only_messages BEGIN
      DELETE FROM file_refused WHERE local_id IN (SELECT id FROM attachments WHERE message_id = new.message_id);
      DELETE FROM file_candidates WHERE local_id IN (SELECT id FROM attachments WHERE message_id = new.message_id);
    END;
  `));
}

const known = (db, A) => files.exists(db, 'file_tombstones') && Boolean(db.prepare('SELECT 1 FROM file_tombstones WHERE A = ?').get(A));
const slotOf = (db, A) => files.exists(db, 'file_slots') && db.prepare('SELECT local_id, parent FROM file_slots WHERE A = ?').get(A);
const generationOf = (db, id) => (files.exists(db, 'file_changes')
  ? db.prepare('SELECT generation FROM file_changes WHERE local_id = ?').get(id)?.generation : undefined) ?? null;
// What a refusal was relative to: the checksum the local copy expects, so a changed note gets a fresh chance.
const fingerprint = row => stage.sparNote(row.note)?.sha256 ?? '';

function remember(db, A, id, digest, local, reason) {
  db.prepare('INSERT OR REPLACE INTO file_refused VALUES (?, ?, ?, ?, ?, ?)').run(A, digest, id, local, reason, Date.now());
}
const refusedBefore = (db, A, digest, local) =>
  Boolean(db.prepare('SELECT 1 FROM file_refused WHERE A = ? AND digest = ? AND local = ?').get(A, digest, local));

// Drop the retained copy of a spar-file once no spar-file on its message needs it, and its blob once nothing
// references the blob.
function dropRetained(db, messageId) {
  if (!files.exists(db, 'artifact_sources')) return;
  if (db.prepare("SELECT 1 FROM attachments WHERE message_id = ? AND kind = 'spar-file'").get(messageId)) return;
  const kept = db.prepare('SELECT sha256 FROM artifact_sources WHERE message_id = ?').get(messageId);
  if (!kept) return;
  db.prepare('DELETE FROM artifact_sources WHERE message_id = ?').run(messageId);
  db.prepare('DELETE FROM artifact_blobs WHERE sha256 = ? AND NOT EXISTS (SELECT 1 FROM artifact_sources WHERE sha256 = ?)')
    .run(kept.sha256, kept.sha256);
}

// Remove the attachment row as a received change, so the delete is not queued as a new local delete. The
// triggers drop the slot, the capture row, staged bytes and send state with it, and the foreign key drops the
// stored chunks.
function removeLocal(db, id) {
  const row = db.prepare('SELECT message_id, kind FROM attachments WHERE id = ?').get(id);
  if (!row) return;
  db.prepare("DELETE FROM import_keys WHERE type = 'attachment' AND local_id = ?").run(id);
  db.exec('UPDATE sync_config SET applying = 1');
  try { db.prepare('DELETE FROM attachments WHERE id = ?').run(id); }
  finally { db.exec('UPDATE sync_config SET applying = 0'); }
  if (row.kind === 'spar-file') dropRetained(db, row.message_id);
}

// Remove the local attachment a recorded tombstone has not removed yet, once its slot is indexed under the
// same parent, and mark the tombstone as spent. A spent tombstone never removes anything again, so a file
// imported again on purpose after the delete stays. Returns true when a row was removed.
// Runs inside the caller's transaction.
function spend(db, A) {
  const stone = db.prepare('SELECT parent, removed FROM file_tombstones WHERE A = ?').get(A);
  if (!stone || stone.removed) return false;
  const slot = slotOf(db, A);
  if (!slot || slot.parent !== stone.parent) return false;
  removeLocal(db, slot.local_id);
  db.prepare('UPDATE file_tombstones SET removed = 1 WHERE A = ?').run(A);
  return true;
}

function removePending(db, A) {
  ensure(db);
  return transaction(db, () => spend(db, A));
}

// Apply a tombstone that came from a peer: remember it for good, and remove the local attachment if there is
// one. The removal happens once. A tombstone that found no row is kept as pending, and the first time its
// slot shows up under the same parent the row is removed (see removePending). A replay of a spent tombstone
// never removes an attachment that was imported again after the delete. Nothing a tombstone covers is ever
// filled again. Returns { applied } (a row was removed), { recorded } (no row here yet), { replay } or
// { reason: 'parent' }.
function applyTombstone(db, { A, parent }) {
  ensure(db);
  return transaction(db, () => {
    const slot = slotOf(db, A);
    if (slot && slot.parent !== parent) return { applied: false, reason: 'parent' };
    if (known(db, A)) return spend(db, A) ? { applied: true } : { applied: false, replay: true };
    db.prepare("INSERT INTO file_tombstones(A, parent, origin, at, removed) VALUES (?, ?, 'peer', ?, ?)")
      .run(A, parent, Date.now(), Number(Boolean(slot)));
    if (!slot) return { applied: false, recorded: true };
    removeLocal(db, slot.local_id);
    return { applied: true };
  });
}

// Read the tombstones in the shared folder and apply them. Objects that cannot be read now are counted as
// waiting and retried on a later call. Never throws for a bad object.
function receiveTombstones(db, t) {
  ensure(db);
  const result = { applied: 0, replayed: 0, recorded: 0, waiting: 0, refused: 0 };
  const names = objects.walk(t).entries.filter(entry => entry.kind === 'tombstone').map(entry => entry.relative).sort();
  for (const name of names) {
    const stone = manifest.tombstoneAt(t, name);
    if (!stone.ok) result.waiting++;
    else if (!stone.found) result.refused++;
    else {
      const applied = applyTombstone(db, stone.record);
      if (applied.reason) result.refused++;
      else if (applied.replay) result.replayed++;
      else result[applied.applied ? 'applied' : 'recorded']++;
    }
  }
  return result;
}

// Publish a tombstone for every file this hub deleted itself. The tombstone is remembered here only after
// its object is in the folder, and collection never touches a slot's objects before that.
function publishTombstones(db, t) {
  ensure(db);
  const result = { published: 0, waiting: 0, refused: 0 };
  const rows = db.prepare(`SELECT A, parent FROM file_changes WHERE deleted = 1 AND A IS NOT NULL AND parent IS NOT NULL
    ORDER BY A`).all();
  for (const { A, parent } of rows) {
    if (known(db, A)) continue;
    const put = manifest.publishTombstone(t, A, parent);
    if (!put.ok) {
      result[put.reason === 'unavailable' ? 'waiting' : 'refused']++;
      continue;
    }
    db.prepare("INSERT OR IGNORE INTO file_tombstones(A, parent, origin, at) VALUES (?, ?, 'local', ?)").run(A, parent, Date.now());
    result.published++;
  }
  return result;
}

// Publish what this hub holds for one file: a manifest and, for a present file, its parts. The manifest goes
// out as soon as the digest is known, before any part, so an interrupted upload still has an owner. A file
// whose slot has a tombstone is not published: the tombstone is applied here instead. Nothing is written
// without a manifest, and nothing is sent for a file that is not present.
function publishFile(db, t, id, { budget = Infinity, step = () => {} } = {}) {
  ensure(db);
  const slot = files.exists(db, 'file_slots') && db.prepare('SELECT A, parent FROM file_slots WHERE local_id = ?').get(id);
  if (!slot) return refusal('unindexed');
  if (known(db, slot.A)) {
    removePending(db, slot.A);
    return refusal('deleted');
  }
  const stone = manifest.tombstone(t, slot.A);
  if (!stone.ok) return refusal(stone.reason);
  if (stone.found) {
    applyTombstone(db, stone.record);
    return refusal('deleted');
  }
  const row = stage.attachmentRow(db, id);
  if (!row) return refusal('gone');
  const base = { A: slot.A, parent: slot.parent, ids: files.sources(db, id), status: row.status };
  if (row.status !== 'present') return put(t, manifest.build(base), { done: true });
  const measured = transfer.measure(db, id, { budget, step });
  if (!measured.ok) return measured;
  if (!measured.done) return { ok: true, done: false, hashed: measured.hashed };
  const record = manifest.build({ ...base, digest: measured.digest, size: measured.size, parts: measured.parts });
  const published = put(t, record, { done: false });
  if (!published.ok) return published;
  const sent = transfer.send(db, t, id, { budget, step });
  if (!sent.ok) return sent;
  // The bytes changed after they were measured: the manifest above is for the old copy, and the next call
  // publishes the new one.
  if (sent.digest !== null && sent.digest !== record.digest) return refusal('changed');
  return { ...published, done: sent.done, work: sent.work };
}

function put(t, record, extra) {
  const published = manifest.publish(t, record);
  if (!published.ok) return refusal(published.reason);
  return { ok: true, A: record.A, version: record.version, status: record.status, digest: record.digest, size: record.size, ...extra };
}

// Does the peer's manifest beat the copy this hub holds? Rank first, so a present file is never downgraded
// and a lower rank is never staged. At equal rank only present files can differ: the larger version wins,
// and the local copy takes part as the manifest it would publish.
function outranks(db, row, slot, best) {
  const local = stage.localRank(db, row);
  const rank = manifest.rankOf(best);
  if (rank < local) return { wins: false, reason: 'outranked' };
  if (rank > local) return { wins: true };
  if (rank !== 3) return { wins: false, reason: 'same' };
  const mine = transfer.measure(db, row.id);
  if (!mine.ok || !mine.done) return { wins: false, reason: 'local_busy' };
  if (mine.digest === best.digest) return { wins: false, reason: 'same' };
  const own = manifest.build({ A: best.A, parent: slot.parent, ids: [], status: 'present', digest: mine.digest,
    size: mine.size, parts: mine.parts });
  // Different bytes of the same rank: the conflict is reported, and the local copy stays readable until the
  // winning copy is verified and swapped in.
  return best.version > own.version ? { wins: true, conflict: true } : { wins: false, reason: 'tie', conflict: true };
}

function beginStatus(db, slot, best) {
  const begun = stage.begin(db, { job: best.A, version: best.version, id: slot.local_id, status: best.status });
  return begun.ok ? { ok: true, state: begun.state, have: [], refused: [], waiting: [] }
    : { ok: false, reason: begun.reason, refused: [], waiting: [] };
}

function stageBest(db, t, { slot, row, best, verdict, generation }) {
  const local = fingerprint(row);
  const staged = best.status === 'present'
    ? transfer.receive(db, t, { A: best.A, parent: best.parent, digest: best.digest, size: best.size, version: best.version })
    : beginStatus(db, slot, best);
  const lastingRefusal = staged.reason ?? staged.refused.find(item => item.position === null && lasting.has(item.reason))?.reason;
  if (lastingRefusal && lasting.has(lastingRefusal)) {
    remember(db, best.A, slot.local_id, best.digest ?? '', local, lastingRefusal);
    return { ok: true, outcome: 'refused', reason: lastingRefusal, remembered: true };
  }
  if (staged.reason === 'version') return { ok: true, outcome: 'kept', reason: 'version' };
  if (staged.reason) return refusal(staged.reason);
  db.prepare('INSERT OR REPLACE INTO file_candidates VALUES (?, ?, ?, ?)')
    .run(best.A, slot.local_id, best.version, generation);
  const outcome = staged.ok ? 'staged' : staged.refused.length ? 'refused' : 'waiting';
  return { ok: true, outcome, version: best.version, conflict: Boolean(verdict.conflict), have: staged.have,
    refused: staged.refused, waiting: staged.waiting };
}

function judge(db, t, A) {
  ensure(db);
  if (known(db, A)) return removePending(db, A) ? { ok: true, outcome: 'deleted' } : refusal('deleted');
  const slot = slotOf(db, A);
  if (!slot) return refusal('unknown_slot');
  // A delete that cannot be read now stops the call: nothing is fetched around a tombstone nobody has seen.
  const stone = manifest.tombstone(t, A);
  if (!stone.ok) return refusal(stone.reason);
  if (stone.found) {
    const applied = applyTombstone(db, stone.record);
    return applied.reason ? refusal(applied.reason) : { ok: true, outcome: 'deleted' };
  }
  const listed = manifest.manifests(t, A);
  if (!listed.ok) return refusal(listed.reason);
  // The generation is read with the row, in one snapshot, before the copy is judged. It is what the staged
  // copy is later checked against, so an edit that lands during the fetch is never overwritten unseen.
  const { row, generation } = transaction(db, () => ({ row: stage.attachmentRow(db, slot.local_id),
    generation: generationOf(db, slot.local_id) }), true);
  if (!row) return refusal('gone');
  const local = fingerprint(row);
  const choices = listed.found.filter(item => item.parent === slot.parent).sort((a, b) => b.version - a.version);
  const best = choices.find(item => !refusedBefore(db, A, item.digest ?? '', local));
  if (!best) return { ok: true, outcome: choices.length ? 'refused' : 'none' };
  const verdict = outranks(db, row, slot, best);
  if (!verdict.wins) return { ok: true, outcome: 'kept', reason: verdict.reason, conflict: Boolean(verdict.conflict) };
  return stageBest(db, t, { slot, row, best, verdict, generation });
}

// Look at the shared folder for one slot and stage the best copy if it beats what this hub holds. Returns
// { ok: true, outcome } with outcome none, kept, deleted, staged, waiting or refused, or { ok: false, reason }.
// Staged is a verified copy waiting for settle. Never throws.
function consider(db, t, A) {
  try { return judge(db, t, A); } catch { return refusal('error'); }
}

// The checks the swap makes inside its own transaction: the slot was not deleted, and the local file is
// still the one the staged copy was judged against (a local edit bumps its generation).
function mayLand(db, A, version, row) {
  if (known(db, A)) return 'deleted';
  const candidate = db.prepare('SELECT generation FROM file_candidates WHERE A = ? AND version = ?').get(A, version);
  if (!candidate || candidate.generation !== generationOf(db, row.local_id)) return 'changed';
  return null;
}

function land(db, A) {
  ensure(db);
  if (!files.exists(db, 'file_stage_jobs')) return refusal('nothing');
  const job = db.prepare('SELECT job_version AS version, local_id, digest FROM file_stage_jobs WHERE job = ? ORDER BY job_version DESC LIMIT 1').get(A);
  if (!job) return refusal('nothing');
  const target = stage.attachmentRow(db, job.local_id);
  const outcome = stage.swap(db, A, job.version, { guard: row => mayLand(db, A, job.version, row) });
  if (outcome.swapped) {
    db.prepare('DELETE FROM file_candidates WHERE A = ?').run(A);
    return { ok: true, swapped: true, status: outcome.status, bytes: outcome.bytes };
  }
  if (lasting.has(outcome.reason) && target && job.digest) remember(db, A, job.local_id, job.digest, fingerprint(target), outcome.reason);
  if (outcome.reason !== 'incomplete') db.prepare('DELETE FROM file_candidates WHERE A = ?').run(A);
  return refusal(outcome.reason);
}

// Swap in the verified staged copy of one slot, after the merge checks. A copy that fails its checksum is
// remembered, so it is not fetched again. Never throws.
function settle(db, A) {
  try { return land(db, A); } catch { return refusal('error'); }
}

module.exports = { ensure, known, applyTombstone, receiveTombstones, publishTombstones, publishFile, consider, settle };
