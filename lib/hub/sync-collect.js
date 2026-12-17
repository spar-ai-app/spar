'use strict';

// Collection for the shared object folder (PR 4 of the file sync design). It removes only what is provably
// dead, and removal is irreversible, so every rule here errs on the side of leaving a file alone. File sync
// stays disabled: nothing in the normal sync path calls this.
//
// What is removed:
// - temporary files left by a write that never finished, once they are seven days old by the folder's own
//   clock (a live writer's file is minutes old);
// - parts and manifests of a slot with a tombstone, when this hub has recorded the tombstone and the
//   tombstone object itself is in the folder and authentic. Parts go first, found by the slot and digest
//   inside each authenticated part, so a part uploaded late by an offline computer is still found;
// - parts and manifests of a digest that lost to a better manifest, when this hub holds the winning copy
//   verified, every part of the winner is in the folder and authentic, and the loser has its own manifest
//   with a lower version. The retired digest is recorded in the hub before anything is unlinked, so a late
//   part for it is found later too.
// What is never removed: a live slot's winning parts and manifests, an object that fails authentication (it
// may be newer, foreign or half downloaded), an object that cannot be read now, a part whose manifest is
// merely not visible (an absent listing proves nothing), and the tombstones themselves.

const files = require('./sync-files');
const stage = require('./sync-stage');
const transfer = require('./sync-transfer');
const objects = require('./sync-objects');
const manifest = require('./sync-manifest');
const merge = require('./sync-merge');

const abandonedMs = 7 * 24 * 60 * 60 * 1000;

const retired = (db, A, digest) => Boolean(db.prepare('SELECT 1 FROM file_retired WHERE A = ? AND digest = ?').get(A, digest));

function reapTemps(t, entries, result) {
  for (const { relative } of entries.filter(entry => entry.kind === 'temp')) {
    const age = objects.age(t, relative);
    if (age === null || age < abandonedMs) continue;
    if (objects.remove(t, relative) === 'removed') result.temps++;
    else result.skipped++;
  }
}

// The slots whose tombstone is recorded in this hub and present, authentic and readable in the folder.
function deadSlots(db, t, entries, result) {
  const dead = new Set();
  for (const { relative } of entries.filter(entry => entry.kind === 'tombstone')) {
    const stone = manifest.tombstoneAt(t, relative);
    if (stone.ok && stone.found && merge.known(db, stone.record.A)) dead.add(stone.record.A);
    else result.skipped++;
  }
  return dead;
}

// Look at every part from after the cursor. A part is removed only when its own authenticated header names a
// dead slot or a retired digest and the header agrees with the object's name.
function sweepParts(db, t, entries, dead, result, { limit, after }) {
  const names = entries.filter(entry => entry.kind === 'part').map(entry => entry.relative).sort().filter(name => name > after);
  for (const name of names) {
    if (result.examined >= limit) {
      result.done = false;
      return;
    }
    result.examined++;
    result.next = name;
    const found = objects.read(t, name);
    const opened = found.ok ? objects.open(t, name, found.bytes) : null;
    if (!opened?.ok || objects.nameOf(t, opened.header) !== name) {
      result.skipped++;
      continue;
    }
    const { A, digest } = opened.header;
    if (!dead.has(A) && !retired(db, A, digest)) continue;
    if (objects.remove(t, name) === 'removed') result.parts++;
    else result.skipped++;
  }
}

// The slots that have two or more manifest objects in the folder, learned from the manifests themselves. A
// slot with one manifest has nothing that could have lost.
function contestedSlots(t, entries, dead) {
  const byFolder = new Map();
  for (const { relative } of entries.filter(entry => entry.kind === 'manifest')) {
    const folder = relative.slice(0, relative.lastIndexOf('/'));
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), relative]);
  }
  const slots = [];
  for (const [folder, names] of byFolder) {
    if (names.length < 2) continue;
    const first = names.map(name => manifest.readAt(t, null, name)).find(read => read.ok);
    if (first && !dead.has(first.manifest.A) && objects.manifestDir(t, first.manifest.A) === folder) slots.push(first.manifest.A);
  }
  return slots;
}

function removeManifests(t, items, result) {
  for (const item of items) {
    if (objects.remove(t, objects.manifestName(t, item.A, item.id)) === 'removed') result.manifests++;
  }
}

// The manifests of a dead slot go after its parts: a manifest whose parts are not all gone is kept for the
// next pass. Only manifests that authenticate are removed.
function reapDead(t, dead, result) {
  for (const A of dead) {
    const listed = manifest.manifests(t, A);
    if (!listed.ok) continue;
    for (const item of listed.found) {
      const remaining = Array.from({ length: item.parts }, (_, position) => objects.nameOf(t, { A, digest: item.digest, position }))
        .some(name => objects.exists(t, name));
      if (remaining) result.skipped++;
      else removeManifests(t, [item], result);
    }
  }
}

// This hub holds the winner verified, and every part of it is in the folder and authentic.
function winnerHeld(db, t, best) {
  const slot = files.exists(db, 'file_slots') && db.prepare('SELECT local_id, parent FROM file_slots WHERE A = ?').get(best.A);
  if (!slot || slot.parent !== best.parent || merge.known(db, best.A)) return false;
  const row = stage.attachmentRow(db, slot.local_id);
  if (!row || row.status !== 'present') return false;
  const mine = transfer.measure(db, slot.local_id);
  if (!mine.ok || !mine.done || mine.digest !== best.digest || mine.size !== best.size) return false;
  for (let position = 0; position < best.parts; position++) {
    const name = objects.nameOf(t, { A: best.A, digest: best.digest, position });
    const found = objects.read(t, name);
    const opened = found.ok ? objects.open(t, name, found.bytes) : null;
    if (!opened?.ok) return false;
    const header = opened.header;
    if (header.A !== best.A || header.parent !== best.parent || header.digest !== best.digest || header.position !== position ||
        header.parts !== best.parts || header.size !== best.size) return false;
  }
  return true;
}

// Remove the manifests that lost to the best one, and the parts of their digests, parts first. A manifest
// with the winner's own digest is left alone: its parts are the winner's parts.
function supersede(db, t, A, found, result) {
  const best = found.reduce((top, item) => (item.version > top.version ? item : top));
  const losers = found.filter(item => item.version < best.version && item.digest !== best.digest);
  if (!losers.length || best.status !== 'present' || !winnerHeld(db, t, best)) return;
  for (const loser of losers) {
    if (loser.digest) db.prepare('INSERT OR IGNORE INTO file_retired VALUES (?, ?, ?)').run(A, loser.digest, Date.now());
    let failed = false;
    for (let position = 0; position < loser.parts; position++) {
      const outcome = objects.remove(t, objects.nameOf(t, { A, digest: loser.digest, position }));
      if (outcome === 'removed') result.parts++;
      else if (outcome === 'failed') failed = true;
    }
    if (failed) result.skipped++;
    else removeManifests(t, [loser], result);
  }
}

// One bounded pass. limit is the most part objects to examine and after is the cursor a previous pass
// returned as next, so a large folder is swept in slices. A pass can be repeated at any time.
// Returns the counts removed (temps, parts, manifests), skipped (left alone for a reason above) and examined.
function collect(db, t, { limit = Infinity, after = '' } = {}) {
  merge.ensure(db);
  const result = { temps: 0, parts: 0, manifests: 0, skipped: 0, examined: 0, done: true, next: null };
  const walked = objects.walk(t);
  const { entries } = walked;
  reapTemps(t, entries, result);
  const dead = deadSlots(db, t, entries, result);
  sweepParts(db, t, entries, dead, result, { limit, after });
  // Manifests go only after the whole part sweep, and only when every folder could be listed.
  if (!result.done || !walked.complete) return result;
  reapDead(t, dead, result);
  for (const A of contestedSlots(t, entries, dead)) {
    const listed = manifest.manifests(t, A);
    // A manifest that cannot be read now might be the winner, so nothing is superseded on a partial view.
    if (listed.ok && !listed.refused && !listed.waiting && listed.found.length > 1) supersede(db, t, A, listed.found, result);
  }
  return result;
}

module.exports = { collect, abandonedMs };
