'use strict';

const assert = require('node:assert/strict');
const q = require('../lib/hub/quarantine');
const { createTools } = require('../lib/hub/mcp-tools');
const planDetail = require('./plan-detail');

module.exports = function historyFiles(db, account, ok) {
  db.exec(`INSERT INTO conversations SELECT 'hazel',project_id,'Hazel',created_at,updated_at FROM conversations WHERE id='elm';
    INSERT INTO conversation_segments SELECT 'hazel-s','hazel',provider_account_id,'hazel',NULL,'spar-app',created_at,NULL
      FROM conversation_segments WHERE id='twig';
    INSERT INTO messages VALUES ('fern','hazel-s',NULL,1,'user','WillowQuartz',NULL,'2026',NULL,NULL);
    INSERT INTO import_keys VALUES ('message','hazel-key','fern')`);
  const conversation = { conversation: 'hazel' };
  const read = remote => createTools(db, account, { remote }).get('spar_resume_context').run(conversation);
  q.release(db, 'hazel');
  db.exec("INSERT INTO attachments VALUES ('bud','fern','Fern.txt','file','present',NULL,x'4269726368')");
  for (const remote of [false, true]) {
    const result = read(remote);
    assert.doesNotMatch(JSON.stringify(result), /Fern.txt|Birch/);
    assert.equal(result.held_attachments, 1);
  }
  ok('Fern late attachment hidden from local and phone resume');
  const before = q.preview(db, 'hazel');
  db.exec(`UPDATE attachments SET name='Willow.txt' WHERE id='bud';
    INSERT INTO messages VALUES ('sprig','hazel-s',NULL,2,'user','WillowSecret',NULL,'2026',NULL,NULL); INSERT INTO import_keys VALUES ('message','sprig-key','sprig')`);
  assert.equal(q.release(db, 'hazel', null, before).changed, 2);
  assert.doesNotMatch(JSON.stringify(read(false)), /Willow.txt|WillowSecret/);
  ok('Willow confirmation excludes edits and arrivals');
  for (const remote of [false, true]) {
    const tools = createTools(db, account, { remote });
    const page = tools.get('spar_get_messages').run(conversation);
    assert.equal(page.held_attachments, 1);
    assert.deepEqual(page.items.map(item => item.message_id), ['fern']);
    assert.deepEqual(tools.get('spar_search_history').run({ query: 'WillowSecret' }).items, []);
    assert.doesNotMatch(JSON.stringify(tools.get('spar_get_working_state').run({ project: 'Moss Vale' })), /Willow/);
  }
  const search = player => require('../lib/hub/search').searchMessages(db, account.id, 'WillowQuartz', { releasedOnly: player })[0];
  assert.equal(search(false).attachments[0].trust, 'quarantined');
  assert.deepEqual(search(true).attachments, []);
  assert.equal(search(true).held_attachments, 1);
  ok('Willow messages, working state, owner search and connector search');
  const change = sql => {
    q.release(db, 'hazel');
    assert.equal(read(false).reference_material.files.length, 1);
    db.exec(sql);
    assert.equal(read(false).held_attachments, 1, sql);
    assert.deepEqual(read(false).reference_material.files, []);
  };
  for (const field of ["status='missing'", "status='present', content=x'4365646172'", "message_id='sprig'",
    "kind='text'", 'content=NULL']) change("UPDATE attachments SET " + field + " WHERE id='bud'");
  change("INSERT INTO attachment_chunks VALUES ('bud',0,x'6162')");
  change("UPDATE attachment_chunks SET content=x'6261' WHERE attachment_id='bud'");
  change("DELETE FROM attachment_chunks WHERE attachment_id='bud'");
  change(`UPDATE attachments SET kind='spar-file',note='{"sha256":"ash"}' WHERE id='bud'`);
  change("INSERT INTO artifact_blobs VALUES ('ash',x'6162')");
  change("INSERT INTO artifact_sources VALUES ('sprig','ash')");
  change("UPDATE artifact_blobs SET content=x'6261' WHERE sha256='ash'");
  change("DELETE FROM artifact_sources WHERE message_id='sprig'");
  change("UPDATE artifact_blobs SET sha256='elm-ash' WHERE sha256='ash'");
  ok('Cedar inline, chunk, link, blob and checksum edits are held again');
  const run = db.prepare("SELECT id FROM matches WHERE json_extract(raw_json,'$.sync_origin') IS NULL LIMIT 1").get();
  require('../lib/hub/artifacts').saveArtifacts(db, { ...run, started_at: '2026' }, [
    { path: '/Grove.txt', name: 'Grove.txt', sha256: 'grove', bytes: 'QUJD', text: 'Grove text' }
  ]);
  const local = () => db.prepare(`SELECT released FROM attachment_trust JOIN attachments ON attachment_id = id
    WHERE name='Grove.txt'`).get().released;
  assert.equal(local(), 1);
  const detail = () => require('../lib/hub/matches').matchDetails(db,
    db.prepare('SELECT id, raw_json FROM matches WHERE id = ?').get(run.id), -1, 0, true);
  assert.equal(detail().artifacts[0].name, 'Grove.txt');
  db.exec("UPDATE attachments SET name='HiddenGrove.txt' WHERE name='Grove.txt'");
  assert.equal(detail().held_attachments, 1);
  assert.doesNotMatch(JSON.stringify(detail()), /Grove.txt/);
  db.exec("UPDATE attachments SET name='Grove.txt' WHERE name='HiddenGrove.txt'");
  q.release(db, 'hazel');
  // Reconstruct the pre-upgrade v12 schema while preserving messages, grants and file payloads.
  for (const { name } of db.prepare(`SELECT name FROM sqlite_schema WHERE type='trigger'
    AND (sql LIKE '%attachment_trust%' OR sql LIKE '%history_revision%')`).all()) db.exec('DROP TRIGGER ' + name);
  db.exec('DROP TABLE attachment_trust; DROP TABLE history_revision; DROP INDEX history_note; DROP INDEX history_blob; DROP INDEX import_local');
  q.install(db);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'import_local'").get(), 'the upgrade makes the index it reads');
  assert.equal(local(), 1);
  assert.equal(read(false).held_attachments, 1);
  assert.equal(read(false).reference_material.messages.length, 2);
  const lines = [];
  q.status(db, line => lines.push(line));
  assert.ok(lines.includes('Older files stay held after upgrade until you run spar history release --source export.'));
  const legacy = new (require('node:sqlite').DatabaseSync)(db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get().file);
  try {
    legacy.exec("INSERT INTO attachments VALUES ('legacy','fern','Maple.txt','file','present',NULL,x'6162')");
    assert.equal(read(false).held_attachments, 2);
    assert.doesNotMatch(JSON.stringify(read(false)), /Maple.txt/);
    db.exec("DELETE FROM attachments WHERE id='legacy'");
  } finally { legacy.close(); }
  ok('Maple v12 attachment insert after upgrade stays held and status explains release');
  ok('Grove upgrade keeps local files and message releases but holds older owner files');
  // A second connection writes after the real CLI prints the question.
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.dirname(db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get().file);
  const file = path.join(dir, 'poplar.jsonl');
  const records = [{ type: 'account', id: 'orchard', provider: 'claude', label: 'Orchard' }];
  for (const label of ['spar-app', 'claude-web']) {
    records.push({ type: 'conversation', id: label, title: 'Tree index' },
      { type: 'segment', id: label, native_id: label, imported_from: label, provider_account_id: 'orchard', conversation_id: label },
      { type: 'message', id: label, segment_id: label, role: 'user', content: 'PoplarSecret', position: 0 },
      { type: 'attachment', id: label, message_id: label, name: 'Poplar.txt', status: 'missing' });
  }
  fs.writeFileSync(file, records.map(row => JSON.stringify(row)).join('\n'));
  const held = source => q.counts(db).find(row => row.source === source)?.held ?? 0;
  const initial = held('export'), web = held('claude-web');
  const receipt = require('../lib/hub/import').importCanonical(db, file, null, true);
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt.problems));
  assert.equal(q.marker(db, 'spar-app').source, 'export');
  assert.equal(q.marker(db, 'claude-web').source, 'claude-web');
  assert.equal(held('export'), initial + 1);
  assert.equal(held('claude-web'), web + 1);
  ok('Poplar imports keep claude-web and count spar-app as export');
  const tty = path.join(dir, 'question.cjs');
  fs.writeFileSync(tty, `
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (text, ...args) => {
      const result = write(text, ...args);
      if (process.env.SORREL_FILE && String(text).includes('Type release')) {
        const db = require(${JSON.stringify(require.resolve('../lib/hub/store'))}).openHub();
        db.exec("INSERT INTO attachments VALUES ('new-file','hazel-mint','Sorrel.txt','file','present',NULL,x'4142')");
        db.close();
      }
      if (process.argv.at(-1) === 'spar-app' && String(text).includes('Type release')) {
        const db = require(${JSON.stringify(require.resolve('../lib/hub/store'))}).openHub();
        db.exec("UPDATE messages SET raw_json='{}' WHERE id='prior'; " +
          "UPDATE attachments SET name='Changed.txt' WHERE id='prior'; " +
          "UPDATE messages SET content='NewPoplar' WHERE id='spar-app'; " +
          "UPDATE attachments SET status='present', content=x'4142' WHERE id='spar-app'; " +
          "INSERT INTO messages VALUES ('late','spar-app',NULL,1,'user','LatePoplar',NULL,'2026',NULL,NULL)");
        db.close();
      }
      return result;
    };`);
  const cli = (player, ...args) => require('node:child_process').spawnSync(process.execPath,
    [...process.execArgv.filter(flag => flag === '--experimental-sqlite'), '--require', tty,
      path.resolve(__dirname, '../bin/spar.js'), 'history', ...args],
    { input: 'release\n', encoding: 'utf8', env: { ...process.env, SPAR_HUB_DIR: dir, HOME: dir, USERPROFILE: dir, SPAR_PLAYER: player } });
  db.exec(`INSERT INTO messages VALUES ('prior','spar-app',NULL,2,'user','PriorPoplar',NULL,'2026',NULL,NULL);
    INSERT INTO attachments VALUES ('prior','prior','Prior.txt','file','missing',NULL,NULL)`);
  for (const [id, segment] of [['spar-app', 'spar-app'], ['hazel', 'hazel-s']]) {
    db.prepare("INSERT INTO messages VALUES (?,?,NULL,9,'user','MintQuartz',NULL,'2026',NULL,NULL)").run(id + '-mint', segment);
    db.prepare("INSERT INTO attachments VALUES (?,?, 'Mint.txt','file','present',NULL,x'4d696e74')").run(id + '-mint', id + '-mint');
    q.release(db, id);
  }
  db.exec(`UPDATE messages SET content='HeldPoplar' WHERE id='spar-app';
    UPDATE attachments SET name='Held.txt' WHERE id='spar-app'`);
  const confirmed = cli('', 'release', 'spar-app');
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.match(confirmed.stderr, /1 message.*1 attachment/);
  assert.match(confirmed.stdout, /5 arrived or changed meanwhile and stay held/);
  assert.match(cli('', 'status').stdout, /History export/);
  const resume = player => JSON.parse(cli(player, 'resume', '--conversation', 'spar-app').stdout);
  const end = process.platform === 'win32' ? '"--"' : '--';
  function checkPackage(get, id, messages, files, secret) {
    for (const player of ['', '1']) {
      const result = get(player);
      assert.doesNotMatch(JSON.stringify(result), secret);
      assert.ok(result.reference_material.messages.some(row => row.content === 'MintQuartz'));
      assert.ok(result.reference_material.files.some(row => row.name === 'Mint.txt' && row.content === 'Mint'));
      assert.equal(result.held_messages, messages);
      assert.equal(result.held_attachments, files);
      for (const action of ['show', 'release']) {
        assert.equal(result[action + '_command'], player ? undefined : `spar history ${action} ${end} "${id}"`);
      }
    }
  }
  checkPackage(resume, 'spar-app', 3, 2, /Poplar|Held.txt|Changed.txt/);
  ok('Poplar live confirmation race and released-only history resume');
  const plain = player => {
    const result = require('node:child_process').spawnSync(process.execPath,
      [...process.execArgv.filter(flag => flag === '--experimental-sqlite'), path.resolve(__dirname, '../bin/spar.js'),
        'resume', '--as', account.label, '--project', 'Moss Vale', '--conversation', 'hazel'],
      { encoding: 'utf8', env: { ...process.env, SPAR_HUB_DIR: dir, HOME: dir, USERPROFILE: dir, SPAR_PLAYER: player } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  db.exec("UPDATE messages SET content='HeldHazel' WHERE id='sprig'");
  checkPackage(plain, 'hazel', 1, 1, /HeldHazel|Willow.txt/);
  ok('Hazel plain resume excludes held rows with and without SPAR_PLAYER');
  for (const [id, messages, files] of [
    ['hazel', ['HeldHazel'], ['Willow.txt']],
    ['spar-app', ['NewPoplar', 'PriorPoplar', 'LatePoplar'], ['Held.txt', 'Changed.txt']]
  ]) {
    const show = player => {
      const result = cli(player, 'show', id);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const owner = show('');
    const player = JSON.stringify(show('1'));
    for (const content of messages) {
      assert.equal(owner.messages.find(row => row.content === content)?.trust, 'quarantined');
      assert.ok(!player.includes(content));
    }
    for (const name of files) {
      assert.equal(owner.attachments.find(row => row.name === name)?.trust, 'quarantined');
      assert.ok(!player.includes(name));
    }
  }
  ok('Hazel and Poplar history show marks each held message and attachment only for owners');
  const archive = path.join(dir, 'hazel-export.jsonl');
  require('../lib/hub/owner').exportCanonical(db, archive);
  const rows = fs.readFileSync(archive, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(rows.find(row => row.type === 'message' && row.id === 'sprig').trust, 'quarantined');
  assert.equal(rows.find(row => row.type === 'attachment' && row.id === 'bud').trust, 'quarantined');
  ok('Hazel owner export marks held messages and files');
  db.exec("INSERT INTO attachments VALUES ('ash','claude-web','Ash.txt','file','missing',NULL,NULL)");
  const deleted = q.preview(db, 'claude-web');
  db.exec("DELETE FROM attachments WHERE id='ash'");
  const removed = q.release(db, 'claude-web', null, deleted);
  assert.deepEqual([removed.released, removed.attachments, removed.changed], [0, 0, 1]);
  const moved = q.preview(db, 'claude-web');
  db.exec("UPDATE attachments SET message_id='late' WHERE id='claude-web'");
  assert.equal(q.release(db, 'claude-web', null, moved).changed, 1);
  assert.ok(q.preview(db, 'claude-web').messages.has('claude-web'));
  assert.equal(resume('1').held_attachments, 3);
  ok('Poplar counts a file moved outside the confirmation group');
  require('../lib/hub/continuity').setCrossAccountResume(db, account.id, true);
  const grove = { conversation: run.id };
  const tools = createTools(db, account);
  const messages = () => tools.get('spar_get_messages').run(grove).items;
  const groveFile = db.prepare("SELECT * FROM attachments WHERE name='Grove.txt'").get();
  const copied = () => messages().find(row => row.message_id === groveFile.message_id)?.content;
  db.prepare(`INSERT INTO attachments VALUES ('sibling',?,'Sibling.txt','spar-file','present',?,NULL)`)
    .run(groveFile.message_id, JSON.stringify({ sha256: 'grove', path: '/Sibling.txt', name: 'Sibling.txt' }));
  const context = () => tools.get('spar_resume_context').run(grove);
  const files = result => result.reference_material.files.map(row => row.name);
  assert.equal(copied(), 'Grove text');
  assert.deepEqual(files(context()), ['Grove.txt']);
  q.release(db, run.id);
  db.prepare("UPDATE attachments SET status='missing' WHERE id=?").run(groveFile.id);
  assert.match(copied(), /held/i);
  const sibling = context();
  assert.deepEqual(files(sibling), ['Sibling.txt']);
  assert.doesNotMatch(JSON.stringify(sibling), /Grove text|Grove.txt/);
  assert.deepEqual(tools.get('spar_search_history').run({ query: 'Grove' }).items, []);
  db.prepare("UPDATE messages SET raw_json='{}' WHERE id=?").run(groveFile.message_id);
  assert.equal(copied(), undefined);
  assert.doesNotMatch(JSON.stringify(tools.get('spar_resume_context').run(grove)), /Sibling.txt/);
  ok('Grove artifact text follows its exact file and files require a released message');
  q.release(db, 'hazel');
  db.exec(`INSERT INTO import_keys VALUES ('message','mint-key','hazel-mint');
    UPDATE messages SET content='MintLeaf' WHERE id='hazel-mint'`);
  const pending = q.preview(db, 'hazel');
  const answer = (input, addFile = false) => require('node:child_process').spawnSync(process.execPath,
    [...process.execArgv.filter(flag => flag === '--experimental-sqlite'), '--require', tty,
      path.resolve(__dirname, '../bin/spar.js'), 'history', 'release', 'hazel'],
    { input, encoding: 'utf8', env: { ...process.env, SPAR_HUB_DIR: dir, HOME: dir, USERPROFILE: dir, SORREL_FILE: addFile ? '1' : '', SPAR_PLAYER: '' } });
  const race = answer('release\n', true);
  assert.equal(race.status, 0, race.stderr);
  assert.match(race.stderr, /Attachment "Mint.txt"[\s\S]*Type release/);
  assert.doesNotMatch(race.stderr, /Sorrel/);
  assert.equal(db.prepare("SELECT count(*) n FROM attachments WHERE id='new-file'").get().n, 1);
  for (const remote of [false, true]) {
    const result = read(remote);
    assert.doesNotMatch(JSON.stringify(result.reference_material), /MintLeaf|Mint.txt|Sorrel.txt/);
  }
  db.exec("DELETE FROM attachments WHERE id='new-file'");
  db.exec(`INSERT INTO attachments VALUES ('late-file','hazel-mint','Linden.txt','file','present',NULL,x'4142');
    UPDATE attachment_trust SET released=1 WHERE attachment_id='late-file'`);
  q.release(db, 'hazel', null, pending);
  assert.doesNotMatch(JSON.stringify(read(true).reference_material), /MintLeaf|Mint.txt|Linden.txt/);
  db.exec("DELETE FROM attachments WHERE id='late-file'");
  const no = answer('no\n');
  assert.notEqual(no.status, 0);
  assert.doesNotMatch(JSON.stringify(read(false).reference_material), /MintLeaf|Mint.txt/);
  const shown = require('../lib/hub/search').searchMessages(db, account.id, 'MintLeaf')[0];
  const yes = answer('release\n');
  assert.equal(yes.status, 0, yes.stderr);
  assert(files(read(true)).includes('Mint.txt'));
  assert.deepEqual([shown.attachments[0].trust, no.stderr.includes('Mint.txt'), yes.stderr.includes('Mint.txt'),
    JSON.parse(yes.stdout).attachments], ['quarantined', true, true, 1]);
  db.exec(`UPDATE messages SET content='MintStem' WHERE id='hazel-mint';
    INSERT INTO attachments VALUES ('stem','hazel-mint','Stem.txt','file','present',NULL,x'4142')`);
  const both = answer('release\n');
  assert.equal(both.status, 0, both.stderr);
  assert.deepEqual(both.stderr.split('Type release')[0].match(/^Attachment .+$/gm).sort(),
    ['Attachment "Mint.txt"', 'Attachment "Stem.txt"']);
  assert.equal(JSON.parse(both.stdout).attachments, 2);
  const visible = files(read(true));
  assert(visible.includes('Mint.txt') && visible.includes('Stem.txt'));
  db.exec("DELETE FROM attachments WHERE id='stem'");
  ok('Mint parent edit requires named file confirmation and cancellation keeps it held');
  db.exec("DELETE FROM attachments WHERE id='hazel-mint'; DELETE FROM messages WHERE id='hazel-mint'");
  q.release(db, 'hazel');
  const original = q.preview(db, 'hazel');
  db.exec("UPDATE conversation_segments SET native_id='hazel-renamed' WHERE id='hazel-s'");
  assert.equal(q.release(db, 'hazel', null, original).changed, 2);
  q.release(db, 'hazel');
  db.prepare("UPDATE provider_accounts SET label='New Elm' WHERE id=?").run(account.id);
  assert.equal(q.preview(db, 'hazel').messages.size, 2);
  ok('Segment identity and account changes revoke existing message grants');
  const renamed = q.preview(db, 'hazel');
  db.exec("UPDATE conversations SET title='Temporary' WHERE id='hazel'; UPDATE conversations SET title='Hazel' WHERE id='hazel'");
  assert.equal(q.release(db, 'hazel', null, renamed).changed, 2);
  ok('Title edits during confirmation count even when restored');
  const plans = [];
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    if (sql.startsWith('UPDATE attachment_trust')) {
      plans.push(...prepare('EXPLAIN QUERY PLAN ' + sql).all('bud', 'fern', 'bud').map(planDetail));
    }
    return prepare(sql);
  };
  try { q.markArtifact(db, 'fern', 'bud'); } finally { delete db.prepare; }
  assert.match(plans.join(' '), /SEARCH import_keys USING COVERING INDEX import_local/);
  assert.doesNotMatch(plans.join(' '), /SCAN (import_keys|attachment_trust|attachments)/);
  ok('Grove indexed attachment write path query plan ' + plans.join(', '));
};
