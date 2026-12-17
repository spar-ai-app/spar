'use strict';

// PR 4 of the file sync design: manifests, merge, tombstones and collection. File sync stays disabled, so
// these tests call lib/hub/sync-merge.js and lib/hub/sync-collect.js directly with temporary paired hubs
// sharing a temporary folder. No real hub, no network. Files are read back through the owner export.
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub } = require('../lib/hub/store');
const sync = require('../lib/hub/sync');
const downloads = require('../lib/hub/sync-download');
const files = require('../lib/hub/sync-files');
const stage = require('../lib/hub/sync-stage');
const objects = require('../lib/hub/sync-objects');
const transfer = require('../lib/hub/sync-transfer');
const manifest = require('../lib/hub/sync-manifest');
const merge = require('../lib/hub/sync-merge');
const { collect } = require('../lib/hub/sync-collect');
const { exportCanonical } = require('../lib/hub/owner');
const { saveChunks } = require('../lib/hub/import-payload');
const { saveBlob } = require('../lib/hub/artifacts');

const date = '2026-12-16T00:00:00.000Z';
const { partBytes } = stage;
const day = 24 * 60 * 60 * 1000;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pattern = (length, seed) => Buffer.from(Array.from({ length }, (_, i) => (i * 31 + (i >> 8) + seed) & 255));
const pieces = (bytes, size = 48 * 1024) => Array.from({ length: Math.ceil(bytes.length / size) },
  (_, i) => bytes.subarray(i * size, (i + 1) * size));
const digestOf = bytes => stage.fileDigest(pieces(bytes, partBytes).map(sha));
const note = bytes => JSON.stringify({ name: 'plan.txt', size: bytes.length, sha256: sha(bytes), created: true, match_id: 'match-1' });

module.exports = function testMerge(ok) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-merge-'));
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) };
  const handles = new Set();
  let groups = 0;
  let exports = 0;

  function seedHistory(db) {
    db.exec(`INSERT INTO provider_accounts VALUES ('a','codex','Owner','${date}');
      INSERT INTO conversations VALUES ('c',NULL,'Orchard notes','${date}','${date}');
      INSERT INTO conversation_segments VALUES ('s','c','a','session',NULL,'import','${date}',NULL);
      INSERT INTO messages VALUES ('m','s',NULL,1,'user','text',NULL,'${date}',NULL,NULL),
        ('other','s',NULL,2,'user','text',NULL,'${date}',NULL,NULL)`);
  }

  // A shared folder and the hubs around it. Every hub starts with the same history, so hubs that import the
  // same file agree on its slot.
  function group() {
    const dir = path.join(root, `group-${++groups}`);
    const shared = path.join(dir, 'shared');
    fs.mkdirSync(shared, { recursive: true });
    return {
      shared,
      hub(name) {
        const db = openHub(path.join(dir, name));
        handles.add(db);
        if (!db.prepare('SELECT 1 FROM messages').get()) seedHistory(db);
        return db;
      },
      init: db => sync.init(db, shared, { keystore, recovery: true }),
      join: (db, owner) => sync.configure(db, shared, { group: sync.config(owner).group_id,
        key: keys.get(sync.config(owner).device), keystore })
    };
  }

  // Hubs in one group: the first starts the group and the others join it. Each gets a transport.
  function hubs(...names) {
    const g = group();
    const list = names.map(name => g.hub(name));
    g.init(list[0]);
    for (const db of list.slice(1)) g.join(db, list[0]);
    return { g, list, ts: list.map(db => objects.forHub(db, keystore)) };
  }

  function add(db, { id, source = 'src-' + id, name = id + '.bin', message = 'm', kind = 'file', status = 'missing', note: text = null, bytes = null }) {
    const inline = bytes && bytes.length <= partBytes ? bytes : null;
    db.prepare('INSERT INTO attachments VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? THEN zeroblob(0) ELSE ? END)')
      .run(id, message, name, kind, status, text, Number(inline?.length === 0), inline);
    if (bytes && bytes.length > partBytes) saveChunks(db, id, pieces(bytes));
    db.prepare("INSERT INTO import_keys VALUES ('attachment', ?, ?)").run(source, id);
  }

  function contents(db) {
    const file = path.join(root, `export-${++exports}.jsonl`);
    exportCanonical(db, file);
    const records = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    fs.rmSync(file);
    return Object.fromEntries(records.filter(record => record.type === 'attachment').map(record => [record.name,
      record.content_base64 === null ? null : Buffer.from(record.content_base64, 'base64')]));
  }

  const slotOf = (db, id) => db.prepare('SELECT A, parent FROM file_slots WHERE local_id = ?').get(id);
  const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  const folderOf = t => path.join(t.folder, 'spar-sync', 'files-v1');
  const fileOf = (t, name) => path.join(folderOf(t), ...name.split('/'));
  const partFile = (t, A, digest, position) => fileOf(t, objects.nameOf(t, { A, digest, position }));
  const kinds = t => objects.walk(t).entries.reduce((found, entry) => ({ ...found, [entry.kind]: (found[entry.kind] ?? 0) + 1 }), {});
  const staged = db => ({ jobs: count(db, 'file_stage_jobs'), parts: count(db, 'file_stage_parts') });

  // One round for a receiver: look at the folder, then swap in what was staged.
  function receive(db, t, A) {
    const looked = merge.consider(db, t, A);
    return { looked, landed: looked.outcome === 'staged' ? merge.settle(db, A) : null };
  }

  // A read that fails the way a cloud placeholder that is not downloaded does.
  function unavailable(file, work) {
    const real = fs.openSync;
    fs.openSync = function patched(target, ...rest) {
      if (path.resolve(String(target)) === file) throw downloads.downloadWait();
      return real.call(this, target, ...rest);
    };
    try { return work(); } finally { fs.openSync = real; }
  }

  // The version two manifests would have for these bytes in this slot, to tell who must win.
  const versionOf = (slot, bytes) => manifest.build({ A: slot.A, parent: slot.parent, ids: [], status: 'present',
    digest: digestOf(bytes), size: bytes.length, parts: Math.ceil(bytes.length / partBytes) }).version;

  try {
    // 1 ---------------------------------------------------------------------------------------------
    {
      const { list: [a, b], ts: [ta, tb] } = hubs('a', 'b');
      const bytes = pattern(partBytes + 700, 1);
      add(a, { id: 'one', source: 'src-one', name: 'one.bin', status: 'present', bytes });
      add(b, { id: 'one', source: 'src-one', name: 'one.bin' });
      files.status(a);
      files.status(b);
      const slot = slotOf(a, 'one');
      const published = merge.publishFile(a, ta, 'one');
      assert.equal(published.ok, true, JSON.stringify(published));
      assert.equal(published.done, true);
      assert.deepEqual(kinds(ta), { manifest: 1, part: 2 });
      // The other computer reads the same manifest, and the version is the one the fields give.
      const read = manifest.manifests(tb, slot.A);
      assert.deepEqual({ ok: read.ok, refused: read.refused, waiting: read.waiting, count: read.found.length }, { ok: true, refused: 0, waiting: 0, count: 1 });
      const [found] = read.found;
      assert.deepEqual({ status: found.status, digest: found.digest, size: found.size, parts: found.parts, ids: found.ids, parent: found.parent },
        { status: 'present', digest: digestOf(bytes), size: bytes.length, parts: 2, ids: ['src-one'], parent: slot.parent });
      assert.equal(found.version, published.version);
      assert.equal(found.version, versionOf(slot, bytes));
      // The version is an order key, not a counter: rank first, then the smaller canonical id.
      const build = status => manifest.build({ A: slot.A, parent: slot.parent, ids: [], status,
        ...(status === 'present' ? { digest: sha('x'), size: 1, parts: 1 } : {}) }).version;
      assert.ok(build('missing') < build('inaccessible') && build('inaccessible') < build('present'));
      // Nothing readable sits in the clear: no name, source ID, slot, parent or digest in any object.
      const words = ['one.bin', 'src-one', 'Owner', slot.A, slot.parent, digestOf(bytes)].flatMap(word =>
        [Buffer.from(word), ...(/^[a-f0-9]{64}$/.test(word) ? [Buffer.from(word, 'hex')] : [])]);
      for (const entry of objects.walk(ta).entries) {
        const raw = fs.readFileSync(fileOf(ta, entry.relative));
        assert.equal(raw.length % 4096, 29);
        for (const word of words) assert.equal(raw.includes(word), false, entry.kind);
      }
      // The same manifest published again is the same object.
      assert.deepEqual(manifest.publish(ta, found), { ok: true, wrote: false });
      assert.equal(kinds(ta).manifest, 1);

      // A manifest under another name, another type or another group fails to authenticate, and one whose
      // version does not match its fields is refused even when it is sealed correctly.
      const name = objects.manifestName(ta, slot.A, found.id);
      const { version, id, ...fields } = found;
      void id;
      const sealedBad = (record, at = name, using = ta) => objects.sealRecord(using, 'manifest', at, record);
      const original = fs.readFileSync(fileOf(ta, name));
      const refusedWith = work => {
        work();
        const after = manifest.manifests(tb, slot.A);
        fs.writeFileSync(fileOf(ta, name), original);
        return { found: after.found.length, refused: after.refused };
      };
      assert.deepEqual(refusedWith(() => objects.write(ta, name, sealedBad({ ...fields, version: version + 1 }), true)), { found: 0, refused: 1 });
      assert.deepEqual(refusedWith(() => objects.write(ta, name, sealedBad({ ...fields, size: 5, version }), true)), { found: 0, refused: 1 });
      assert.deepEqual(refusedWith(() => objects.write(ta, name, objects.sealRecord(ta, 'tombstone', name, { v: 1, A: slot.A, parent: slot.parent }), true)),
        { found: 0, refused: 1 });
      const stranger = objects.transport({ folder: ta.folder, group: 'f'.repeat(32), key: keys.get(sync.config(a).device) });
      assert.deepEqual(refusedWith(() => objects.write(ta, name, sealedBad({ ...fields, version }, name, stranger), true)), { found: 0, refused: 1 });
      const other = `${objects.manifestDir(ta, slot.A)}/${'0'.repeat(64)}.obj`;
      assert.deepEqual(refusedWith(() => objects.write(ta, other, objects.sealRecord(ta, 'manifest', other, { ...fields, version }))),
        { found: 1, refused: 1 });
      fs.rmSync(fileOf(ta, other));
      assert.equal(manifest.manifests(tb, slot.A).found.length, 1);
      assert.throws(() => manifest.publish(ta, { ...fields, version: version + 1 }), /Invalid manifest/);
      ok('manifests are sealed, carry a version that is the same on every computer, and a changed, moved, retyped or foreign one is refused');
    }

    // 2 ---------------------------------------------------------------------------------------------
    {
      const { list: [a, b], ts: [ta, tb] } = hubs('a', 'b');
      const specs = { empty: Buffer.alloc(0), small: Buffer.from('Orchard notes: pears.'), chunked: pattern(2 * partBytes + 5000, 2) };
      for (const [id, bytes] of Object.entries(specs)) {
        add(a, { id, name: id + '.bin', status: 'present', bytes });
        add(b, { id, name: id + '.bin' });
      }
      files.status(a);
      files.status(b);
      for (const [id, bytes] of Object.entries(specs)) {
        const published = merge.publishFile(a, ta, id);
        assert.equal(published.done, true, id);
        const { A } = slotOf(b, id);
        const got = receive(b, tb, A);
        assert.equal(got.looked.outcome, 'staged', id);
        assert.deepEqual(got.landed, { ok: true, swapped: true, status: 'present', bytes: bytes.length }, id);
        assert.deepEqual(contents(b)[id + '.bin'], bytes, id);
        // Looking again finds the same bytes and does nothing.
        assert.deepEqual(merge.consider(b, tb, A), { ok: true, outcome: 'kept', reason: 'same', conflict: false }, id);
      }
      assert.deepEqual(staged(b), { jobs: 0, parts: 0 });
      assert.equal(count(b, 'file_candidates'), 0);
      assert.deepEqual(contents(a), contents(b));
      // Nothing is a manifest for a slot that has none, and a slot that is not indexed is refused.
      assert.deepEqual(merge.consider(b, tb, '1'.repeat(64)), { ok: false, reason: 'unknown_slot' });
      assert.deepEqual(merge.settle(b, slotOf(b, 'small').A), { ok: false, reason: 'nothing' });
      ok('a fill crosses a manifest and its parts into staging, merges and swaps in with identical bytes, empty and chunked files included');
    }

    // 3 ---------------------------------------------------------------------------------------------
    {
      const { g, list: [a, b, c], ts: [ta, tb, tc] } = hubs('a', 'b', 'c');
      const bytes = pattern(5000, 3);
      add(a, { id: 'lat', name: 'lat.bin', status: 'missing' });
      add(b, { id: 'lat', name: 'lat.bin', status: 'present', bytes });
      add(c, { id: 'lat', name: 'lat.bin' });
      for (const db of [a, b, c]) files.status(db);
      const { A } = slotOf(a, 'lat');
      // A missing and an inaccessible manifest never replace a present copy.
      assert.equal(merge.publishFile(a, ta, 'lat').ok, true);
      assert.deepEqual(merge.consider(b, tb, A), { ok: true, outcome: 'kept', reason: 'outranked', conflict: false });
      a.exec("UPDATE attachments SET status = 'inaccessible' WHERE id = 'lat'");
      files.status(a);
      assert.equal(merge.publishFile(a, ta, 'lat').ok, true);
      assert.deepEqual(merge.consider(b, tb, A), { ok: true, outcome: 'kept', reason: 'outranked', conflict: false });
      assert.deepEqual(contents(b)['lat.bin'], bytes);
      assert.equal(b.prepare("SELECT status FROM attachments WHERE id = 'lat'").get().status, 'present');
      assert.deepEqual(staged(b), { jobs: 0, parts: 0 });
      // The lattice moves up one step at a time on a hub that holds less: missing, inaccessible, present.
      assert.equal(receive(c, tc, A).landed.status, 'inaccessible');
      assert.equal(c.prepare("SELECT status FROM attachments WHERE id = 'lat'").get().status, 'inaccessible');
      assert.deepEqual(merge.consider(c, tc, A), { ok: true, outcome: 'kept', reason: 'same', conflict: false });
      assert.equal(merge.publishFile(b, tb, 'lat').done, true);
      assert.equal(receive(c, tc, A).landed.status, 'present');
      assert.deepEqual(contents(c)['lat.bin'], bytes);
      // Replayed in any order: a hub that sees all three manifests at once goes straight to present, and the
      // two older ones do not move a present copy back.
      assert.equal(kinds(ta).manifest, 3);
      const late = g.hub('late');
      g.join(late, a);
      add(late, { id: 'lat', name: 'lat.bin' });
      files.status(late);
      assert.equal(receive(late, objects.forHub(late, keystore), A).landed.status, 'present');
      assert.deepEqual(contents(late)['lat.bin'], bytes);
      ok('a present copy is never downgraded by missing or inaccessible, and each hub climbs the lattice from any replay order');
    }

    // 4 ---------------------------------------------------------------------------------------------
    {
      // Two hubs fill the same file with different bytes. Both must end on the same copy, whichever
      // publishes or looks first, and the winner is the manifest with the larger version.
      const reference = hubs('r');
      const [r] = reference.list;
      add(r, { id: 'twin', name: 'twin.bin' });
      files.status(r);
      const slot = slotOf(r, 'twin');
      const base = pattern(3000, 40);
      const wins = [];
      const loses = [];
      for (let seed = 41; seed < 140 && (!wins.length || !loses.length); seed++) {
        const bytes = pattern(3000, seed);
        (versionOf(slot, bytes) > versionOf(slot, base) ? wins : loses).push(bytes);
      }
      assert.ok(wins.length && loses.length);
      for (const [other, expected, forward] of [[wins[0], wins[0], true], [wins[0], wins[0], false], [loses[0], base, true], [loses[0], base, false]]) {
        const { list: [a, b], ts: [ta, tb] } = hubs('a', 'b');
        add(a, { id: 'twin', name: 'twin.bin', status: 'present', bytes: base });
        add(b, { id: 'twin', name: 'twin.bin', status: 'present', bytes: other });
        files.status(a);
        files.status(b);
        const { A } = slotOf(a, 'twin');
        const order = forward ? [[a, ta], [b, tb]] : [[b, tb], [a, ta]];
        for (const [db, t] of order) assert.equal(merge.publishFile(db, t, 'twin').ok, true);
        const rounds = order.map(([db, t]) => receive(db, t, A));
        // The hub that holds the winner keeps its copy (its own manifest is the best one), the other swaps
        // and reports the conflict.
        const kept = rounds.find(round => round.looked.outcome === 'kept');
        assert.deepEqual({ reason: kept.looked.reason, conflict: kept.looked.conflict }, { reason: 'same', conflict: false });
        const moved = rounds.find(round => round.looked.outcome === 'staged');
        assert.equal(moved.looked.conflict, true);
        assert.equal(moved.landed.swapped, true);
        assert.deepEqual(contents(a)['twin.bin'], expected);
        assert.deepEqual(contents(b)['twin.bin'], expected);
        for (const [db, t] of order) {
          const again = merge.consider(db, t, A);
          assert.equal(again.reason, 'same', JSON.stringify(again));
        }
        assert.deepEqual([staged(a), staged(b)], [{ jobs: 0, parts: 0 }, { jobs: 0, parts: 0 }]);
      }
      // A hub that has not published yet compares its own copy as the manifest it would publish.
      const early = hubs('a', 'b');
      add(early.list[0], { id: 'twin', name: 'twin.bin', status: 'present', bytes: base });
      add(early.list[1], { id: 'twin', name: 'twin.bin', status: 'present', bytes: wins[0] });
      files.status(early.list[0]);
      files.status(early.list[1]);
      merge.publishFile(early.list[0], early.ts[0], 'twin');
      assert.deepEqual(merge.consider(early.list[1], early.ts[1], slotOf(early.list[1], 'twin').A),
        { ok: true, outcome: 'kept', reason: 'tie', conflict: true });
      // Equal copies are no conflict and nothing is fetched.
      const { list: [a, b], ts: [ta, tb] } = hubs('a', 'b');
      add(a, { id: 'twin', name: 'twin.bin', status: 'present', bytes: base });
      add(b, { id: 'twin', name: 'twin.bin', status: 'present', bytes: base });
      files.status(a);
      files.status(b);
      merge.publishFile(a, ta, 'twin');
      assert.deepEqual(merge.consider(b, tb, slotOf(b, 'twin').A), { ok: true, outcome: 'kept', reason: 'same', conflict: false });
      ok('two different copies of equal rank settle on the manifest with the larger version on both hubs, in either order');
    }

    // 5 ---------------------------------------------------------------------------------------------
    {
      const { list: [a, b], ts: [ta, tb] } = hubs('a', 'b');
      const theirs = pattern(partBytes + 900, 5);
      const mine = pattern(4000, 6);
      add(a, { id: 'edit', name: 'edit.bin', status: 'present', bytes: theirs });
      add(b, { id: 'edit', name: 'edit.bin' });
      files.status(a);
      files.status(b);
      const { A } = slotOf(b, 'edit');
      merge.publishFile(a, ta, 'edit');
      assert.equal(merge.consider(b, tb, A).outcome, 'staged');
      // The local file is filled by another process between staging and the swap: it is never overwritten.
      b.prepare("UPDATE attachments SET status = 'present', content = ? WHERE id = 'edit'").run(mine);
      files.status(b);
      assert.deepEqual(merge.settle(b, A), { ok: false, reason: 'changed' });
      assert.deepEqual(contents(b)['edit.bin'], mine);
      assert.deepEqual(staged(b), { jobs: 0, parts: 0 });
      assert.equal(count(b, 'file_candidates'), 0);
      // The next look judges the new local copy against the manifest, and both hubs agree afterwards.
      assert.equal(merge.publishFile(b, tb, 'edit').ok, true);
      for (const [db, t] of [[a, ta], [b, tb]]) receive(db, t, A);
      assert.deepEqual(contents(a)['edit.bin'], contents(b)['edit.bin']);
      assert.deepEqual(contents(a)['edit.bin'], versionOf(slotOf(a, 'edit'), theirs) > versionOf(slotOf(a, 'edit'), mine) ? theirs : mine);
      ok('a staged copy is not swapped over a local edit that landed after it was judged, and the next look settles both hubs');
    }

    // 6 ---------------------------------------------------------------------------------------------
    {
      const { list: [a, b], ts: [ta, tb] } = hubs('a', 'b');
      const wrong = Buffer.from('Blue Lake Supply plan!\n');
      const right = Buffer.from('Blue Lake Supply plan?\n');
      assert.equal(wrong.length, right.length);
      add(a, { id: 'plan', name: 'plan.txt', kind: 'spar-file', status: 'present', note: note(wrong) });
      saveBlob(a, 'm', sha(wrong), wrong);
      add(b, { id: 'plan', name: 'plan.txt', kind: 'spar-file', status: 'missing', note: note(right) });
      files.status(a);
      files.status(b);
      const { A } = slotOf(b, 'plan');
      assert.equal(merge.publishFile(a, ta, 'plan').done, true);
      // The bytes do not match the checksum this hub expects: refused, dropped and remembered.
      assert.deepEqual(merge.consider(b, tb, A), { ok: true, outcome: 'refused', reason: 'checksum', remembered: true });
      assert.deepEqual(staged(b), { jobs: 0, parts: 0 });
      assert.equal(b.prepare("SELECT status FROM attachments WHERE id = 'plan'").get().status, 'missing');
      assert.equal(count(b, 'file_refused'), 1);
      // With the parts gone from the folder a second fetch would report waiting. It is not attempted at all.
      for (const entry of objects.walk(ta).entries.filter(item => item.kind === 'part')) fs.rmSync(fileOf(ta, entry.relative));
      assert.deepEqual(merge.consider(b, tb, A), { ok: true, outcome: 'refused' });
      assert.deepEqual(staged(b), { jobs: 0, parts: 0 });
      // A different manifest for the slot is not blocked: the sender now holds the bytes this hub expects.
      a.exec('DELETE FROM artifact_sources');
      a.prepare("UPDATE attachments SET note = ? WHERE id = 'plan'").run(note(right));
      saveBlob(a, 'm', sha(right), right);
      files.status(a);
      assert.equal(merge.publishFile(a, ta, 'plan').done, true);
      const got = receive(b, tb, A);
      assert.deepEqual(got.landed, { ok: true, swapped: true, status: 'present', bytes: right.length });
      assert.deepEqual(contents(b)['plan.txt'], right);
      assert.equal(count(b, 'file_refused'), 1);
      // A swap-time checksum failure is remembered the same way.
      const { list: [c, d], ts: [tc, td] } = hubs('c', 'd');
      add(c, { id: 'plan', name: 'plan.txt', kind: 'spar-file', status: 'present', note: note(wrong) });
      saveBlob(c, 'm', sha(wrong), wrong);
      add(d, { id: 'plan', name: 'plan.txt', kind: 'spar-file', status: 'missing', note: note(wrong) });
      files.status(c);
      files.status(d);
      merge.publishFile(c, tc, 'plan');
      assert.equal(merge.consider(d, td, slotOf(d, 'plan').A).outcome, 'staged');
      d.prepare("UPDATE attachments SET note = ? WHERE id = 'plan'").run(note(right));
      assert.deepEqual(merge.settle(d, slotOf(d, 'plan').A), { ok: false, reason: 'checksum' });
      assert.equal(count(d, 'file_refused'), 1);
      assert.deepEqual(merge.consider(d, td, slotOf(d, 'plan').A), { ok: true, outcome: 'refused' });
      ok('a copy refused for its checksum is remembered and not fetched again, while a different manifest for the same slot still is');
    }

    // 7 ---------------------------------------------------------------------------------------------
    {
      const { list: [a, b, c], ts: [ta, tb, tc] } = hubs('a', 'b', 'c');
      const big = pattern(partBytes + 10, 7);
      const text = Buffer.from('Orchard plan text\n');
      const small = Buffer.from('small file');
      for (const [id, spec] of Object.entries({ big: { bytes: big }, small: { bytes: small },
        plan: { kind: 'spar-file', note: note(text), message: 'other' } })) {
        add(a, { id, name: id + '.bin', status: 'present', ...spec });
        add(b, { id, name: id + '.bin', ...spec, bytes: undefined, ...(spec.kind ? { status: 'present' } : {}) });
        add(c, { id, name: id + '.bin', ...spec, bytes: undefined, status: 'missing' });
      }
      saveBlob(a, 'other', sha(text), text);
      for (const db of [a, b, c]) files.status(db);
      for (const id of ['big', 'small', 'plan']) {
        assert.equal(merge.publishFile(a, ta, id).done, true, id);
        assert.equal(receive(b, tb, slotOf(b, id).A).landed.swapped, true, id);
      }
      assert.deepEqual(contents(b), { 'big.bin': big, 'small.bin': small, 'plan.bin': text });
      assert.equal(count(b, 'artifact_blobs'), 1);
      const slots = ['big', 'small', 'plan'].map(id => slotOf(a, id).A);

      // A delete on one hub: its tombstone is published once, and the other hub removes rows and bytes.
      a.exec("DELETE FROM attachments WHERE id IN ('big', 'plan')");
      assert.deepEqual(merge.publishTombstones(a, ta), { published: 2, waiting: 0, refused: 0 });
      assert.deepEqual(merge.publishTombstones(a, ta), { published: 0, waiting: 0, refused: 0 });
      assert.equal(kinds(ta).tombstone, 2);
      const before = contents(b);
      assert.deepEqual(merge.receiveTombstones(b, tb), { applied: 2, replayed: 0, recorded: 0, waiting: 0, refused: 0 });
      assert.deepEqual(contents(b), { 'small.bin': small });
      assert.notDeepEqual(before, contents(b));
      for (const table of ['attachment_chunks', 'artifact_sources', 'artifact_blobs', 'file_slots']) {
        assert.equal(count(b, table), table === 'file_slots' ? 1 : 0, table);
      }
      assert.equal(b.prepare("SELECT count(*) AS n FROM import_keys WHERE type = 'attachment'").get().n, 1);
      assert.equal(b.prepare('SELECT count(*) AS n FROM file_changes WHERE deleted = 1').get().n, 0);
      assert.equal(merge.publishTombstones(b, tb).published, 0);

      // Replay is safe, and a file imported again after the delete is not removed by the replay or filled.
      assert.deepEqual(merge.receiveTombstones(b, tb), { applied: 0, replayed: 2, recorded: 0, waiting: 0, refused: 0 });
      add(b, { id: 'big-again', source: 'src-big', name: 'again.bin' });
      files.status(b);
      assert.equal(slotOf(b, 'big-again').A, slots[0]);
      assert.deepEqual(merge.receiveTombstones(b, tb).replayed, 2);
      assert.equal(count(b, 'attachments'), 2);
      assert.deepEqual(merge.consider(b, tb, slots[0]), { ok: false, reason: 'deleted' });
      assert.deepEqual(merge.publishFile(b, tb, 'big-again'), { ok: false, reason: 'deleted' });
      assert.equal(kinds(tb).manifest, 3);

      // A hub that never saw the file still learns of the delete, and the fill that is in the folder loses
      // to it, in either order.
      assert.deepEqual(merge.consider(c, tc, slots[0]), { ok: true, outcome: 'deleted' });
      assert.equal(c.prepare("SELECT count(*) AS n FROM attachments WHERE id = 'big'").get().n, 0);
      assert.deepEqual(merge.consider(c, tc, slots[0]), { ok: false, reason: 'deleted' });
      assert.deepEqual(merge.consider(c, tc, slots[1]).outcome, 'staged');
      ok('a delete publishes a sealed tombstone that removes the row, bytes and slot on the other hub, replays safely and beats an older fill');
    }

    // 8 ---------------------------------------------------------------------------------------------
    {
      const { list: [a, b, c, d], ts: [ta, tb, tc, td] } = hubs('a', 'b', 'c', 'd');
      const bytes = pattern(partBytes + 500, 8);
      for (const [db, spec] of [[a, { status: 'present', bytes }], [b, {}], [c, { status: 'present', bytes }], [d, {}]]) {
        add(db, { id: 'race', name: 'race.bin', ...spec });
        files.status(db);
      }
      const { A } = slotOf(a, 'race');
      assert.equal(merge.publishFile(a, ta, 'race').done, true);
      // Delete while another hub has a verified copy staged and has not swapped it in yet.
      assert.equal(merge.consider(b, tb, A).outcome, 'staged');
      assert.deepEqual(staged(b), { jobs: 1, parts: 2 });
      a.exec("DELETE FROM attachments WHERE id = 'race'");
      assert.equal(merge.publishTombstones(a, ta).published, 1);
      const manifests = kinds(ta).manifest;
      assert.equal(merge.receiveTombstones(b, tb).applied, 1);
      assert.deepEqual(staged(b), { jobs: 0, parts: 0 });
      assert.deepEqual(merge.settle(b, A), { ok: false, reason: 'nothing' });
      assert.deepEqual(contents(b), {});
      // Delete while another hub is sending: it finds the tombstone, removes its own copy and writes nothing.
      const written = objects.walk(tc).entries.length;
      assert.deepEqual(merge.publishFile(c, tc, 'race'), { ok: false, reason: 'deleted' });
      assert.equal(c.prepare("SELECT count(*) AS n FROM attachments WHERE id = 'race'").get().n, 0);
      assert.equal(objects.walk(tc).entries.length, written);
      assert.equal(kinds(ta).manifest, manifests);
      // A hub that was offline sees the old manifest and the tombstone together: no resurrection.
      assert.deepEqual(merge.consider(d, td, A), { ok: true, outcome: 'deleted' });
      assert.deepEqual(contents(d), {});
      assert.deepEqual(staged(d), { jobs: 0, parts: 0 });

      // A delete that cannot be read yet (a placeholder) stops the look. Nothing is fetched around it.
      const e = hubs('e', 'f');
      const [ea, eb] = e.list;
      add(ea, { id: 'wait', name: 'wait.bin', status: 'present', bytes: pattern(2000, 9) });
      add(eb, { id: 'wait', name: 'wait.bin' });
      files.status(ea);
      files.status(eb);
      const W = slotOf(ea, 'wait').A;
      merge.publishFile(ea, e.ts[0], 'wait');
      ea.exec("DELETE FROM attachments WHERE id = 'wait'");
      merge.publishTombstones(ea, e.ts[0]);
      const stone = fileOf(e.ts[1], objects.tombstoneName(e.ts[1], W));
      assert.deepEqual(unavailable(stone, () => merge.consider(eb, e.ts[1], W)), { ok: false, reason: 'unavailable' });
      assert.deepEqual(unavailable(stone, () => merge.publishFile(eb, e.ts[1], 'wait')), { ok: false, reason: 'unavailable' });
      assert.deepEqual(staged(eb), { jobs: 0, parts: 0 });
      assert.equal(eb.prepare("SELECT count(*) AS n FROM attachments WHERE id = 'wait'").get().n, 1);
      assert.deepEqual(merge.consider(eb, e.ts[1], W), { ok: true, outcome: 'deleted' });

      // A tombstone for a slot this hub does not have is remembered, so a later import is not filled.
      const g = hubs('g', 'h');
      const [ga, gh] = g.list;
      add(ga, { id: 'late', name: 'late.bin', status: 'present', bytes: pattern(2000, 10) });
      files.status(ga);
      const L = slotOf(ga, 'late').A;
      merge.publishFile(ga, g.ts[0], 'late');
      ga.exec("DELETE FROM attachments WHERE id = 'late'");
      merge.publishTombstones(ga, g.ts[0]);
      assert.deepEqual(merge.receiveTombstones(gh, g.ts[1]), { applied: 0, replayed: 0, recorded: 1, waiting: 0, refused: 0 });
      add(gh, { id: 'late', name: 'late.bin' });
      files.status(gh);
      // The tombstone then meets the slot: the file that appeared before the scan is removed, once.
      assert.deepEqual(merge.consider(gh, g.ts[1], L), { ok: true, outcome: 'deleted' });
      assert.equal(gh.prepare("SELECT count(*) AS n FROM attachments WHERE id = 'late'").get().n, 0);
      assert.deepEqual(merge.consider(gh, g.ts[1], L), { ok: false, reason: 'deleted' });
      assert.deepEqual(staged(gh), { jobs: 0, parts: 0 });

      // A tombstone for a slot under another parent is refused and removes nothing.
      const h = hubs('i', 'j');
      add(h.list[1], { id: 'x', name: 'x.bin' });
      files.status(h.list[1]);
      const X = slotOf(h.list[1], 'x').A;
      manifest.publishTombstone(h.ts[0], X, '1'.repeat(64));
      assert.deepEqual(merge.receiveTombstones(h.list[1], h.ts[1]), { applied: 0, replayed: 0, recorded: 0, waiting: 0, refused: 1 });
      assert.equal(h.list[1].prepare("SELECT count(*) AS n FROM attachments WHERE id = 'x'").get().n, 1);
      assert.equal(count(h.list[1], 'file_tombstones'), 0);
      ok('a delete racing a fill or a send leaves nothing behind in either order, an unreadable tombstone stops the look, and a wrong-parent tombstone is refused');
    }

    // 9 ---------------------------------------------------------------------------------------------
    {
      const { list: [a], ts: [ta] } = hubs('a');
      const bytes = pattern(partBytes + 10, 11);
      add(a, { id: 'pf', name: 'pf.bin', status: 'present', bytes });
      files.status(a);
      const { A } = slotOf(a, 'pf');
      assert.equal(transfer.send(a, ta, 'pf').done, true);
      const digest = digestOf(bytes);
      const reseal = () => a.exec('UPDATE file_send_parts SET sealed = 0');
      const part0 = partFile(ta, A, digest, 0);
      const part1 = partFile(ta, A, digest, 1);
      const state = () => ({ bytes: fs.readFileSync(part0), mtime: fs.statSync(part0, { bigint: true }).mtimeNs });
      const parts = () => count(a, 'file_send_parts');

      // A copy that was read and failed authentication is replaced.
      const damaged = fs.readFileSync(part0);
      damaged[300] ^= 1;
      fs.writeFileSync(part0, damaged);
      reseal();
      const fixed = transfer.send(a, ta, 'pf');
      assert.deepEqual({ done: fixed.done, wrote: fixed.work.wrote, reused: fixed.work.reused }, { done: true, wrote: 1, reused: 1 });
      const name0 = objects.nameOf(ta, { A, digest, position: 0 });
      assert.equal(objects.open(ta, name0, fs.readFileSync(part0)).ok, true);

      // A placeholder that is not downloaded is never overwritten: the send stops and keeps its digests.
      const kept = state();
      reseal();
      assert.deepEqual(unavailable(part0, () => transfer.send(a, ta, 'pf')), { ok: false, reason: 'unavailable' });
      assert.deepEqual(state(), kept);
      assert.equal(parts(), 2);
      assert.equal(transfer.send(a, ta, 'pf').work.reused, 2);
      assert.deepEqual(state(), kept);

      // Something that cannot be read as a file (a folder in its place) is never replaced either.
      fs.rmSync(part1);
      fs.mkdirSync(part1);
      reseal();
      assert.deepEqual(transfer.send(a, ta, 'pf'), { ok: false, reason: 'unreadable' });
      assert.equal(fs.statSync(part1).isDirectory(), true);
      fs.rmdirSync(part1);
      assert.equal(transfer.send(a, ta, 'pf').work.wrote, 1);

      // An authentic object that says something else is not overwritten: the send stops as a conflict.
      const header = { A, parent: slotOf(a, 'pf').parent, digest, position: 0, parts: 2, size: bytes.length,
        length: partBytes, sha256: sha(bytes.subarray(0, partBytes)) };
      fs.writeFileSync(part0, objects.seal(ta, name0, { ...header, parent: '1'.repeat(64) }, bytes.subarray(0, partBytes)));
      const foreign = state();
      reseal();
      assert.deepEqual(transfer.send(a, ta, 'pf'), { ok: false, reason: 'conflict' });
      assert.deepEqual(state(), foreign);

      // The same rules hold for a manifest and a tombstone.
      const record = manifest.build({ A, parent: header.parent, ids: ['src-pf'], status: 'present', digest, size: bytes.length, parts: 2 });
      assert.equal(manifest.publish(ta, record).wrote, true);
      const manifestFile = fileOf(ta, objects.manifestName(ta, A, manifest.valid(record).id));
      const manifestBytes = fs.readFileSync(manifestFile);
      assert.deepEqual(unavailable(manifestFile, () => manifest.publish(ta, record)), { ok: false, reason: 'unavailable' });
      assert.deepEqual(fs.readFileSync(manifestFile), manifestBytes);
      fs.writeFileSync(manifestFile, randomBytes(manifestBytes.length));
      assert.deepEqual(manifest.publish(ta, record), { ok: true, wrote: true });
      assert.equal(manifest.manifests(ta, A).found.length, 1);
      assert.equal(manifest.publishTombstone(ta, A, header.parent).wrote, true);
      assert.deepEqual(manifest.publishTombstone(ta, A, header.parent), { ok: true, wrote: false });
      assert.deepEqual(manifest.publishTombstone(ta, A, '2'.repeat(64)), { ok: false, reason: 'conflict' });
      const stoneFile = fileOf(ta, objects.tombstoneName(ta, A));
      fs.rmSync(stoneFile);
      fs.mkdirSync(stoneFile);
      assert.deepEqual(manifest.publishTombstone(ta, A, header.parent), { ok: false, reason: 'unreadable' });
      assert.equal(fs.statSync(stoneFile).isDirectory(), true);
      ok('an object is replaced only when it was read and failed authentication, never when it is a placeholder, unreadable or authentic');
    }

    // 10 --------------------------------------------------------------------------------------------
    {
      const { list: [a, b, c, d], ts: [ta, tb, tc, td] } = hubs('a', 'b', 'c', 'd');
      const live = pattern(partBytes + 100, 12);
      const dead = pattern(partBytes + 200, 13);
      const first = pattern(3000, 14);
      const lateDead = pattern(partBytes + 200, 15);
      // The edit that will win: the same slot, with bytes whose manifest has the larger version.
      add(a, { id: 'edit', name: 'edit.bin', status: 'present', bytes: first });
      files.status(a);
      const slot = slotOf(a, 'edit');
      let second;
      for (let seed = 50; !second; seed++) if (versionOf(slot, pattern(3000, seed)) > versionOf(slot, first)) second = pattern(3000, seed);
      for (const [id, bytes] of [['live', live], ['dead', dead]]) add(a, { id, name: id + '.bin', status: 'present', bytes });
      for (const db of [b, d]) for (const id of ['live', 'dead', 'edit']) add(db, { id, name: id + '.bin' });
      // The offline hub holds its own, different copy of the file that is about to be deleted.
      add(c, { id: 'dead', name: 'dead.bin', status: 'present', bytes: lateDead });
      for (const db of [a, b, c, d]) files.status(db);
      const slots = Object.fromEntries(['live', 'dead', 'edit'].map(id => [id, slotOf(a, id)]));
      for (const id of ['live', 'dead', 'edit']) {
        assert.equal(merge.publishFile(a, ta, id).done, true, id);
        assert.equal(receive(b, tb, slots[id].A).landed.swapped, true, id);
      }
      assert.deepEqual(kinds(ta), { manifest: 3, part: 5 });
      const firstFile = partFile(ta, slots.edit.A, digestOf(first), 0);
      const firstPart = fs.readFileSync(firstFile);

      // The first edit is published beside the second. Neither hub holds the winner yet, so nothing goes.
      a.prepare("UPDATE attachments SET content = ? WHERE id = 'edit'").run(second);
      files.status(a);
      assert.equal(merge.publishFile(a, ta, 'edit').done, true);
      assert.deepEqual(kinds(ta), { manifest: 4, part: 6 });
      assert.deepEqual({ ...collect(b, tb), done: undefined, next: undefined }, { temps: 0, parts: 0, manifests: 0, skipped: 0, examined: 6, done: undefined, next: undefined });
      assert.deepEqual(kinds(ta), { manifest: 4, part: 6 });

      // A delete: the tombstone is in the folder, but a hub that has not recorded it removes nothing.
      a.exec("DELETE FROM attachments WHERE id = 'dead'");
      assert.equal(merge.publishTombstones(a, ta).published, 1);
      // A hub that was offline uploads its own copy of the deleted file late, parts and manifest.
      const lateSlot = slotOf(c, 'dead');
      assert.equal(lateSlot.A, slots.dead.A);
      assert.equal(manifest.publish(tc, manifest.build({ A: lateSlot.A, parent: lateSlot.parent, ids: ['src-dead'], status: 'present',
        digest: digestOf(lateDead), size: lateDead.length, parts: 2 })).ok, true);
      assert.equal(transfer.send(c, tc, 'dead').done, true);
      assert.deepEqual(kinds(ta), { manifest: 5, part: 8, tombstone: 1 });
      const unapplied = collect(d, td);
      assert.deepEqual({ parts: unapplied.parts, manifests: unapplied.manifests, temps: unapplied.temps }, { parts: 0, manifests: 0, temps: 0 });
      assert.deepEqual(kinds(ta), { manifest: 5, part: 8, tombstone: 1 });

      // Odd files that must never go: a part nobody has a manifest for, junk, a foreign object, and files that
      // only look like temporary files.
      const orphanDigest = sha('orphan');
      const orphanName = objects.nameOf(ta, { A: slots.live.A, digest: orphanDigest, position: 0 });
      const orphanBytes = Buffer.from('orphan part');
      objects.write(ta, orphanName, objects.seal(ta, orphanName, { A: slots.live.A, parent: slots.live.parent, digest: orphanDigest,
        position: 0, parts: 1, size: orphanBytes.length, length: orphanBytes.length, sha256: sha(orphanBytes) }, orphanBytes));
      const junkName = `ab/${'c'.repeat(64)}.obj`;
      objects.write(ta, junkName, Buffer.concat([Buffer.from([1]), randomBytes(4124)]));
      const strangerName = `cd/${'d'.repeat(64)}.obj`;
      const strangerT = objects.transport({ folder: ta.folder, group: 'e'.repeat(32), key: randomBytes(32) });
      objects.write(ta, strangerName, objects.seal(strangerT, strangerName, { A: slots.dead.A, parent: slots.dead.parent, digest: sha('x'),
        position: 0, parts: 1, size: 1, length: 1, sha256: sha(Buffer.from('x')) }, Buffer.from('x')));
      const temp = (dirName, name) => {
        const file = path.join(folderOf(ta), dirName, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'half written');
        return file;
      };
      const oldTemp = temp('ab', `.${'1'.repeat(8)}-1111-1111-1111-${'1'.repeat(12)}.tmp`);
      const freshTemp = temp('ab', `.${'2'.repeat(8)}-2222-2222-2222-${'2'.repeat(12)}.tmp`);
      const lookalike = temp('ab', '.not-a-temp.tmp');
      const stranger = temp('ab', 'notes.txt');
      const eight = new Date(Date.now() - 8 * day);
      fs.utimesSync(oldTemp, eight, eight);
      fs.utimesSync(lookalike, eight, eight);
      fs.utimesSync(stranger, eight, eight);
      const outcome = result => ({ temps: result.temps, parts: result.parts, manifests: result.manifests });

      // A dead part that cannot be read now is left alone, and so is its manifest, because parts go first.
      // The old temporary file, the dead copies and the manifest and parts that lost to the better edit go.
      const deadFirst = partFile(ta, slots.dead.A, digestOf(dead), 0);
      const held = unavailable(deadFirst, () => collect(a, ta));
      assert.deepEqual(outcome(held), { temps: 1, parts: 4, manifests: 2 });
      assert.ok(held.skipped >= 4);
      assert.equal(fs.existsSync(deadFirst), true);
      assert.equal(fs.existsSync(oldTemp), false);
      for (const file of [freshTemp, lookalike, stranger, fileOf(ta, orphanName), fileOf(ta, junkName), fileOf(ta, strangerName)]) {
        assert.equal(fs.existsSync(file), true, file);
      }
      assert.equal(fs.existsSync(firstFile), false);
      assert.equal(a.prepare('SELECT count(*) AS n FROM file_retired').get().n, 1);

      // The next pass finishes the dead slot, and a repeat does nothing.
      assert.deepEqual(outcome(collect(a, ta)), { temps: 0, parts: 1, manifests: 1 });
      assert.deepEqual(outcome(collect(a, ta)), { temps: 0, parts: 0, manifests: 0 });
      assert.deepEqual(kinds(ta), { manifest: 2, part: 6, tombstone: 1, temp: 1, other: 2 });

      // Late uploads after the manifests are gone are still found: a part of the retired digest, and a part
      // of the deleted file.
      fs.writeFileSync(firstFile, firstPart);
      assert.equal(transfer.send(c, tc, 'dead').work.sealed, 2);
      assert.deepEqual(outcome(collect(a, ta)), { temps: 0, parts: 3, manifests: 0 });
      assert.deepEqual(kinds(ta), { manifest: 2, part: 6, tombstone: 1, temp: 1, other: 2 });

      // A hub that applies the tombstone collects the same way, and the live files were never touched: a
      // hub that has none of them still receives both from the folder.
      assert.equal(merge.receiveTombstones(b, tb).applied, 1);
      assert.deepEqual(outcome(collect(b, tb)), { temps: 0, parts: 0, manifests: 0 });
      for (const id of ['live', 'edit']) assert.equal(receive(d, td, slots[id].A).landed.swapped, true, id);
      assert.deepEqual(contents(d), { 'live.bin': live, 'dead.bin': null, 'edit.bin': second });
      ok('collection removes old temporary files, dead parts and manifests and losing digests, and leaves unreadable, unauthenticated, unexplained and live objects alone');
    }

    // 11 --------------------------------------------------------------------------------------------
    {
      const { list: [a], ts: [ta] } = hubs('a');
      for (const id of ['x', 'y', 'z']) {
        add(a, { id, name: id + '.bin', status: 'present', bytes: pattern(2000, id.charCodeAt(0)) });
        files.status(a);
        assert.equal(merge.publishFile(a, ta, id).done, true);
      }
      const seen = [];
      let after = '';
      let finished = false;
      for (let pass = 0; pass < 4 && !finished; pass++) {
        const swept = collect(a, ta, { limit: 1, after });
        seen.push(swept.examined);
        finished = swept.done;
        after = swept.next;
      }
      assert.deepEqual(seen, [1, 1, 1]);
      assert.equal(finished, true);
      assert.deepEqual(kinds(ta), { manifest: 3, part: 3 });
      // File sync is still off: nothing here made it report enabled, and the hub's own sync is unchanged.
      assert.equal(files.status(a).enabled, false);
      assert.equal(sync.status(a).enabled, true);
      ok('collection works in bounded slices, removes nothing live, and file sync still reports enabled false');
    }

    // 12 --------------------------------------------------------------------------------------------
    {
      const { list: [a, b], ts: [ta, tb] } = hubs('a', 'b');
      const theirs = pattern(partBytes + 900, 16);
      const mine = pattern(4000, 17);
      add(a, { id: 'fetch', name: 'fetch.bin', status: 'present', bytes: theirs });
      add(b, { id: 'fetch', name: 'fetch.bin' });
      files.status(a);
      files.status(b);
      const { A } = slotOf(b, 'fetch');
      merge.publishFile(a, ta, 'fetch');
      // Another process fills the local file while the parts are being fetched, after the copy was judged.
      const first = partFile(tb, A, digestOf(theirs), 0);
      const real = fs.openSync;
      let edited = false;
      fs.openSync = function patched(target, ...rest) {
        if (!edited && path.resolve(String(target)) === first) {
          edited = true;
          b.prepare("UPDATE attachments SET status = 'present', content = ? WHERE id = 'fetch'").run(mine);
        }
        return real.call(this, target, ...rest);
      };
      let looked;
      try { looked = merge.consider(b, tb, A); } finally { fs.openSync = real; }
      assert.equal(edited, true);
      assert.equal(looked.outcome, 'staged');
      files.status(b);
      // The edit never took part in the tie-break, so it is not overwritten.
      assert.deepEqual(merge.settle(b, A), { ok: false, reason: 'changed' });
      assert.deepEqual(contents(b)['fetch.bin'], mine);
      assert.deepEqual(staged(b), { jobs: 0, parts: 0 });
      assert.equal(count(b, 'file_candidates'), 0);
      // The next look judges the edit against the manifest, and both hubs agree afterwards.
      assert.equal(merge.publishFile(b, tb, 'fetch').ok, true);
      for (const [db, t] of [[a, ta], [b, tb]]) receive(db, t, A);
      assert.deepEqual(contents(a)['fetch.bin'], contents(b)['fetch.bin']);
      ok('a local fill that lands while the parts are being fetched is judged first and is never overwritten unseen');
    }

    // 13 --------------------------------------------------------------------------------------------
    {
      const { list: [a, b, c, d], ts: [ta, tb, tc, td] } = hubs('a', 'b', 'c', 'd');
      const bytes = pattern(2000, 18);
      add(a, { id: 'gone', name: 'gone.bin', status: 'present', bytes });
      files.status(a);
      const { A } = slotOf(a, 'gone');
      merge.publishFile(a, ta, 'gone');
      a.exec("DELETE FROM attachments WHERE id = 'gone'");
      merge.publishTombstones(a, ta);
      // Three hubs hold a present copy that their scan has not indexed yet, and learn of the delete first.
      for (const [db, t] of [[b, tb], [c, tc], [d, td]]) {
        add(db, { id: 'gone', name: 'gone.bin', status: 'present', bytes });
        assert.deepEqual(merge.receiveTombstones(db, t), { applied: 0, replayed: 0, recorded: 1, waiting: 0, refused: 0 });
        files.status(db);
        assert.equal(slotOf(db, 'gone').A, A);
      }
      const rows = db => db.prepare("SELECT count(*) AS n FROM attachments WHERE id = 'gone'").get().n;
      // The next tombstone pass removes the file once the slot is there.
      assert.deepEqual(merge.receiveTombstones(b, tb), { applied: 1, replayed: 0, recorded: 0, waiting: 0, refused: 0 });
      assert.equal(rows(b), 0);
      assert.deepEqual(contents(b), {});
      assert.equal(count(b, 'file_slots'), 0);
      assert.deepEqual(merge.receiveTombstones(b, tb), { applied: 0, replayed: 1, recorded: 0, waiting: 0, refused: 0 });
      // A look at the slot or a publish settles it too, and nothing is written for the deleted file.
      assert.deepEqual(merge.consider(c, tc, A), { ok: true, outcome: 'deleted' });
      assert.equal(rows(c), 0);
      const written = objects.walk(td).entries.length;
      assert.deepEqual(merge.publishFile(d, td, 'gone'), { ok: false, reason: 'deleted' });
      assert.equal(rows(d), 0);
      assert.equal(objects.walk(td).entries.length, written);
      // Once removed, the tombstone is spent: a deliberate import of the same file afterwards stays.
      add(b, { id: 'again', source: 'src-gone', name: 'again.bin', status: 'present', bytes });
      files.status(b);
      assert.equal(slotOf(b, 'again').A, A);
      assert.deepEqual(merge.receiveTombstones(b, tb).replayed, 1);
      assert.deepEqual(merge.consider(b, tb, A), { ok: false, reason: 'deleted' });
      assert.deepEqual(merge.publishFile(b, tb, 'again'), { ok: false, reason: 'deleted' });
      assert.equal(b.prepare("SELECT count(*) AS n FROM attachments WHERE id = 'again'").get().n, 1);
      ok('a tombstone that arrived before the slot was indexed removes the file once the slot appears, and only once');
    }
  } finally {
    for (const db of handles) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};
