'use strict';

// PR 3 of the file sync design: sealed object transport and resumable hashing. File sync stays disabled,
// so these tests call lib/hub/sync-transfer.js directly with temporary paired hubs sharing a temporary
// folder. No real hub, no network. Files are read back through the owner export, as in the PR 2 tests.
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub } = require('../lib/hub/store');
const sync = require('../lib/hub/sync');
const files = require('../lib/hub/sync-files');
const stage = require('../lib/hub/sync-stage');
const objects = require('../lib/hub/sync-objects');
const transfer = require('../lib/hub/sync-transfer');
const { exportCanonical, redactHub } = require('../lib/hub/owner');
const { saveChunks } = require('../lib/hub/import-payload');
const { saveBlob } = require('../lib/hub/artifacts');

const date = '2026-12-16T00:00:00.000Z';
const { partBytes } = stage;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// Deterministic binary bytes, so a wrong byte or a wrong order shows up in a comparison.
const pattern = (length, seed) => Buffer.from(Array.from({ length }, (_, i) => (i * 31 + (i >> 8) + seed) & 255));
const pieces = (bytes, size = 48 * 1024) => Array.from({ length: Math.ceil(bytes.length / size) },
  (_, i) => bytes.subarray(i * size, (i + 1) * size));
const digestOf = bytes => stage.fileDigest(pieces(bytes, partBytes).map(sha));
const offerOf = sent => ({ A: sent.A, parent: sent.parent, digest: sent.digest, size: sent.size, version: sent.generation });

module.exports = function testTransfer(ok) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-transfer-'));
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) };
  const handles = new Map();
  let groups = 0;
  let exports = 0;

  function seedHistory(db) {
    db.exec(`INSERT INTO provider_accounts VALUES ('a','codex','Owner','${date}');
      INSERT INTO conversations VALUES ('c',NULL,'Orchard notes','${date}','${date}');
      INSERT INTO conversation_segments VALUES ('s','c','a','session',NULL,'import','${date}',NULL);
      INSERT INTO messages VALUES ('m','s',NULL,1,'user','text',NULL,'${date}',NULL,NULL),
        ('other','s',NULL,2,'user','text',NULL,'${date}',NULL,NULL)`);
  }

  // A shared folder and the hubs around it. Every hub starts with the same history, so two hubs that
  // import the same file agree on its slot.
  function group() {
    const dir = path.join(root, `group-${++groups}`);
    const shared = path.join(dir, 'shared');
    fs.mkdirSync(shared, { recursive: true });
    const hub = name => {
      const folder = path.join(dir, name);
      const db = openHub(folder);
      handles.set(db, folder);
      if (!db.prepare('SELECT 1 FROM messages').get()) seedHistory(db);
      return db;
    };
    return {
      shared, hub,
      reopen(db) {
        const folder = handles.get(db);
        db.close();
        handles.delete(db);
        const again = openHub(folder);
        handles.set(again, folder);
        return again;
      },
      init: db => sync.init(db, shared, { keystore, recovery: true }),
      join: (db, owner) => sync.configure(db, shared, { group: sync.config(owner).group_id,
        key: keys.get(sync.config(owner).device), keystore })
    };
  }

  function add(db, { id, source, name = id + '.bin', message = 'm', kind = 'file', status = 'missing', note = null, bytes = null }) {
    const inline = bytes && bytes.length <= partBytes ? bytes : null;
    db.prepare('INSERT INTO attachments VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? THEN zeroblob(0) ELSE ? END)')
      .run(id, message, name, kind, status, note, Number(inline?.length === 0), inline);
    if (bytes && bytes.length > partBytes) saveChunks(db, id, pieces(bytes));
    db.prepare("INSERT INTO import_keys VALUES ('attachment', ?, ?)").run(source, id);
  }

  // Every attachment by name, read through the owner export like any other reader.
  function contents(db) {
    const file = path.join(root, `export-${++exports}.jsonl`);
    exportCanonical(db, file);
    const records = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    fs.rmSync(file);
    return Object.fromEntries(records.filter(record => record.type === 'attachment').map(record => [record.name,
      record.content_base64 === null ? null : Buffer.from(record.content_base64, 'base64')]));
  }

  const folderOf = t => path.join(t.folder, 'spar-sync', 'files-v1');
  const pathOf = (t, offer, position) => path.join(folderOf(t), ...objects.nameOf(t, { A: offer.A, digest: offer.digest, position }).split('/'));
  function objectFiles(t) {
    const found = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else found.push(full);
      }
    };
    if (fs.existsSync(folderOf(t))) walk(folderOf(t));
    return found.sort();
  }
  const stagedRows = db => db.prepare('SELECT (SELECT count(*) FROM file_stage_jobs) AS jobs, (SELECT count(*) FROM file_stage_parts) AS parts').get();
  const verdict = result => ({ ok: result.ok, state: result.state, refused: result.refused, waiting: result.waiting });

  try {
    // 1 ---------------------------------------------------------------------------------------------
    {
      const g = group();
      const a = g.hub('a');
      const b = g.hub('b');
      g.init(a);
      g.join(b, a);
      const ta = objects.forHub(a, keystore);
      const tb = objects.forHub(b, keystore);
      // Sizes around the SHA-256 padding blocks and the part boundary, empty and chunked files included.
      const sizes = [0, 1, 55, 56, 63, 64, 65, partBytes - 1, partBytes, partBytes + 1, 2 * partBytes + 5000];
      const wanted = {};
      sizes.forEach((size, index) => {
        const bytes = pattern(size, index);
        wanted[`f${size}.bin`] = bytes;
        add(a, { id: `s${index}`, source: `src-${index}`, name: `f${size}.bin`, status: 'present', bytes });
        add(b, { id: `r${index}`, source: `src-${index}`, name: `f${size}.bin` });
      });
      const quarantine = require('../lib/hub/quarantine');
      for (const hub of [a, b]) assert.equal(quarantine.release(hub, 'c').attachments, sizes.length);
      files.status(a);
      files.status(b);
      assert.deepEqual(contents(b), Object.fromEntries(sizes.map(size => [`f${size}.bin`, null])));
      sizes.forEach((size, index) => {
        const bytes = wanted[`f${size}.bin`];
        const sent = transfer.send(a, ta, `s${index}`);
        assert.equal(sent.ok, true, JSON.stringify(sent));
        assert.equal(sent.done, true);
        assert.equal(sent.parts, Math.ceil(size / partBytes));
        assert.equal(sent.digest, digestOf(bytes));
        assert.equal(sent.work.wrote, sent.parts);
        const offer = offerOf(sent);
        assert.equal(b.prepare('SELECT local_id FROM file_slots WHERE A = ?').get(offer.A).local_id, `r${index}`);
        const got = transfer.receive(b, tb, offer);
        assert.deepEqual(verdict(got), { ok: true, state: 'verified', refused: [], waiting: [] }, String(size));
        assert.deepEqual(stage.swap(b, offer.A, offer.version), { swapped: true, status: 'present', bytes: size });
      });
      assert.deepEqual(quarantine.held(a, 'c'), {});
      assert.deepEqual(quarantine.held(b, 'c'), { held_attachments: sizes.length });
      assert.deepEqual(contents(b), wanted);
      assert.deepEqual(contents(a), wanted);
      assert.deepEqual({ ...stagedRows(b) }, { jobs: 0, parts: 0 });
      // The same objects serve a second receive: nothing is written again and the bytes stay identical.
      const again = transfer.send(a, ta, 's10');
      assert.deepEqual(again.work, { hashed: 0, sealed: 0, wrote: 0, reused: 0 });
      ok('inline, empty, boundary and chunked files cross two paired folders into staging and read back identical bytes after the swap');
    }

    // 2 ---------------------------------------------------------------------------------------------
    {
      const g = group();
      let a = g.hub('a');
      const b = g.hub('b');
      g.init(a);
      g.join(b, a);
      const tb = objects.forHub(b, keystore);
      const big = pattern(2 * partBytes + 5000, 3);
      const two = pattern(partBytes + 5000, 4);
      const crash = pattern(partBytes + 5000, 5);
      const edit = pattern(partBytes + 5000, 6);
      const silent = pattern(partBytes + 5000, 7);
      const specs = { big, mid: two, written: crash, edit, silent };
      for (const [id, bytes] of Object.entries(specs)) {
        add(a, { id, source: `src-${id}`, name: `${id}.bin`, status: 'present', bytes });
        add(b, { id: 'r-' + id, source: `src-${id}`, name: `${id}.bin` });
      }
      files.status(a);
      files.status(b);
      const deliver = (id, bytes, sent) => {
        const offer = offerOf(sent);
        assert.deepEqual(verdict(transfer.receive(b, tb, offer)), { ok: true, state: 'verified', refused: [], waiting: [] }, id);
        assert.equal(stage.swap(b, offer.A, offer.version).swapped, true, id);
        assert.deepEqual(contents(b)[`${id}.bin`], bytes, id);
      };

      // Stop in the middle of sealing, restart the hub and carry on.
      let ta = objects.forHub(a, keystore);
      const first = transfer.send(a, ta, 'big', { budget: 4 });
      assert.deepEqual({ done: first.done, hashed: first.hashed, sealed: first.sealed, work: first.work },
        { done: false, hashed: 3, sealed: 1, work: { hashed: 3, sealed: 1, wrote: 1, reused: 0 } });
      const offer = offerOf(first);
      const before = fs.statSync(pathOf(ta, offer, 0), { bigint: true });
      const bytesBefore = fs.readFileSync(pathOf(ta, offer, 0));
      a = g.reopen(a);
      ta = objects.forHub(a, keystore);
      const second = transfer.send(a, ta, 'big');
      assert.deepEqual({ done: second.done, sealed: second.sealed, work: second.work },
        { done: true, sealed: 3, work: { hashed: 0, sealed: 2, wrote: 2, reused: 0 } });
      assert.equal(second.digest, first.digest);
      const after = fs.statSync(pathOf(ta, offer, 0), { bigint: true });
      assert.deepEqual([after.ino, after.mtimeNs, after.size], [before.ino, before.mtimeNs, before.size]);
      assert.deepEqual(fs.readFileSync(pathOf(ta, offer, 0)), bytesBefore);
      assert.equal(objectFiles(ta).length, 3);
      deliver('big', big, second);

      // Stop in the middle of hashing: the digest of the part already hashed is not computed again.
      let hashedSteps = 0;
      assert.throws(() => transfer.send(a, ta, 'mid', { step: name => { if (name === 'hashed' && ++hashedSteps === 1) throw new Error('crash while hashing'); } }),
        /crash while hashing/);
      assert.equal(a.prepare("SELECT count(*) AS n FROM file_send_parts WHERE local_id = 'mid'").get().n, 1);
      a = g.reopen(a);
      ta = objects.forHub(a, keystore);
      const resumed = transfer.send(a, ta, 'mid');
      assert.deepEqual({ done: resumed.done, work: resumed.work }, { done: true, work: { hashed: 1, sealed: 2, wrote: 2, reused: 0 } });
      deliver('mid', two, resumed);

      // Stop after an object was written but before its receipt: the authentic object is reused.
      assert.throws(() => transfer.send(a, ta, 'written', { step: name => { if (name === 'written') throw new Error('crash after write'); } }),
        /crash after write/);
      assert.equal(a.prepare("SELECT count(*) AS n FROM file_send_parts WHERE local_id = 'written' AND sealed = 1").get().n, 0);
      a = g.reopen(a);
      ta = objects.forHub(a, keystore);
      const reused = transfer.send(a, ta, 'written');
      assert.deepEqual({ done: reused.done, work: reused.work }, { done: true, work: { hashed: 0, sealed: 2, wrote: 1, reused: 1 } });
      deliver('written', crash, reused);

      // A lost object is sealed again, and the others are left alone.
      const lost = pathOf(ta, offerOf(resumed), 1);
      const kept = fs.statSync(pathOf(ta, offerOf(resumed), 0), { bigint: true }).mtimeNs;
      fs.rmSync(lost);
      const repaired = transfer.send(a, ta, 'mid');
      assert.deepEqual(repaired.work, { hashed: 0, sealed: 1, wrote: 1, reused: 0 });
      assert.equal(fs.statSync(pathOf(ta, offerOf(resumed), 0), { bigint: true }).mtimeNs, kept);

      // A file edited through the normal path starts again from the first part.
      const partial = transfer.send(a, ta, 'edit', { budget: 3 });
      assert.equal(partial.done, false);
      const edited = pattern(partBytes + 5000, 60);
      a.prepare("DELETE FROM attachment_chunks WHERE attachment_id = 'edit'").run();
      saveChunks(a, 'edit', pieces(edited));
      a.prepare("UPDATE attachments SET note = 'edited' WHERE id = 'edit'").run();
      files.status(a);
      const restarted = transfer.send(a, ta, 'edit');
      assert.equal(restarted.work.hashed, 2);
      assert.equal(restarted.digest, digestOf(edited));
      assert.notEqual(restarted.digest, partial.digest);
      deliver('edit', edited, restarted);

      // A byte changed behind the hash is caught when its part is sealed. Nothing wrong is written.
      transfer.send(a, ta, 'silent', { budget: 2 });
      a.prepare(`UPDATE attachment_chunks SET content = zeroblob(length(content)) WHERE attachment_id = 'silent'
        AND position = (SELECT max(position) FROM attachment_chunks WHERE attachment_id = 'silent')`).run();
      assert.deepEqual(transfer.send(a, ta, 'silent'), { ok: false, reason: 'changed' });
      assert.equal(a.prepare("SELECT count(*) AS n FROM file_send_parts WHERE local_id = 'silent'").get().n, 0);
      const changed = transfer.send(a, ta, 'silent');
      assert.equal(changed.done, true);
      assert.equal(changed.work.hashed, 2);
      const current = contents(a)['silent.bin'];
      assert.notDeepEqual(current, silent);
      deliver('silent', current, changed);
      ok('a restart mid-hash, mid-seal and between write and receipt resumes without hashing or sending completed parts again, and a changed file starts over');
    }

    // 3 ---------------------------------------------------------------------------------------------
    {
      const g = group();
      const a = g.hub('a');
      g.init(a);
      const ta = objects.forHub(a, keystore);
      const groupKey = keys.get(sync.config(a).device);
      const target = pattern(partBytes + 5000, 1);
      const twin = pattern(partBytes + 5000, 2);
      add(a, { id: 'target', source: 'src-target', name: 'target.bin', status: 'present', bytes: target });
      add(a, { id: 'twin', source: 'src-twin', name: 'twin.bin', status: 'present', bytes: twin });
      files.status(a);
      const offer = offerOf(transfer.send(a, ta, 'target'));
      const twinOffer = offerOf(transfer.send(a, ta, 'twin'));
      const path0 = pathOf(ta, offer, 0);
      const path1 = pathOf(ta, offer, 1);
      const good = [fs.readFileSync(path0), fs.readFileSync(path1)];
      const restore = () => {
        for (const [file, bytes] of [[path0, good[0]], [path1, good[1]]]) {
          fs.rmSync(file, { force: true });
          fs.writeFileSync(file, bytes);
        }
      };
      const flip = (file, at) => {
        const bytes = fs.readFileSync(file);
        bytes[at] ^= 1;
        fs.writeFileSync(file, bytes);
      };
      const header = (position, bytes, overrides = {}) => ({ A: offer.A, parent: offer.parent, digest: offer.digest,
        position, parts: 2, size: offer.size, length: bytes.length, sha256: sha(bytes), ...overrides });
      const name1 = objects.nameOf(ta, { A: offer.A, digest: offer.digest, position: 1 });
      const part1 = target.subarray(partBytes);
      let trials = 0;

      function receiver() {
        const db = g.hub('receiver-' + ++trials);
        add(db, { id: 'r-target', source: 'src-target', name: 'target.bin' });
        add(db, { id: 'r-twin', source: 'src-twin', name: 'twin.bin' });
        files.status(db);
        return db;
      }
      // Damage the shared folder, receive, expect a refusal and nothing visible. Then put the good objects
      // back: the same receiver finishes the copy from where it was, and the bytes are exact.
      function trial(label, damage, expected, { using = ta } = {}) {
        const db = receiver();
        damage();
        const result = transfer.receive(db, using, offer);
        assert.deepEqual({ ok: result.ok, have: result.have, refused: result.refused, waiting: result.waiting },
          { ok: false, have: expected.have, refused: expected.refused, waiting: expected.waiting ?? [] }, label);
        const text = JSON.stringify(result);
        assert.equal(text.includes(root) || text.includes('target'), false, label);
        assert.equal(db.prepare("SELECT status FROM attachments WHERE id = 'r-target'").get().status, 'missing', label);
        assert.equal(contents(db)['target.bin'], null, label);
        restore();
        const later = transfer.receive(db, ta, offer);
        assert.deepEqual(verdict(later), { ok: true, state: 'verified', refused: [], waiting: [] }, label);
        assert.equal(stage.swap(db, offer.A, offer.version).swapped, true, label);
        assert.deepEqual(contents(db)['target.bin'], target, label);
        return db;
      }

      const bad = reason => position => ({ position, reason });
      trial('flipped ciphertext', () => flip(path1, 200), { have: [0], refused: [bad('auth')(1)] });
      trial('flipped tag', () => flip(path0, 20), { have: [1], refused: [bad('auth')(0)] });
      trial('truncated', () => fs.truncateSync(path1, good[1].length - 100), { have: [0], refused: [bad('truncated')(1)] });
      trial('truncated to a block boundary', () => fs.truncateSync(path1, good[1].length - 4096), { have: [0], refused: [bad('auth')(1)] });
      trial('emptied', () => fs.truncateSync(path1, 0), { have: [0], refused: [bad('truncated')(1)] });
      trial('extended', () => fs.appendFileSync(path1, Buffer.alloc(4096)), { have: [0], refused: [bad('auth')(1)] });
      trial('junk', () => fs.writeFileSync(path1, randomBytes(5000)), { have: [0], refused: [bad('truncated')(1)] });
      trial('block sized junk', () => fs.writeFileSync(path1, Buffer.concat([Buffer.from([1]), randomBytes(4124)])),
        { have: [0], refused: [bad('auth')(1)] });
      trial('unknown version', () => {
        const bytes = fs.readFileSync(path1);
        bytes[0] = 2;
        fs.writeFileSync(path1, bytes);
      }, { have: [0], refused: [bad('version')(1)] });
      trial('reordered', () => {
        fs.writeFileSync(path0, good[1]);
        fs.writeFileSync(path1, good[0]);
      }, { have: [], refused: [bad('auth')(0), bad('auth')(1)] });
      trial('replayed from another slot', () => fs.copyFileSync(pathOf(ta, twinOffer, 1), path1),
        { have: [0], refused: [bad('auth')(1)] });
      trial('replayed from another position of the same file', () => fs.copyFileSync(path0, path1),
        { have: [0], refused: [bad('auth')(1)] });
      // Names are keyed, so a reader with another key or group finds none of the objects at all.
      const strangerKey = objects.transport({ folder: ta.folder, group: ta.group, key: randomBytes(32) });
      trial('wrong key', () => {}, { have: [], refused: [], waiting: [0, 1] }, { using: strangerKey });
      trial('wrong group', () => {}, { have: [], refused: [], waiting: [0, 1] },
        { using: objects.transport({ folder: ta.folder, group: 'f'.repeat(32), key: groupKey }) });
      // An object sealed by someone else and placed under the right name never authenticates.
      trial('sealed with another key', () => fs.writeFileSync(path1, objects.seal(strangerKey, name1, header(1, part1), part1)),
        { have: [0], refused: [bad('auth')(1)] });
      const other = objects.transport({ folder: ta.folder, group: 'e'.repeat(32), key: groupKey });
      trial('sealed in another group', () => fs.writeFileSync(path1, objects.seal(other, name1, header(1, part1), part1)),
        { have: [0], refused: [bad('auth')(1)] });
      trial('sealed for another slot', () => fs.writeFileSync(path1, objects.seal(ta, name1, header(1, part1, { A: twinOffer.A }), part1)),
        { have: [0], refused: [bad('mismatch')(1)] });
      trial('sealed for another position', () => fs.writeFileSync(path1, objects.seal(ta, name1, header(0, part1), part1)),
        { have: [0], refused: [bad('mismatch')(1)] });
      // Validly sealed, right slot and position, but the bytes do not add up to the promised digest.
      const forged = Buffer.from(part1);
      forged[0] ^= 255;
      const damaged = trial('validly sealed bytes with a wrong whole digest',
        () => fs.writeFileSync(path1, objects.seal(ta, name1, header(1, forged), forged)),
        { have: [], refused: [{ position: null, reason: 'digest' }] });
      assert.deepEqual({ ...stagedRows(damaged) }, { jobs: 0, parts: 0 });
      trial('missing object', () => fs.rmSync(path1), { have: [0], refused: [], waiting: [1] });
      // A shared folder that has no file objects yet is waited on, not refused.
      trial('empty shared folder', () => {}, { have: [], refused: [], waiting: [0, 1] },
        { using: objects.transport({ folder: fs.mkdtempSync(path.join(root, 'empty-')), group: ta.group, key: groupKey }) });
      // A link in place of an object is never followed.
      let linked = true;
      try { fs.rmSync(path1); fs.symlinkSync(path0, path1); } catch { linked = false; }
      if (linked) trial('symbolic link', () => {}, { have: [0], refused: [bad('invalid')(1)] });
      restore();

      // A refused file does not hold up another one, and the next good object still applies.
      const db = receiver();
      const twinPath = pathOf(ta, twinOffer, 1);
      const twinGood = fs.readFileSync(twinPath);
      flip(twinPath, 300);
      assert.deepEqual(transfer.receive(db, ta, twinOffer).refused, [bad('auth')(1)]);
      assert.deepEqual(verdict(transfer.receive(db, ta, offer)), { ok: true, state: 'verified', refused: [], waiting: [] });
      assert.deepEqual(stage.tick(db), { cleaned: 0, verified: 0, swapped: 1, refused: [], deferred: 0 });
      fs.writeFileSync(twinPath, twinGood);
      assert.deepEqual(verdict(transfer.receive(db, ta, twinOffer)), { ok: true, state: 'verified', refused: [], waiting: [] });
      assert.deepEqual(stage.tick(db), { cleaned: 0, verified: 0, swapped: 1, refused: [], deferred: 0 });
      assert.deepEqual(contents(db), { 'target.bin': target, 'twin.bin': twin });
      ok('corrupted, truncated, reordered, replayed, foreign and wrong-key objects are refused and reported, and later good objects still apply');
    }

    // 4 ---------------------------------------------------------------------------------------------
    {
      const g = group();
      const a = g.hub('a');
      g.init(a);
      const ta = objects.forHub(a, keystore);
      const phrase = Buffer.from('Blue Lake Supply secret ledger. ');
      const ledger = Buffer.concat([...Array(40000)].map(() => phrase)).subarray(0, partBytes + 3000);
      const name = 'Blue Lake Supply invoice.pdf';
      add(a, { id: 'ledger', source: 'src-ledger', name, status: 'present', bytes: ledger });
      files.status(a);
      const journalFiles = () => fs.readdirSync(path.join(ta.folder, 'spar-sync', 'v2'), { recursive: true }).length;
      const journalBefore = journalFiles();
      const sent = transfer.send(a, ta, 'ledger');
      assert.equal(sent.done, true);
      assert.equal(journalFiles(), journalBefore);
      assert.deepEqual(fs.readdirSync(path.join(ta.folder, 'spar-sync')).sort(), ['files-v1', 'v2']);
      const found = objectFiles(ta);
      assert.equal(found.length, 2);
      const words = [name, 'Blue Lake', 'invoice', 'secret ledger', 'src-ledger', 'Owner', sent.A, sent.parent, sent.digest,
        sync.config(a).group_id, sync.config(a).device];
      const binary = [sent.A, sent.parent, sent.digest].map(value => Buffer.from(value, 'hex'));
      for (const file of found) {
        const relative = path.relative(folderOf(ta), file).split(path.sep);
        assert.match(relative[0], /^[a-f0-9]{2}$/);
        assert.match(relative[1], /^[a-f0-9]{64}\.obj$/);
        assert.equal(relative[1].slice(0, 2), relative[0]);
        const bytes = fs.readFileSync(file);
        assert.equal((bytes.length - 29) % 4096, 0);
        if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        for (const word of [...words, ...binary]) assert.equal(bytes.includes(word), false, String(word).slice(0, 12));
        assert.equal(bytes.includes(ledger.subarray(0, 64)), false);
      }
      for (const entry of fs.readdirSync(folderOf(ta), { recursive: true })) assert.equal(/tmp|Blue|ledger/i.test(entry), false, entry);
      // The names are keyed: the same file in another group gets other names.
      const g2 = group();
      const a2 = g2.hub('a');
      g2.init(a2);
      add(a2, { id: 'ledger', source: 'src-ledger', name, status: 'present', bytes: ledger });
      files.status(a2);
      const t2 = objects.forHub(a2, keystore);
      assert.equal(transfer.send(a2, t2, 'ledger').digest, sent.digest);
      assert.equal(objectFiles(t2).map(file => path.basename(file)).some(base => found.map(file => path.basename(file)).includes(base)), false);
      ok('object names are keyed hashes and no file holds a name, owner, identity, digest or content in the clear');
    }

    // 5 ---------------------------------------------------------------------------------------------
    {
      const g = group();
      const a = g.hub('a');
      const b = g.hub('b');
      g.init(a);
      g.join(b, a);
      add(a, { id: 'one', source: 'src-one', name: 'one.bin', status: 'present', bytes: Buffer.from('one') });
      files.status(a);
      files.status(b);
      for (const db of [a, b]) {
        assert.equal(sync.status(db).enabled, true);
        assert.equal(files.status(db).enabled, false);
        sync.syncIfEnabled(db, keystore);
      }
      sync.syncIfEnabled(a, keystore);
      sync.syncIfEnabled(b, keystore);
      // Normal sync never touches the file folder or the send tables.
      const t = objects.forHub(a, keystore);
      assert.equal(fs.existsSync(folderOf(t)), false);
      assert.equal(files.exists(a, 'file_send_jobs'), false);
      assert.equal(files.exists(a, 'file_send_parts'), false);
      assert.equal(transfer.send(a, t, 'one').done, true);
      for (const db of [a, b]) assert.equal(files.status(db).enabled, false);
      assert.equal(sync.status(a).enabled, true);

      // Only the transfer file reaches the object file, and nothing outside the tests reaches the transfer file.
      const base = path.join(__dirname, '..');
      const sources = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? sources(full) : entry.name.endsWith('.js') ? [full] : [];
      });
      const mentions = word => [...sources(path.join(base, 'lib')), ...sources(path.join(base, 'bin'))]
        .filter(file => fs.readFileSync(file, 'utf8').includes(word)).map(file => path.relative(base, file).split(path.sep).join('/'));
      // Only the file sync modules (merge and collection since PR 4) reach the transport, never normal sync.
      assert.deepEqual(mentions('sync-transfer'), ['lib/hub/sync-collect.js', 'lib/hub/sync-merge.js']);
      assert.deepEqual(mentions('sync-objects'), ['lib/hub/sync-collect.js', 'lib/hub/sync-manifest.js',
        'lib/hub/sync-merge.js', 'lib/hub/sync-transfer.js']);
      ok('file sync still reports enabled false, normal sync never creates the file folder or tables, and nothing calls the transport');
    }

    // 6 ---------------------------------------------------------------------------------------------
    {
      const g = group();
      const a = g.hub('a');
      const b = g.hub('b');
      g.init(a);
      g.join(b, a);
      const ta = objects.forHub(a, keystore);
      const tb = objects.forHub(b, keystore);
      const text = Buffer.from('Blue Lake Supply plan\n');
      const note = bytes => JSON.stringify({ name: 'plan.txt', size: bytes.length, sha256: sha(bytes), created: true, match_id: 'match-1' });
      add(a, { id: 'plan', source: 'src-plan', name: 'plan.txt', kind: 'spar-file', status: 'present', note: note(text) });
      saveBlob(a, 'm', sha(text), text);
      add(b, { id: 'plan', source: 'src-plan', name: 'plan.txt', kind: 'spar-file', status: 'present', note: note(text) });
      // Metadata only: no retained copy, nothing to send, and the path in the note is never followed.
      add(a, { id: 'bare', source: 'src-bare', name: 'bare.txt', message: 'other', kind: 'spar-file', status: 'present', note: note(text) });
      add(a, { id: 'gap', source: 'src-gap', name: 'gap.bin', message: 'other', status: 'missing' });
      files.status(a);
      files.status(b);
      assert.deepEqual(transfer.send(a, ta, 'bare'), { ok: false, reason: 'no_bytes' });
      assert.deepEqual(transfer.send(a, ta, 'gap'), { ok: false, reason: 'not_present' });
      assert.deepEqual(transfer.send(a, ta, 'unknown'), { ok: false, reason: 'unindexed' });
      assert.equal(fs.existsSync(folderOf(ta)), false);
      const sent = transfer.send(a, ta, 'plan');
      assert.equal(sent.done, true);
      const offer = offerOf(sent);
      assert.equal(transfer.receive(b, tb, offer).state, 'verified');
      assert.equal(stage.swap(b, offer.A, offer.version).swapped, true);
      assert.deepEqual(contents(b)['plan.txt'], text);
      assert.equal(b.prepare('SELECT count(*) AS n FROM artifact_blobs').get().n, 1);

      // A retained copy that does not match its checksum is refused before anything is written.
      const wrong = group();
      const c = wrong.hub('c');
      wrong.init(c);
      const tc = objects.forHub(c, keystore);
      add(c, { id: 'plan', source: 'src-plan', name: 'plan.txt', kind: 'spar-file', status: 'present', note: note(text) });
      saveBlob(c, 'm', sha(text), Buffer.from('Blue Lake Supply plan!\n'));
      files.status(c);
      assert.deepEqual(transfer.send(c, tc, 'plan'), { ok: false, reason: 'checksum' });
      assert.equal(fs.existsSync(folderOf(tc)), false);

      // A file made private afterwards loses its send state and cannot be sent.
      const big = pattern(partBytes + 10, 8);
      add(a, { id: 'later', source: 'src-later', name: 'later.bin', message: 'other', status: 'present', bytes: big });
      add(a, { id: 'doomed', source: 'src-doomed', name: 'doomed.bin', status: 'present', bytes: big });
      files.status(a);
      transfer.send(a, ta, 'later', { budget: 1 });
      transfer.send(a, ta, 'doomed', { budget: 1 });
      const rows = () => a.prepare('SELECT (SELECT count(*) FROM file_send_jobs) AS jobs, (SELECT count(*) FROM file_send_parts) AS parts').get();
      // The plan sent above keeps its state beside the two partly hashed files.
      assert.deepEqual({ ...rows() }, { jobs: 3, parts: 3 });
      a.exec("INSERT INTO local_only_messages VALUES ('other')");
      assert.deepEqual({ ...rows() }, { jobs: 2, parts: 2 });
      assert.deepEqual(transfer.send(a, ta, 'later'), { ok: false, reason: 'unindexed' });
      a.exec("DELETE FROM attachments WHERE id = 'doomed'");
      assert.deepEqual({ ...rows() }, { jobs: 1, parts: 1 });
      ok('a spar-file sends only its verified retained copy, and private or deleted files lose their send state');
    }

    // 7 ---------------------------------------------------------------------------------------------
    {
      const g = group();
      const a = g.hub('a');
      g.init(a);
      const ta = objects.forHub(a, keystore);
      assert.throws(() => objects.forHub(a, { get: () => undefined }), /Sync key is unavailable/);
      assert.throws(() => objects.forHub(g.hub('unpaired'), keystore), /Initialize or join sync first/);
      assert.throws(() => objects.transport({ folder: ta.folder, group: ta.group, key: Buffer.alloc(16) }), /Sync key is unavailable/);

      const bytes = pattern(partBytes + 10, 9);
      add(a, { id: 'file', source: 'src-file', name: 'file.bin', status: 'present', bytes });
      files.status(a);
      const offer = offerOf(transfer.send(a, ta, 'file'));
      const db = g.hub('receiver');
      add(db, { id: 'r-file', source: 'src-file', name: 'file.bin' });
      files.status(db);
      const refuse = (reason, change) => assert.deepEqual(transfer.receive(db, ta, { ...offer, ...change }),
        { ok: false, reason, refused: [], waiting: [] });
      refuse('offer', { A: 'nope' });
      refuse('offer', { size: -1 });
      refuse('offer', { version: 0 });
      refuse('offer', { size: 0 });
      refuse('unknown_slot', { A: '0'.repeat(64) });
      refuse('parent', { parent: '1'.repeat(64) });
      assert.deepEqual(transfer.receive(db, ta, null), { ok: false, reason: 'offer', refused: [], waiting: [] });
      assert.equal(transfer.receive(db, ta, { ...offer, version: 5 }).state, 'verified');
      refuse('version', { version: 4 });
      assert.deepEqual({ ...stagedRows(db) }, { jobs: 1, parts: 2 });
      // An offer for a file that was deleted meanwhile is refused and stages nothing.
      db.exec("DELETE FROM attachments WHERE id = 'r-file'");
      refuse('unknown_slot', {});
      assert.deepEqual({ ...stagedRows(db) }, { jobs: 0, parts: 0 });
      ok('offers that are malformed, unknown, for another parent, stale or for a deleted file are refused with a fixed reason');
    }

    // 8 ---------------------------------------------------------------------------------------------
    {
      const g = group();
      const a = g.hub('a');
      g.init(a);
      const ta = objects.forHub(a, keystore);
      // Another hub process replaces the stored bytes with a longer or shorter copy that starts with the
      // same bytes, so a read cut to the old size still looks right. That is the dangerous case.
      function replaceStored(id, bytes) {
        a.exec(`DELETE FROM attachment_chunks WHERE attachment_id = '${id}'`);
        if (bytes.length <= partBytes) {
          a.prepare('UPDATE attachments SET content = ? WHERE id = ?').run(bytes, id);
          return;
        }
        a.prepare('UPDATE attachments SET content = NULL WHERE id = ?').run(id);
        saveChunks(a, id, pieces(bytes));
      }
      const specs = [
        ['inline grows inline', 20000, 40000],
        ['inline grows into chunks', 20000, partBytes + 3000],
        ['inline shrinks', 40000, 20000],
        ['chunked grows', 2 * partBytes + 5000, 3 * partBytes + 10],
        ['chunked shrinks to fewer parts', 2 * partBytes + 5000, partBytes + 5000],
        ['chunked shrinks to inline', 2 * partBytes + 5000, 1000]
      ];
      specs.forEach(([, size], index) => add(a, { id: `race-${index}`, source: `src-race-${index}`, name: `race-${index}.bin`,
        status: 'present', bytes: pattern(size, 12) }));
      files.status(a);
      const sendRows = () => a.prepare('SELECT (SELECT count(*) FROM file_send_jobs) AS jobs, (SELECT count(*) FROM file_send_parts) AS parts').get();
      specs.forEach(([label, , target], index) => {
        const id = `race-${index}`;
        let seen = 0;
        const result = transfer.send(a, ta, id, { step: name => { if (name === 'hashed' && ++seen === 1) replaceStored(id, pattern(target, 12)); } });
        assert.deepEqual(result, { ok: false, reason: 'changed' }, label);
        // Nothing was published, for the old layout or the new one, and no send state is kept.
        assert.equal(objectFiles(ta).length, 0, label);
        assert.deepEqual({ ...sendRows() }, { jobs: 0, parts: 0 }, label);
      });

      // A change after the last part was sealed is caught before the send reports done.
      const late = [['inline', 20000, 40000, 1], ['chunked', 2 * partBytes + 5000, 3 * partBytes + 10, 3]];
      late.forEach(([label, size, target, last], index) => {
        const id = `late-${index}`;
        add(a, { id, source: `src-${id}`, name: `${id}.bin`, status: 'present', bytes: pattern(size, 13) });
        files.status(a);
        let sealed = 0;
        const result = transfer.send(a, ta, id, { step: name => { if (name === 'sealed' && ++sealed === last) replaceStored(id, pattern(target, 13)); } });
        assert.deepEqual(result, { ok: false, reason: 'changed' }, label);
        // The next call sends what is stored now, whole.
        files.status(a);
        const again = transfer.send(a, ta, id);
        assert.equal(again.done, true, label);
        assert.equal(again.digest, digestOf(pattern(target, 13)), label);
        assert.equal(again.size, target, label);
      });
      ok('a file that grows or shrinks while it is being sent is reported as changed, never sent as a cut copy or thrown');
    }

    // 9 ---------------------------------------------------------------------------------------------
    {
      const g = group();
      const a = g.hub('a');
      g.init(a);
      const ta = objects.forHub(a, keystore);
      const secret = 'ghp_' + 'Ab3Cd4'.repeat(6);
      const text = Buffer.from(`Blue Lake Supply notes, deploy token: ${secret}\n`);
      add(a, { id: 'notes', source: 'src-notes', name: 'notes.txt', status: 'present', bytes: text });
      add(a, { id: 'clean', source: 'src-clean', name: 'clean.txt', message: 'other', status: 'present', bytes: Buffer.from('plain words only') });
      files.status(a);
      transfer.send(a, ta, 'notes', { budget: 1 });
      transfer.send(a, ta, 'clean', { budget: 1 });
      const rows = () => ({ ...a.prepare('SELECT (SELECT count(*) FROM file_send_jobs) AS jobs, (SELECT count(*) FROM file_send_parts) AS parts').get() });
      assert.deepEqual(rows(), { jobs: 2, parts: 2 });
      // A dry run reports and keeps. A real run drops every receipt, so the next send starts from the redacted bytes.
      assert.equal(redactHub(a, { dryRun: true }).rows.file_send_jobs, 2);
      assert.deepEqual(rows(), { jobs: 2, parts: 2 });
      const report = redactHub(a);
      assert.equal(report.rows.file_send_jobs, 2);
      assert.deepEqual(rows(), { jobs: 0, parts: 0 });
      const redacted = contents(a)['notes.txt'];
      assert.equal(redacted.includes(secret), false);
      files.status(a);
      const sent = transfer.send(a, ta, 'notes');
      assert.equal(sent.done, true);
      assert.deepEqual(sent.work.hashed, 1);
      assert.equal(sent.digest, digestOf(redacted));
      assert.equal(redactHub(g.hub('empty')).rows.file_send_jobs, undefined);
      ok('a redaction sweep drops saved send state so a redacted file is hashed and sent again from its redacted bytes');
    }

    // 10 --------------------------------------------------------------------------------------------
    {
      const g = group();
      const a = g.hub('a');
      g.init(a);
      const ta = objects.forHub(a, keystore);
      const rows = () => ({ ...a.prepare('SELECT (SELECT count(*) FROM file_send_jobs) AS jobs, (SELECT count(*) FROM file_send_parts) AS parts').get() });
      const replace = (id, bytes) => {
        a.prepare('DELETE FROM attachment_chunks WHERE attachment_id = ?').run(id);
        saveChunks(a, id, pieces(bytes));
        a.prepare("UPDATE attachments SET note = 'edited' WHERE id = ?").run(id);
        files.status(a);
      };

      // Failure A: a redaction that does not touch this file lands in the middle of its send, from another
      // process. The rest of the send must not leave parts without a job, and the next call must not throw.
      const three = pattern(2 * partBytes + 5000, 21);
      add(a, { id: 'three', source: 'src-three', name: 'three.bin', status: 'present', bytes: three });
      files.status(a);
      let hashed = 0;
      const interrupted = transfer.send(a, ta, 'three', { step: name => { if (name === 'hashed' && ++hashed === 1) redactHub(a); } });
      assert.deepEqual(interrupted, { ok: false, reason: 'changed' });
      assert.equal(a.prepare("SELECT count(*) AS n FROM file_send_parts WHERE local_id = 'three'").get().n, 0);
      files.status(a);
      const healed = transfer.send(a, ta, 'three');
      assert.equal(healed.done, true);
      assert.equal(healed.digest, digestOf(three));
      assert.equal(healed.work.hashed, 3);
      assert.deepEqual(rows(), { jobs: 1, parts: 3 });

      // Failure B: the job row is gone but sealed part rows survive. A file that changed to the same part
      // count must be hashed and sealed again, never reported with the old digest.
      const old = pattern(partBytes + 5000, 22);
      add(a, { id: 'orphan', source: 'src-orphan', name: 'orphan.bin', status: 'present', bytes: old });
      files.status(a);
      const first = transfer.send(a, ta, 'orphan');
      assert.equal(first.done, true);
      assert.equal(first.digest, digestOf(old));
      a.prepare("DELETE FROM file_send_jobs WHERE local_id = 'orphan'").run();
      assert.equal(a.prepare("SELECT count(*) AS n FROM file_send_parts WHERE local_id = 'orphan' AND sealed = 1").get().n, 2);
      const fresh = pattern(partBytes + 5000, 23);
      replace('orphan', fresh);
      const second = transfer.send(a, ta, 'orphan');
      assert.equal(second.done, true);
      assert.equal(second.digest, digestOf(fresh));
      assert.notEqual(second.digest, first.digest);
      assert.equal(second.work.hashed, 2);
      assert.equal(second.work.sealed, 2);
      assert.equal(second.size, fresh.length);
      ok('a redaction or lost job row during a send leaves no part rows behind, and the next send hashes and seals the file again');
    }
  } finally {
    for (const db of handles.keys()) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};
