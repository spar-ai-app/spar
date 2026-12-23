'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openHub, addAccount, addProject, grant } = require('../lib/hub/store');
const { startMatch, saveMatch } = require('../lib/hub/matches');
const { marker } = require('../lib/hub/quarantine');
const { brief } = require('../lib/hub/recall');

module.exports = function round(ok) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-fern-'));
  let db = openHub(dir);
  try {
    const project = { id: addProject(db, 'Fern Hill'), name: 'Fern Hill' };
    const account = addAccount(db, 'claude', 'Fern');
    grant(db, account, project.id);
    function check(name, test) {
      test();
      ok(name);
    }
    const date = new Date().toISOString();
    const run = () => {
      const record = startMatch({ players: ['claude'], files: [], models: {}, efforts: {} }, 'Fern Hill', false);
      record.connector_project = project.id;
      record.turns.push({ turn: 1, sequence: 1, side: 'left', attempts: [
        { prompt: 'Fern Hill', reply: 'Fern Hill CANARY', started_at: date, ended_at: date }
      ] });
      return record;
    };
    const forged = run();
    db.prepare("INSERT INTO import_keys VALUES ('conversation', 'fern', ?)").run(forged.id);
    saveMatch(db, forged);
    const synced = run();
    synced.sync_origin = 'Fern';
    saveMatch(db, synced);
    check('B4 imported and synced match writes stay held', () => {
      for (const row of [forged, synced]) assert.equal(marker(db, row.id).trust, 'quarantined');
    });
    check('Fern late artifacts on imported and synced runs never receive local grants', () => {
      for (const row of [forged, synced]) {
        require('../lib/hub/artifacts').saveArtifacts(db, row, [
          { path: '/Iris.txt', name: 'Iris.txt', sha256: 'iris', text: 'Iris text' }
        ]);
        const file = db.prepare(`SELECT t.released FROM attachment_trust t JOIN attachments f ON f.id=t.attachment_id
          JOIN messages m ON m.id=f.message_id JOIN conversation_segments s ON s.id=m.segment_id
          WHERE s.conversation_id=? AND f.name='Iris.txt'`).get(row.id);
        assert.equal(file.released, 0);
      }
    });
    check('B4 later revisions retain sync provenance', () => {
      delete synced.sync_origin;
      synced.turns.push({ ...synced.turns[0], sequence: 2, turn: 2 });
      saveMatch(db, synced);
      assert.equal(db.prepare('SELECT count(*) n FROM history_trust').get().n, 0);
    });
    db.exec('DROP TRIGGER history_insert; DROP TRIGGER history_edit; DROP TRIGGER history_title; DROP TRIGGER history_segment; DROP TABLE history_trust; DROP TABLE history_release_log; DELETE FROM migrations WHERE version = 12');
    db.close();
    const statfs = fs.statfsSync;
    check('B1 low space refuses migration', () => {
      fs.statfsSync = () => ({ bavail: 0, bsize: 4096 });
      try { assert.throws(() => openHub(dir).close(), /free space/); } finally { fs.statfsSync = statfs; }
    });
    db = openHub(dir);
    check('B1 sparse upgrade', () => {
      assert.equal(db.prepare('SELECT count(*) n FROM history_trust').get().n, 0);
      assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.bak')), []);
    });
    check('B2 piped confirmation refused', () => {
      for (const flag of [undefined, '']) {
        const env = { ...process.env, SPAR_HUB_DIR: dir, HOME: dir, USERPROFILE: dir, SPAR_PLAYER: flag };
        const result = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
          path.resolve(__dirname, '../bin/spar.js'), 'history', 'release', forged.id],
          { env, input: 'release\n', encoding: 'utf8' });
        assert.match(result.stderr, /terminal/);
        assert.equal(result.status, 2);
      }
    });
    check('B4 pending match recovery respects import keys', () => {
      const queued = run();
      queued.status = 'finished';
      queued.ended_at = date;
      db.prepare("INSERT INTO import_keys VALUES ('conversation', 'pending', ?)").run(queued.id);
      const prefix = require('node:crypto').createHash('sha256').update(fs.realpathSync(dir)).digest('hex');
      const pending = path.join(dir, '.spar', 'history-pending');
      if (process.platform === 'win32') require('../lib/players').privateWindowsStorage(pending);
      else fs.mkdirSync(pending, { recursive: true, mode: 0o700 });
      const file = path.join(pending, prefix + '-' + queued.id + '.jsonl');
      fs.writeFileSync(file, JSON.stringify(queued), { mode: 0o600 });
      const result = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
        path.resolve(__dirname, '../bin/spar.js'), 'hub', 'status'],
      { encoding: 'utf8', env: { ...process.env, SPAR_HUB_DIR: dir, HOME: dir, USERPROFILE: dir } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.existsSync(file), false);
      assert.ok(db.prepare('SELECT 1 FROM matches WHERE id = ?').get(queued.id));
      assert.equal(marker(db, queued.id).trust, 'quarantined');
    });
    check('B3 resume excludes held text and files', () => {
      db.prepare(`INSERT INTO attachments (id, message_id, name, kind, status, content)
        SELECT 'file', m.id, 'CANARY.txt', 'file', 'present', X'4142' FROM messages m
        JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ? LIMIT 1`).run(synced.id);
      const context = require('../lib/hub/continuity').resumeContext(db, null, { owner: true, conversation: synced.id });
      assert.doesNotMatch(JSON.stringify(context), /CANARY/);
    });
    check('Local writer renews a prompt grant after saving a later attempt', () => {
      const live = run();
      saveMatch(db, live);
      live.turns[0].attempts[0].reply = 'Updated reply';
      saveMatch(db, live);
      assert.equal(marker(db, live.id).trust, 'released');
      assert.ok(db.prepare(`SELECT 1 FROM messages m JOIN conversation_segments s ON s.id=m.segment_id
        WHERE s.conversation_id=? AND m.raw_json LIKE '%Updated reply%'`).get(live.id));
    });
    check('B5 stale recall refuses', () => {
      const reader = require('../lib/hub/store').openHubReadOnly(dir);
      const pinned = require('../lib/hub/recall').pinRecall(reader, { id: account }, project.id).tools;
      const other = openHub(dir);
      try { other.exec("INSERT INTO migrations VALUES (13, 'later')"); } finally { other.close(); }
      try {
        assert.throws(() => pinned.get('spar_search_history').run({ query: 'Fern' }), /restart/i);
      } finally { reader.close(); }
      for (const deep of [false, true]) assert.throws(() => brief(db, project, account, 'Fern Hill', null, { deep }), /restart/i);
    });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
