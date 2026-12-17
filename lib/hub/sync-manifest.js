'use strict';

// Sealed manifests and tombstones (PR 4 of the file sync design). A manifest says what one computer holds for
// one file slot: the slot A, the parent message identity, the source IDs (kept for later import retries), the
// status and, for a present file, the whole-file digest, size and part count. A receiver decides from the
// manifest alone, before it fetches any part. A tombstone says the file was deleted. Both are sealed
// records in the same folder as the parts (see sync-objects.js). Nothing here touches the hub.
//
// Order. The design ranks missing below inaccessible below present, and breaks a tie by the smallest SHA-256
// of the canonical manifest, so that no clock or arrival order matters. The manifest carries that order as
// one integer, its version: rank * 2^48 + (2^48 - the first 48 bits of its canonical id). A larger version
// wins, the same on every computer, and it is not a local counter. The canonical id is the SHA-256 of the
// decision fields (A, parent, status, digest, size, parts); the source IDs are left out so that two
// computers holding the same bytes agree on the id even when their import keys differ. A receiver checks
// that the version in a manifest is the one its fields give, and refuses a manifest that disagrees.

const { createHash } = require('node:crypto');
const objects = require('./sync-objects');
const { partBytes, emptyDigest } = require('./sync-stage');

const hex = /^[a-f0-9]{64}$/;
// A published present manifest always describes stored bytes, which is the top rank in sync-stage.js (a
// present file known only by its metadata, rank 2, has nothing to fetch and is never published).
const ranks = { missing: 0, inaccessible: 1, present: 3 };
const span = 2 ** 48;
const integer = value => Number.isSafeInteger(value) && value >= 0;

const idOf = m => createHash('sha256')
  .update(JSON.stringify(['spar-manifest-v1', m.A, m.parent, m.status, m.digest, m.size, m.parts])).digest('hex');
const versionOf = (status, id) => ranks[status] * span + (span - parseInt(id.slice(0, 12), 16));
const rankOf = manifest => ranks[manifest.status];

// The manifest of one file. A file that is not present has no digest, size or parts.
function build({ A, parent, ids, status, digest = null, size = 0, parts = 0 }) {
  const record = { v: 1, A, parent, ids: [...ids].sort(), status, digest, size, parts };
  return { ...record, version: versionOf(status, idOf(record)) };
}

// The manifest with its canonical id, or null when any field is not what a real manifest has.
function valid(record) {
  if (record === null || typeof record !== 'object' || record.v !== 1 || !hex.test(record.A) || !hex.test(record.parent) ||
      !Array.isArray(record.ids) || record.ids.some(id => typeof id !== 'string' || !id) ||
      typeof record.status !== 'string' || !Object.hasOwn(ranks, record.status)) return null;
  if (record.status === 'present') {
    if (!hex.test(record.digest) || !integer(record.size) || record.parts !== Math.ceil(record.size / partBytes) ||
        (record.size === 0 && record.digest !== emptyDigest)) return null;
  } else if (record.digest !== null || record.size !== 0 || record.parts !== 0) return null;
  const id = idOf(record);
  return record.version === versionOf(record.status, id) ? { ...record, id } : null;
}

// Publish one manifest. It is addressed by its canonical id, so the same manifest from two computers is one
// object. Never overwrites an object it could not read (see objects.publish).
function publish(t, manifest) {
  const known = valid(manifest);
  if (!known) throw new TypeError('Invalid manifest.');
  const name = objects.manifestName(t, known.A, known.id);
  const sealed = objects.sealRecord(t, 'manifest', name, manifest);
  return objects.publish(t, name, sealed, bytes => {
    const opened = objects.openRecord(t, 'manifest', name, bytes);
    if (!opened.ok) return 'bad';
    return valid(opened.record)?.id === known.id ? 'same' : 'other';
  });
}

// One manifest object, read and authenticated for the name it has, or the reason it cannot be used. With A
// null the slot is learned from the record, which must still be the one its own name belongs to.
function readAt(t, A, name) {
  const found = objects.read(t, name);
  if (!found.ok) return found;
  const opened = objects.openRecord(t, 'manifest', name, found.bytes);
  if (!opened.ok) return opened;
  const record = valid(opened.record);
  if (!record || (A !== null && record.A !== A) || objects.manifestName(t, record.A, record.id) !== name) {
    return { ok: false, reason: 'malformed' };
  }
  return { ok: true, manifest: record };
}

// Every manifest published for one slot. refused counts objects that failed authentication or are not a
// valid manifest for this slot, and waiting counts objects that exist but cannot be read now. A caller that
// needs the complete picture (collection) must stop when either is not zero.
function manifests(t, A) {
  const dir = objects.manifestDir(t, A);
  const listed = objects.list(t, dir);
  if (!listed.ok) return listed;
  const found = [];
  let refused = 0;
  let waiting = 0;
  for (const file of listed.names) {
    const read = readAt(t, A, `${dir}/${file}`);
    if (read.ok) found.push(read.manifest);
    else if (read.reason === 'unavailable' || read.reason === 'unreadable' || read.reason === 'invalid' || read.reason === 'truncated') waiting++;
    else if (read.reason !== 'missing') refused++;
  }
  return { ok: true, found, refused, waiting };
}

const stoneValid = (record, A) => record !== null && typeof record === 'object' && record.v === 1 && record.A === A && hex.test(record.parent);

// Publish the tombstone of one slot. There is one object per slot, so the same tombstone from two computers
// is one object.
function publishTombstone(t, A, parent) {
  const name = objects.tombstoneName(t, A);
  const record = { v: 1, A, parent };
  const sealed = objects.sealRecord(t, 'tombstone', name, record);
  return objects.publish(t, name, sealed, bytes => {
    const opened = objects.openRecord(t, 'tombstone', name, bytes);
    if (!opened.ok) return 'bad';
    return stoneValid(opened.record, A) && opened.record.parent === parent ? 'same' : 'other';
  });
}

// The tombstone of a slot by its own name: { ok, found, record }. An object that fails authentication is
// reported as refused and does not count as a tombstone. One that cannot be read now stops the caller.
function tombstone(t, A) {
  return tombstoneAt(t, objects.tombstoneName(t, A), A);
}

// The same for a tombstone found by listing the folder, where the slot is learned from the record itself.
// The record must carry the slot its own name belongs to.
function tombstoneAt(t, name, expected = null) {
  const found = objects.read(t, name);
  if (!found.ok) {
    if (found.reason === 'missing') return { ok: true, found: false };
    return { ok: false, reason: found.reason === 'unavailable' ? 'unavailable' : 'unreadable' };
  }
  const opened = objects.openRecord(t, 'tombstone', name, found.bytes);
  if (!opened.ok) return { ok: true, found: false, refused: opened.reason };
  const A = opened.record?.A;
  if (!hex.test(A) || !stoneValid(opened.record, A) || objects.tombstoneName(t, A) !== name || (expected !== null && A !== expected)) {
    return { ok: true, found: false, refused: 'malformed' };
  }
  return { ok: true, found: true, record: { A, parent: opened.record.parent } };
}

module.exports = { build, valid, rankOf, publish, readAt, manifests, publishTombstone, tombstone, tombstoneAt };
