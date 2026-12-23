'use strict';

// PR 2 of the file sync design: private staging, verified storage and the one-transaction swap.
// File sync itself stays disabled, so these tests drive lib/hub/sync-stage.js directly and read the
// result through the readers that already exist: owner export and resume context.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub } = require('../lib/hub/store');
const stage = require('../lib/hub/sync-stage');
const { exportCanonical, deleteConversation, redactHub } = require('../lib/hub/owner');
const { resumeContext } = require('../lib/hub/continuity');
const { saveChunks } = require('../lib/hub/import-payload');
const { saveBlob } = require('../lib/hub/artifacts');

const date = '2026-12-16T00:00:00.000Z';
const { partBytes } = stage;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// Deterministic binary bytes, so a wrong byte or a wrong order shows up in a comparison.
const pattern = (length, seed) => Buffer.from(Array.from({ length }, (_, i) => (i * 31 + (i >> 8) + seed) & 255));
const pieces = (bytes, size = 48 * 1024) => Array.from({ length: Math.ceil(bytes.length / size) },
  (_, i) => bytes.subarray(i * size, (i + 1) * size));

module.exports = function testStage(ok) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-stage-'));
  const open = new Set();
  let exports = 0;

  function hub(name) {
    const db = openHub(path.join(root, name));
    open.add(db);
    return db;
  }
  function reopen(db, name) {
    db.close();
    open.delete(db);
    return hub(name);
  }
  function seed(db, attachments = []) {
    db.exec(`INSERT INTO provider_accounts VALUES ('a','codex','Owner','${date}');
      INSERT INTO conversations VALUES ('c',NULL,'Orchard notes','${date}','${date}');
      INSERT INTO conversation_segments VALUES ('s','c','a','session',NULL,'import','${date}',NULL);
      INSERT INTO messages VALUES ('m','s',NULL,1,'user','text',NULL,'${date}',NULL,NULL),
        ('other','s',NULL,2,'user','text',NULL,'${date}',NULL,NULL)`);
    require('../lib/hub/quarantine').release(db, 'c');
    for (const spec of attachments) attach(db, spec);
    return db;
  }
  function attach(db, { id, message = 'm', name = id + '.bin', kind = 'file', status = 'missing', note = null, content = null }) {
    db.prepare(`INSERT INTO attachments VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? THEN zeroblob(0) ELSE ? END)`)
      .run(id, message, name, kind, status, note, Number(content?.length === 0), content);
  }

  // The existing readers, exactly as an owner or a connector uses them.
  function exported(db) {
    const file = path.join(root, `export-${++exports}.jsonl`);
    exportCanonical(db, file);
    const text = fs.readFileSync(file, 'utf8');
    fs.rmSync(file);
    return text.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(record => record.type === 'attachment');
  }
  const decoded = records => Object.fromEntries(records.map(record => [record.id,
    record.content_base64 === null ? null : Buffer.from(record.content_base64, 'base64')]));
  const resumed = db => resumeContext(db, null, { conversation: 'c', owner: true, budgetChars: 100000 });
  function compareResume(db, reference, count) {
    for (const hub of [db, reference]) {
      const context = resumed(hub);
      assert.equal(context.reference_material.messages.length, 2);
      assert.deepEqual(context.reference_material.files, []);
      assert.equal(context.held_attachments, count);
    }
    assert.deepEqual(resumed(db), resumed(reference));
    for (const hub of [db, reference]) require('../lib/hub/quarantine').release(hub, 'c');
    assert.deepEqual(resumed(db), resumed(reference));
    assert.equal(resumed(db).reference_material.files.length, count);
  }
  const chunkRows = (db, id) => db.prepare('SELECT position, content FROM attachment_chunks WHERE attachment_id = ? ORDER BY position')
    .all(id).map(row => ({ position: row.position, content: Buffer.from(row.content) }));
  const stagedRows = db => ({
    jobs: db.prepare('SELECT count(*) AS n FROM file_stage_jobs').get().n,
    parts: db.prepare('SELECT count(*) AS n FROM file_stage_parts').get().n
  });

  function describe(bytes) {
    const list = pieces(bytes, partBytes);
    return { size: bytes.length, digest: stage.fileDigest(list.map(sha)), list };
  }
  function begin(db, job, id, bytes, version = 1) {
    const { size, digest, list } = describe(bytes);
    const started = stage.begin(db, { job, version, id, size, digest });
    assert.equal(started.ok, true, JSON.stringify(started));
    return list;
  }
  function stageAll(db, job, id, bytes, version = 1) {
    const list = begin(db, job, id, bytes, version);
    list.forEach((part, position) => assert.deepEqual(stage.stagePart(db, job, version, position, part, sha(part)), { ok: true }));
  }
  function recording(db, work) {
    const calls = [];
    const exec = db.exec;
    db.exec = function record(sql) {
      calls.push(sql.trim());
      return exec.call(this, sql);
    };
    try { return { result: work(), calls }; } finally { delete db.exec; }
  }

  try {
    // 1 ---------------------------------------------------------------------------------------------
    {
      const notes = Buffer.from('Orchard notes: pears, plums and a ladder.\n');
      const specs = present => [
        { id: 'note', name: 'notes.txt', status: present ? 'present' : 'missing', content: present ? notes : null },
        { id: 'empty', name: 'empty.txt', status: present ? 'present' : 'missing', content: present ? Buffer.alloc(0) : null }
      ];
      const reference = seed(hub('inline-reference'), specs(true));
      const db = seed(hub('inline'), specs(false));
      require('../lib/hub/quarantine').release(db, 'c');
      const before = { exported: exported(db), resumed: resumed(db) };
      assert.equal(before.resumed.reference_material.files[0].status, 'missing');
      stageAll(db, 'job-note', 'note', notes);
      stageAll(db, 'job-empty', 'empty', Buffer.alloc(0));
      assert.deepEqual(stagedRows(db), { jobs: 2, parts: 1 });
      // Staged bytes are private: no existing reader sees them before the swap.
      assert.deepEqual(exported(db), before.exported);
      assert.deepEqual(resumed(db), before.resumed);

      db.exec("UPDATE file_changes SET dirty = 0 WHERE local_id = 'note'");
      const queued = db.prepare("SELECT generation FROM file_changes WHERE local_id = 'note'").get().generation;
      assert.deepEqual(stage.swap(db, 'job-note', 1), { swapped: true, status: 'present', bytes: notes.length });
      assert.deepEqual(stage.swap(db, 'job-empty', 1), { swapped: true, status: 'present', bytes: 0 });
      assert.deepEqual(exported(db), exported(reference));
      assert.deepEqual(decoded(exported(db)), { note: notes, empty: Buffer.alloc(0) });
      compareResume(db, reference, 2);
      assert.equal(resumed(db).reference_material.files[0].content, notes.toString('utf8'));
      assert.equal(db.prepare("SELECT length(content) AS n FROM attachments WHERE id = 'empty'").get().n, 0);
      assert.deepEqual(stagedRows(db), { jobs: 0, parts: 0 });
      // A received file is indexed again but never queued as a new local generation.
      const change = db.prepare("SELECT generation, dirty FROM file_changes WHERE local_id = 'note'").get();
      assert.deepEqual({ ...change }, { generation: queued, dirty: 1 });
      ok('staged bytes stay invisible until the swap, then resume context and owner export match a direct import (inline and empty)');
    }

    // 2 ---------------------------------------------------------------------------------------------
    {
      const big = pattern(partBytes + 5000, 3);
      const reference = seed(hub('chunk-reference'), [{ id: 'big', status: 'present' }]);
      saveChunks(reference, 'big', pieces(big));
      const db = seed(hub('chunked'), [{ id: 'big' }]);
      stageAll(db, 'job-big', 'big', big);
      assert.deepEqual(stagedRows(db), { jobs: 1, parts: 2 });
      assert.deepEqual(stage.swap(db, 'job-big', 1), { swapped: true, status: 'present', bytes: big.length });
      assert.deepEqual(exported(db), exported(reference));
      assert.deepEqual(decoded(exported(db)).big, big);
      compareResume(db, reference, 1);
      // The layout matches what the importer writes, so every reader and the export keep working.
      assert.deepEqual(chunkRows(db, 'big'), chunkRows(reference, 'big'));
      assert.equal(db.prepare("SELECT content IS NULL AS n FROM attachments WHERE id = 'big'").get().n, 1);
      assert.deepEqual(stagedRows(db), { jobs: 0, parts: 0 });
      ok('a swapped chunked copy reads back the same bytes through resume context and owner export, laid out like an import');
    }

    // 3 ---------------------------------------------------------------------------------------------
    const oldBytes = pattern(130000, 5);
    const nextBytes = pattern(partBytes + 700, 9);
    function replaceable(name) {
      const db = seed(hub(name), [{ id: 'file', status: 'present' }]);
      saveChunks(db, 'file', pieces(oldBytes));
      return db;
    }
    {
      const db = replaceable('atomic');
      stageAll(db, 'job-file', 'file', nextBytes);
      assert.equal(stage.verify(db, 'job-file', 1).ok, true);
      const snapshot = () => ({ exported: exported(db), resumed: resumed(db), chunks: chunkRows(db, 'file').map(row => [row.position, sha(row.content)]),
        row: { ...db.prepare("SELECT status, content FROM attachments WHERE id = 'file'").get() } });
      const old = snapshot();
      assert.deepEqual(decoded(old.exported).file, oldBytes);
      for (const name of ['rechecked', 'old-chunks-deleted', 'staged-rows-inserted', 'attachment-updated', 'staging-deleted']) {
        assert.throws(() => stage.swap(db, 'job-file', 1, { step: at => { if (at === name) throw new Error('crash after ' + name); } }),
          new RegExp('crash after ' + name));
        // No transaction is left open, so a new one can start at once.
        db.exec('BEGIN IMMEDIATE; ROLLBACK');
        assert.deepEqual(snapshot(), old, name);
        assert.deepEqual(stage.staged(db, 'job-file', 1), { state: 'verified', parts: 2, size: nextBytes.length, have: [0, 1] }, name);
      }
      assert.equal(stage.swap(db, 'job-file', 1).swapped, true);
      assert.deepEqual(decoded(exported(db)).file, nextBytes);
      assert.deepEqual(Buffer.concat(chunkRows(db, 'file').map(row => row.content)), nextBytes);
      ok('a failure after any step of the swap rolls back to the old copy and keeps the staged rows');
    }

    // 4 ---------------------------------------------------------------------------------------------
    {
      const writer = replaceable('snapshot');
      stageAll(writer, 'job-file', 'file', nextBytes);
      const reader = hub('snapshot');
      const readBytes = () => Buffer.concat(chunkRows(reader, 'file').map(row => row.content));
      reader.exec('BEGIN');
      try {
        assert.deepEqual(readBytes(), oldBytes);
        const during = resumed(reader);
        assert.equal(stage.swap(writer, 'job-file', 1).swapped, true);
        // The reader's snapshot began before the commit, so it still sees the whole old copy.
        assert.deepEqual(readBytes(), oldBytes);
        assert.deepEqual(resumed(reader), during);
      } finally { reader.exec('COMMIT'); }
      assert.deepEqual(readBytes(), nextBytes);
      ok('a reader that began before the swap keeps seeing the old copy, and the next read sees the new one');
    }

    // 5 ---------------------------------------------------------------------------------------------
    {
      const db = seed(hub('rank'), [{ id: 'kept', status: 'present', content: Buffer.from('abc') }, { id: 'lost' }]);
      for (const status of ['missing', 'inaccessible']) {
        assert.deepEqual(stage.begin(db, { job: 'down-' + status, version: 1, id: 'kept', status }),
          { ok: true, state: 'verified', parts: 0, have: [] });
        assert.deepEqual(stage.swap(db, 'down-' + status, 1), { swapped: false, reason: 'rank' });
        assert.deepEqual({ ...db.prepare("SELECT status, content FROM attachments WHERE id = 'kept'").get() },
          { status: 'present', content: new Uint8Array(Buffer.from('abc')) });
      }
      assert.deepEqual(stagedRows(db), { jobs: 0, parts: 0 });
      assert.equal(stage.begin(db, { job: 'up', version: 1, id: 'lost', status: 'inaccessible' }).ok, true);
      assert.deepEqual(stage.swap(db, 'up', 1), { swapped: true, status: 'inaccessible', bytes: null });
      assert.equal(db.prepare("SELECT status FROM attachments WHERE id = 'lost'").get().status, 'inaccessible');
      stage.begin(db, { job: 'back', version: 1, id: 'lost', status: 'missing' });
      assert.deepEqual(stage.swap(db, 'back', 1), { swapped: false, reason: 'rank' });
      assert.equal(db.prepare("SELECT status FROM attachments WHERE id = 'lost'").get().status, 'inaccessible');
      // Equal rank replaces: a present copy is replaced by a newly verified present copy.
      stageAll(db, 'replace', 'kept', Buffer.from('xyz'));
      assert.equal(stage.swap(db, 'replace', 1).swapped, true);
      assert.deepEqual(decoded(exported(db)).kept, Buffer.from('xyz'));
      ok('a present copy is never downgraded, lower ranks are refused and equal ranks replace');
    }

    // 6 ---------------------------------------------------------------------------------------------
    {
      const text = Buffer.from('abc');
      const note = (bytes, name = 'plan.txt') => JSON.stringify({ name, path: '/made/up/' + name, size: bytes.length,
        sha256: sha(bytes), created: true, match_id: 'match-1' });
      const reference = seed(hub('spar-reference'), [{ id: 'plan', kind: 'spar-file', status: 'present', note: note(text) }]);
      saveBlob(reference, 'm', sha(text), text);
      const db = seed(hub('spar'), [{ id: 'plan', kind: 'spar-file', status: 'present', note: note(text) }]);
      stageAll(db, 'job-plan', 'plan', text);
      const { result, calls } = recording(db, () => stage.swap(db, 'job-plan', 1));
      assert.equal(result.swapped, true);
      // The staged copy was checked before the one write transaction opened.
      assert.deepEqual(calls.filter(sql => /^BEGIN/.test(sql)), ['BEGIN', 'BEGIN IMMEDIATE']);
      assert.deepEqual(exported(db), exported(reference));
      compareResume(db, reference, 1);
      assert.equal(resumed(db).reference_material.files[0].content, 'abc');
      assert.equal(db.prepare("SELECT content IS NULL AS n FROM attachments WHERE id = 'plan'").get().n, 1);

      // A mismatch is refused before any write transaction, and nothing is stored.
      const bad = seed(hub('spar-bad'), [{ id: 'plan', kind: 'spar-file', status: 'present', note: note(text) }]);
      assert.deepEqual(stage.begin(bad, { job: 'short', version: 1, id: 'plan', size: 4, digest: sha('x') }).reason, 'checksum');
      stageAll(bad, 'job-bad', 'plan', Buffer.from('abd'));
      const refused = recording(bad, () => stage.swap(bad, 'job-bad', 1));
      assert.deepEqual(refused.result, { swapped: false, reason: 'checksum' });
      assert.equal(refused.calls.some(sql => /IMMEDIATE/.test(sql)), false);
      assert.equal(stage.staged(bad, 'job-bad', 1), null);
      // Quarantine installs empty blob tables up front so older writers also fire the triggers.
      for (const table of ['artifact_sources', 'artifact_blobs']) {
        assert.equal(bad.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
      }
      assert.deepEqual(decoded(exported(bad)).plan, null);

      const doc = pattern(partBytes + 100, 11);
      const large = seed(hub('spar-large'), [{ id: 'doc', kind: 'spar-file', status: 'present', note: note(doc, 'doc.bin') }]);
      stageAll(large, 'job-doc', 'doc', doc);
      assert.equal(stage.swap(large, 'job-doc', 1).swapped, true);
      assert.deepEqual(decoded(exported(large)).doc, doc);
      assert.equal(large.prepare("SELECT count(*) AS n FROM artifact_blobs").get().n, 0);
      ok('a spar-file checksum mismatch is refused before the write transaction opens, and matching copies read back through blob and chunks');
    }

    // 7 ---------------------------------------------------------------------------------------------
    {
      const db = seed(hub('integrity'), [{ id: 'one' }, { id: 'two' }, { id: 'three' }]);
      const [first, second] = ['a', 'b'].map(letter => sha(Buffer.alloc(3, letter)));
      // The file digest is SHA-256 over the raw 32-byte part digests, in order.
      assert.equal(stage.fileDigest([first, second]), sha(Buffer.concat([Buffer.from(first, 'hex'), Buffer.from(second, 'hex')])));
      assert.equal(stage.fileDigest([]), sha(''));

      const data = pattern(partBytes + 10, 1);
      const list = begin(db, 'parts', 'one', data);
      assert.deepEqual(stage.stagePart(db, 'parts', 1, 0, list[0], sha(list[1])), { ok: false, reason: 'digest' });
      assert.deepEqual(stage.stagePart(db, 'parts', 1, 1, list[1].subarray(0, 5), sha(list[1].subarray(0, 5))), { ok: false, reason: 'length' });
      assert.deepEqual(stage.stagePart(db, 'parts', 1, 2, list[1], sha(list[1])), { ok: false, reason: 'position' });
      assert.deepEqual(stage.stagePart(db, 'parts', 1, 0, list[0], sha(list[0])), { ok: true });
      assert.deepEqual(stage.stagePart(db, 'parts', 1, 0, list[0], sha(list[0])), { ok: true });
      const other = Buffer.from(list[0]);
      other[0] ^= 1;
      assert.deepEqual(stage.stagePart(db, 'parts', 1, 0, other, sha(other)), { ok: false, reason: 'conflict' });
      assert.deepEqual(stage.staged(db, 'parts', 1).have, [0]);
      assert.throws(() => stage.stagePart(db, 'parts', 1, 0, list[0], 'not a digest'), TypeError);
      assert.deepEqual(stage.verify(db, 'parts', 1), { ok: false, reason: 'incomplete' });
      assert.equal(stage.staged(db, 'parts', 1).state, 'staging');
      assert.deepEqual(stage.stagePart(db, 'parts', 1, 1, list[1], sha(list[1])), { ok: true });
      assert.deepEqual(stage.verify(db, 'parts', 1), { ok: true });
      assert.deepEqual(stage.stagePart(db, 'parts', 1, 1, list[1], sha(list[1])), { ok: false, reason: 'frozen' });
      assert.deepEqual(stage.begin(db, { job: 'parts', version: 1, id: 'one', size: data.length, digest: sha('other') }),
        { ok: false, reason: 'conflict' });

      // Bytes damaged at rest are caught when the whole copy is verified, and the copy is dropped.
      stageAll(db, 'rot', 'two', data);
      db.prepare("UPDATE file_stage_parts SET content = ? WHERE job = 'rot' AND position = 1").run(Buffer.alloc(10, 7));
      assert.deepEqual(stage.verify(db, 'rot', 1), { ok: false, reason: 'part' });
      assert.equal(stage.staged(db, 'rot', 1), null);

      // Valid parts that do not add up to the promised file digest are refused, and nothing is written.
      const wrong = stage.begin(db, { job: 'wrong', version: 1, id: 'three', size: data.length, digest: sha('another file') });
      assert.equal(wrong.ok, true);
      pieces(data, partBytes).forEach((part, position) => stage.stagePart(db, 'wrong', 1, position, part, sha(part)));
      assert.deepEqual(stage.swap(db, 'wrong', 1), { swapped: false, reason: 'digest' });
      assert.equal(stage.staged(db, 'wrong', 1), null);
      assert.equal(db.prepare("SELECT status FROM attachments WHERE id = 'three'").get().status, 'missing');

      for (const bad of [{ version: 0 }, { status: 'bogus' }, { size: -1 }, { digest: 'abc' }, { size: 0, digest: sha('x') }]) {
        assert.throws(() => stage.begin(db, { job: 'bad', version: 1, id: 'one', size: 3, digest: sha('abc'), ...bad }), TypeError);
      }
      ok('parts, lengths, positions, digests and damaged bytes are refused, and an incomplete copy waits to be resumed');
    }

    // 8 ---------------------------------------------------------------------------------------------
    {
      let db = seed(hub('restart'), [{ id: 'file' }]);
      const data = pattern(partBytes + 10, 2);
      const list = begin(db, 'job', 'file', data);
      assert.deepEqual(stage.stagePart(db, 'job', 1, 0, list[0], sha(list[0])), { ok: true });
      db = reopen(db, 'restart');
      assert.deepEqual(stage.staged(db, 'job', 1), { state: 'staging', parts: 2, size: data.length, have: [0] });
      const again = stage.begin(db, { job: 'job', version: 1, id: 'file', size: data.length, digest: describe(data).digest });
      assert.deepEqual(again, { ok: true, state: 'staging', parts: 2, have: [0] });
      assert.deepEqual(stage.stagePart(db, 'job', 1, 1, list[1], sha(list[1])), { ok: true });
      assert.equal(stage.swap(db, 'job', 1).swapped, true);
      assert.deepEqual(decoded(exported(db)).file, data);

      // A copy nobody resumed within a week is cleaned along with its parts.
      stageAll(db, 'abandoned', 'file', Buffer.from('later'), 1);
      assert.deepEqual(stage.cleanup(db, Date.now() + 6 * 24 * 3600 * 1000), { jobs: 0, orphans: 0 });
      assert.deepEqual(stage.cleanup(db, Date.now() + 8 * 24 * 3600 * 1000), { jobs: 1, orphans: 0 });
      assert.deepEqual(stagedRows(db), { jobs: 0, parts: 0 });
      ok('interrupted staging resumes from the kept parts after a restart, and an abandoned copy is cleaned');
    }

    // 9 ---------------------------------------------------------------------------------------------
    {
      const db = seed(hub('delete'), [{ id: 'a1' }, { id: 'a2', message: 'other' }]);
      stageAll(db, 'j1', 'a1', Buffer.from('one'));
      stageAll(db, 'j2', 'a2', Buffer.from('two'));
      db.exec("INSERT INTO local_only_messages VALUES ('other')");
      assert.equal(stage.staged(db, 'j2', 1), null);
      assert.deepEqual(stagedRows(db), { jobs: 1, parts: 1 });
      deleteConversation(db, 'c');
      assert.deepEqual(stagedRows(db), { jobs: 0, parts: 0 });

      const sweep = seed(hub('sweep'), ['x1', 'x2', 'x3', 'x4'].map(id => ({ id })));
      stageAll(sweep, 'keep', 'x1', Buffer.from('keep'));
      stageAll(sweep, 'old', 'x2', Buffer.from('old'));
      stageAll(sweep, 'tomb', 'x3', Buffer.from('tomb'));
      stageAll(sweep, 'dup', 'x4', Buffer.from('dup'));
      sweep.exec(`UPDATE file_stage_jobs SET updated_at = 0 WHERE job = 'old';
        UPDATE file_changes SET deleted = 1 WHERE local_id = 'x3';
        INSERT INTO file_stage_jobs(job, job_version, local_id, message_id, status, size, parts, digest, state, updated_at)
          VALUES ('dup', 2, 'x4', 'm', 'missing', 0, 0, NULL, 'verified', ${Date.now()});
        INSERT INTO file_stage_parts VALUES ('ghost', 1, 0, '${sha('g')}', X'67')`);
      assert.deepEqual(stage.cleanup(sweep), { jobs: 3, orphans: 1 });
      assert.deepEqual(sweep.prepare('SELECT job, job_version FROM file_stage_jobs ORDER BY job').all().map(row => ({ ...row })),
        [{ job: 'dup', job_version: 2 }, { job: 'keep', job_version: 1 }]);
      assert.deepEqual(sweep.prepare('SELECT job FROM file_stage_parts').all().map(row => row.job), ['keep']);
      assert.deepEqual(stage.cleanup(sweep), { jobs: 0, orphans: 0 });
      assert.deepEqual(stage.begin(sweep, { job: 'again', version: 1, id: 'x3', size: 0, digest: sha('') }), { ok: false, reason: 'deleted' });
      assert.deepEqual(stage.begin(sweep, { job: 'again', version: 1, id: 'unknown', size: 0, digest: sha('') }), { ok: false, reason: 'deleted' });
      assert.deepEqual(stage.begin(sweep, { job: 'dup', version: 1, id: 'x4', size: 0, digest: sha('') }), { ok: false, reason: 'version' });
      ok('deleted, private, tombstoned, superseded and orphaned staging is removed, with nothing left after an interruption');
    }

    // 10 --------------------------------------------------------------------------------------------
    {
      const db = seed(hub('recheck'), ['r1', 'r2', 'r3'].map(id => ({ id })));
      const verified = (job, id) => {
        stageAll(db, job, id, Buffer.from('verified ' + id));
        assert.equal(stage.verify(db, job, 1).ok, true);
      };
      verified('t1', 'r1');
      db.exec("UPDATE file_changes SET deleted = 1 WHERE local_id = 'r1'");
      assert.deepEqual(stage.swap(db, 't1', 1), { swapped: false, reason: 'deleted' });
      verified('t2', 'r2');
      db.exec("UPDATE attachments SET message_id = 'other' WHERE id = 'r2'");
      assert.deepEqual(stage.swap(db, 't2', 1), { swapped: false, reason: 'parent' });
      verified('t3', 'r3');
      db.exec(`INSERT INTO file_stage_jobs(job, job_version, local_id, message_id, status, size, parts, digest, state, updated_at)
        VALUES ('t3', 2, 'r3', 'm', 'missing', 0, 0, NULL, 'verified', ${Date.now()})`);
      assert.deepEqual(stage.swap(db, 't3', 1), { swapped: false, reason: 'version' });
      assert.deepEqual(stage.swap(db, 'never', 1), { swapped: false, reason: 'gone' });
      assert.deepEqual(db.prepare('SELECT id, status, content FROM attachments ORDER BY id').all()
        .map(row => [row.id, row.status, row.content]), [['r1', 'missing', null], ['r2', 'missing', null], ['r3', 'missing', null]]);
      assert.deepEqual(stagedRows(db), { jobs: 1, parts: 0 });
      ok('the swap rechecks tombstone, parent and job version at commit and writes nothing when one fails');
    }

    // 11 --------------------------------------------------------------------------------------------
    {
      const db = seed(hub('tick'), ['t1', 't2', 't3', 't4', 't5'].map(id => ({ id })));
      stageAll(db, 'tick-1', 't1', Buffer.from('first file'));
      stageAll(db, 'tick-2', 't2', Buffer.from('second file'));
      const half = pattern(partBytes + 10, 4);
      const list = begin(db, 'tick-3', 't3', half);
      stage.stagePart(db, 'tick-3', 1, 0, list[0], sha(list[0]));
      db.exec(`INSERT INTO file_stage_parts VALUES ('ghost', 1, 0, '${sha('g')}', X'67')`);

      const trace = [];
      assert.deepEqual(stage.tick(db, { trace: name => trace.push(name) }),
        { cleaned: 1, verified: 2, swapped: 2, refused: [], deferred: 0 });
      // Cleanup first, then verification, and the swaps last.
      assert.deepEqual(trace.slice(0, 3), ['cleanup', 'verify', 'swap']);
      assert.equal(trace.filter(name => name === 'rechecked').length, 2);
      assert.deepEqual(stage.staged(db, 'tick-3', 1).have, [0]);
      assert.deepEqual(decoded(exported(db)).t1, Buffer.from('first file'));

      // The deadline passes during the first swap. That swap still completes, and the next one waits.
      stageAll(db, 'tick-4', 't4', Buffer.from('fourth file'));
      stageAll(db, 'tick-5', 't5', Buffer.from('fifth file'));
      let clock = 0;
      const late = stage.tick(db, { deadline: 100, now: () => clock, trace: name => { if (name === 'old-chunks-deleted') clock = 1000; } });
      assert.deepEqual(late, { cleaned: 0, verified: 2, swapped: 1, refused: [], deferred: 1 });
      assert.deepEqual(decoded(exported(db)).t4, Buffer.from('fourth file'));
      assert.equal(decoded(exported(db)).t5, null);
      assert.equal(stage.staged(db, 'tick-5', 1).state, 'verified');
      assert.deepEqual(stage.tick(db), { cleaned: 0, verified: 0, swapped: 1, refused: [], deferred: 0 });
      assert.deepEqual(decoded(exported(db)).t5, Buffer.from('fifth file'));
      ok('a tick cleans, verifies, then swaps last, and a swap that has started finishes after the deadline');
    }

    // 12 --------------------------------------------------------------------------------------------
    {
      const text = Buffer.from('abc');
      const note = JSON.stringify({ name: 'plan.txt', size: text.length, sha256: sha(text), created: true, match_id: 'match-1' });
      const build = name => {
        const db = seed(hub(name), [{ id: 'plan', kind: 'spar-file', status: 'present', note }, { id: 'plain' }]);
        // The message already keeps a retained copy of some other file.
        saveBlob(db, 'm', sha('other bytes'), Buffer.from('other bytes'));
        return db;
      };
      const db = build('poison');
      stageAll(db, 'a-plan', 'plan', text);
      assert.deepEqual(stage.swap(db, 'a-plan', 1), { swapped: false, reason: 'checksum' });
      db.exec('BEGIN IMMEDIATE; ROLLBACK');
      assert.equal(stage.staged(db, 'a-plan', 1), null);
      assert.deepEqual(db.prepare('SELECT sha256 FROM artifact_sources').all().map(row => row.sha256), [sha('other bytes')]);
      assert.equal(db.prepare('SELECT count(*) AS n FROM artifact_blobs').get().n, 1);

      // A refusal in one swap leaves the next swap in the same tick unharmed.
      const again = build('poison-tick');
      stageAll(again, 'a-plan', 'plan', text);
      stageAll(again, 'b-plain', 'plain', Buffer.from('plain bytes'));
      assert.deepEqual(stage.tick(again), { cleaned: 0, verified: 2, swapped: 1, refused: [{ job: 'a-plan', reason: 'checksum' }], deferred: 0 });
      assert.deepEqual(decoded(exported(again)).plain, Buffer.from('plain bytes'));
      assert.equal(stagedRows(again).jobs, 0);

      // Any other failure inside a swap is reported for that job and does not stop the rest of the tick.
      const crash = seed(hub('poison-throw'), [{ id: 'one' }, { id: 'two' }]);
      stageAll(crash, 'a-one', 'one', Buffer.from('first'));
      stageAll(crash, 'b-two', 'two', Buffer.from('second'));
      let thrown = false;
      const result = stage.tick(crash, { trace: name => {
        if (name === 'rechecked' && !thrown) {
          thrown = true;
          throw new Error('disk problem with private details');
        }
      } });
      assert.deepEqual(result, { cleaned: 0, verified: 2, swapped: 1, refused: [{ job: 'a-one', reason: 'error' }], deferred: 0 });
      crash.exec('BEGIN IMMEDIATE; ROLLBACK');
      assert.deepEqual(decoded(exported(crash)).two, Buffer.from('second'));
      assert.equal(decoded(exported(crash)).one, null);
      assert.deepEqual(stage.tick(crash), { cleaned: 0, verified: 0, swapped: 1, refused: [], deferred: 0 });
      assert.deepEqual(decoded(exported(crash)).one, Buffer.from('first'));
      ok('a retained copy with another checksum is refused and discarded, and one failing swap never stops the others in a tick');
    }

    // 13 --------------------------------------------------------------------------------------------
    {
      const secret = Buffer.from('notes with a token: ghp_' + 'Ab3Cd4'.repeat(6) + '\n');
      const db = seed(hub('redact'), [{ id: 'verified' }, { id: 'partial' }, { id: 'kept', status: 'present', content: Buffer.from('kept') }]);
      stageAll(db, 'job-verified', 'verified', secret);
      assert.equal(stage.verify(db, 'job-verified', 1).ok, true);
      const half = pattern(partBytes + 10, 6);
      const list = begin(db, 'job-partial', 'partial', half);
      stage.stagePart(db, 'job-partial', 1, 0, list[0], sha(list[0]));
      assert.deepEqual(stagedRows(db), { jobs: 2, parts: 2 });

      const preview = redactHub(db, { dryRun: true });
      assert.deepEqual(preview.rows, { file_stage_jobs: 2 });
      assert.deepEqual(stagedRows(db), { jobs: 2, parts: 2 });
      const report = redactHub(db);
      assert.equal(report.rows.file_stage_jobs, 2);
      // Staged bytes were never swept, so none may be swapped in later. Both copies are fetched again.
      assert.deepEqual(stagedRows(db), { jobs: 0, parts: 0 });
      assert.deepEqual(stage.swap(db, 'job-verified', 1), { swapped: false, reason: 'gone' });
      assert.deepEqual(decoded(exported(db)).verified, null);
      assert.deepEqual(decoded(exported(db)).kept, Buffer.from('kept'));
      stageAll(db, 'job-verified', 'verified', secret);
      assert.equal(stage.staged(db, 'job-verified', 1).state, 'staging');
      // Nothing staged means nothing to report.
      assert.equal(redactHub(seed(hub('redact-empty'), [{ id: 'x' }])).rows.file_stage_jobs, undefined);
      ok('a redaction sweep discards staged copies so bytes it never saw are fetched again, and a dry run keeps them');
    }

    // 14 --------------------------------------------------------------------------------------------
    {
      // The recheck refuses a retained-copy conflict exactly where the swap would use the retained path:
      // a spar-file of one part or less. Everywhere else the swap never throws, so nothing is refused.
      const note = bytes => JSON.stringify({ name: 'plan.txt', size: bytes.length, sha256: sha(bytes), created: true, match_id: 'match-1' });
      const text = Buffer.from('abc');
      const doc = pattern(partBytes + 100, 12);
      const empty = Buffer.alloc(0);
      const db = seed(hub('retained'), [
        { id: 'same', kind: 'spar-file', status: 'present', note: note(text) },
        { id: 'empty', kind: 'spar-file', message: 'other', status: 'present', note: note(empty) },
        { id: 'doc', kind: 'spar-file', status: 'present', note: note(doc) }
      ]);
      // The retained copy of message m is a different file, so only the large copy (chunked) can swap there.
      saveBlob(db, 'm', sha('other bytes'), Buffer.from('other bytes'));
      saveBlob(db, 'other', sha('more other bytes'), Buffer.from('more other bytes'));
      stageAll(db, 'a-same', 'same', text);
      stageAll(db, 'b-empty', 'empty', empty);
      stageAll(db, 'c-doc', 'doc', doc);
      assert.deepEqual(stage.tick(db), { cleaned: 0, verified: 3, swapped: 1,
        refused: [{ job: 'a-same', reason: 'checksum' }, { job: 'b-empty', reason: 'checksum' }], deferred: 0 });
      assert.deepEqual(decoded(exported(db)).doc, doc);
      assert.equal(stagedRows(db).jobs, 0);
      // A retained copy that already has the same checksum is fine, and so is no retained copy at all.
      const fresh = seed(hub('retained-same'), [{ id: 'same', kind: 'spar-file', status: 'present', note: note(text) }]);
      saveBlob(fresh, 'm', sha(text), text);
      stageAll(fresh, 'a-same', 'same', text);
      assert.deepEqual(stage.tick(fresh), { cleaned: 0, verified: 1, swapped: 1, refused: [], deferred: 0 });
      assert.deepEqual(decoded(exported(fresh)).same, text);
      ok('a retained copy with another checksum is refused only where the swap would use it, and never thrown from the tick');
    }
  } finally {
    for (const db of open) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};
