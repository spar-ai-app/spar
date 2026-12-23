'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openHub, addProject, addAccount, grant } = require('../lib/hub/store');
const q = require('../lib/hub/quarantine');

function fixture(check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-upgrade-'));
  let db = openHub(dir);
  try {
    const project = addProject(db, 'History');
    const account = addAccount(db, 'codex', 'Codex');
    db.prepare("INSERT INTO conversations VALUES ('chat', ?, 'Chat', '2026', '2026')").run(project);
    db.prepare("INSERT INTO conversation_segments VALUES ('segment','chat',?,'chat',NULL,'codex-capture','2026',NULL)").run(account);
    db.exec("INSERT INTO messages VALUES ('message','segment',NULL,0,'user','Question',NULL,'2026',NULL,NULL)");
    const tty = path.join(dir, 'tty.cjs');
    fs.writeFileSync(tty, "Object.defineProperty(process.stdin, 'isTTY', { value: true });");
    const terminal = player => (...args) => spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
      '--require', tty, path.resolve(__dirname, '../bin/spar.js'), ...args],
    { input: 'release\n', encoding: 'utf8', env: { ...process.env, SPAR_PLAYER: player, SPAR_HUB_DIR: dir, HOME: dir, USERPROFILE: dir } });
    const checkpoint = id => {
      db.prepare("INSERT INTO checkpoints VALUES (?,NULL,?,'Review','[]','[]','[]','[]','[]','[]','[\"message\"]',?,'2026')")
        .run(id, project, account);
      db.prepare("INSERT INTO import_keys VALUES ('checkpoint',?,?)").run(id, id);
    };
    check({ db, dir, account, project, cli: terminal(''), player: terminal('1'), checkpoint, reopen() {
      db.close();
      db = openHub(dir);
      return db;
    } });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

exports.sources = ok => fixture(({ db, dir, account, project, reopen }) => {
  const rows = [
    ['chatgpt', 'chatgpt', 'chatgpt-web'], ['browser', 'gemini-web', 'codex-capture'],
    ['short', 'codex', 'claude-code'], ['app', 'claude', 'spar-app'], ['claude', 'claude-code', 'session.jsonl'],
    ['web', 'claude', '/tmp/websync/.run-a/websync.jsonl'], ['gemini', 'gemini', 'history.db'],
    ['null', 'chatgpt', null], ['archive', 'claude', 'archive.json'],
    ['remote-web', 'claude-web', 'claude-web'], ['remote-cli', 'codex', 'codex-capture'],
    ['imported-segment', 'codex', 'codex-capture']
  ];
  for (const [id, provider, label] of rows) {
    db.prepare("INSERT INTO conversation_segments VALUES (?,'chat',?,?,NULL,?,'2026',NULL)")
      .run(id, addAccount(db, provider, id), id, label);
    db.prepare("INSERT INTO messages VALUES (?,?,NULL,0,'user','Question',NULL,'2026',NULL,NULL)").run(id, id);
  }
  db.exec(`INSERT INTO messages VALUES ('imported','segment',NULL,1,'user','Import',NULL,'2026',NULL,NULL);
    INSERT INTO import_keys VALUES ('message','imported','imported'),('segment','imported-segment','imported-segment');
    INSERT INTO sync_versions VALUES ('messages','web','remote-web',1,'peer',0,'peer'),
      ('messages','cli','remote-cli',1,'peer',0,'peer')`);
  const file = path.join(dir, 'import.jsonl');
  const web = ['chatgpt-web', 'claude-web', 'gemini-web'];
  fs.writeFileSync(file, [
    { type: 'account', id: 'account', provider: 'codex', label: 'Imported' },
    ...web.map(id => ({ type: 'account', id: 'account-' + id, provider: id.replace('-web', ''), label: 'Imported ' + id })),
    { type: 'conversation', id: 'canonical', title: 'Imported' },
    { type: 'segment', id: 'canonical', native_id: 'canonical', imported_from: 'codex-capture', provider_account_id: 'account', conversation_id: 'canonical' },
    { type: 'message', id: 'canonical', segment_id: 'canonical', role: 'user', content: 'Import', position: 0 },
    ...web.flatMap(id => [
      { type: 'segment', id, native_id: id, imported_from: id, provider_account_id: 'account-' + id, conversation_id: 'canonical' },
      { type: 'message', id, segment_id: id, role: 'user', content: 'Import', position: 0 }
    ])
  ].map(row => JSON.stringify(row)).join('\n'));
  const receipt = require('../lib/hub/import').importCanonical(db, file, null, true);
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt.problems));
  db.exec("UPDATE history_revision SET capture_run=NULL; DELETE FROM history_revision WHERE message_id='message'");
  db = reopen();
  const expected = { 'app-capture': 1, 'chatgpt-web': 2, 'claude-code-capture': 2, 'claude-web': 2, 'codex-capture': 1,
    export: 4, 'gemini-cli-capture': 1, 'gemini-web': 2, sync: 3 };
  assert.deepEqual(q.counts(db).map(row => ({ ...row })), Object.entries(expected).map(([source, held]) => ({ source, held, ready: 0 })));
  grant(db, account, project);
  const results = require('../lib/hub/search').searchMessages(db, account, 'Question', { limit: 20 });
  assert.equal(results.find(row => row.message_id === 'remote-web').source, 'sync');
  assert.equal(results.find(row => row.message_id === 'message').source, 'codex-capture');
  for (const [source, ids] of [['sync', ['null', 'remote-cli', 'remote-web']],
    ['export', ['archive', 'canonical', 'imported', 'imported-segment']], ['codex-capture', ['message']],
    ['chatgpt-web', ['chatgpt', 'chatgpt-web']], ['claude-web', ['claude-web', 'web']], ['gemini-web', ['browser', 'gemini-web']]]) {
    db.exec('DELETE FROM history_trust');
    assert.equal(q.release(db, null, source).released, ids.length);
    assert.deepEqual(db.prepare("SELECT message_id FROM history_trust WHERE trust='released' ORDER BY message_id").all().map(row => row.message_id), ids);
  }
  ok('Upgraded history keeps source counts and releases exactly the selected messages');
});

exports.websyncImports = ok => fixture(({ db, project, reopen }) => {
  const sync = '/tmp/websync/.run-Abc/websync.jsonl';
  // [id, account provider, imported_from, expected source]
  const rows = [
    ['sync-claude', 'claude', sync, 'claude-web'],
    ['sync-chatgpt', 'chatgpt', sync, 'chatgpt-web'],
    ['sync-gemini', 'gemini', sync, 'gemini-web'],
    ['dash-claude', 'claude', '/tmp/pages-web/chats.jsonl', 'export'],
    ['sync-codex', 'codex', sync, 'export'],
    ['plain-claude', 'claude', '/tmp/archive/chats.jsonl', 'export'],
    ['capture-claude', 'claude', 'claude-code-capture', 'export'],
    ['app-claude', 'claude', 'spar-app', 'export'],
    ['none-claude', 'claude', null, 'export']
  ];
  for (const [id, provider, label] of rows) {
    db.prepare("INSERT INTO conversation_segments VALUES (?,'chat',?,?,NULL,?,'2026',NULL)")
      .run(id, addAccount(db, provider, id), id, label);
    db.prepare("INSERT INTO messages VALUES (?,?,NULL,0,'user','Import',NULL,'2026',NULL,NULL)").run(id, id);
    db.prepare("INSERT INTO import_keys VALUES ('message',?,?)").run(id, id);
  }
  // The fixture's own message is a local capture. Leave only the imports to count.
  db.exec("DELETE FROM messages WHERE id='message'");
  db = reopen();
  assert.deepEqual(q.counts(db).map(row => ({ ...row })), [
    { source: 'chatgpt-web', held: 1, ready: 0 }, { source: 'claude-web', held: 1, ready: 0 },
    { source: 'export', held: 6, ready: 0 }, { source: 'gemini-web', held: 1, ready: 0 }
  ]);
  const released = () => db.prepare("SELECT message_id FROM history_trust WHERE trust='released' ORDER BY message_id")
    .all().map(row => row.message_id);
  for (const source of ['export', 'chatgpt-web', 'claude-web', 'gemini-web']) {
    const ids = rows.filter(row => row[3] === source).map(row => row[0]).sort();
    db.exec('DELETE FROM history_trust');
    assert.equal(q.release(db, null, source).released, ids.length, source);
    assert.deepEqual(released(), ids, source);
  }
  ok('Imported web sync messages count and release under their web names');
});

// Split a suggested command into arguments the way a shell does.
const words = command => [...command.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)]
  .map(match => match[2] ?? match[1].replace(/\\(["\\$`])/g, '$1'));

exports.dashIds = ok => fixture(({ db, account, project, cli }) => {
  const id = '--source=export';
  db.prepare("INSERT INTO conversations VALUES (?,?,'Dashed','2026','2026')").run(id, project);
  db.prepare("INSERT INTO conversation_segments VALUES ('dashed',?,?,'dashed',NULL,'archive.json','2026',NULL)").run(id, account);
  const add = (message, position) => {
    db.prepare("INSERT INTO messages VALUES (?,'dashed',NULL,?,'user','Dashed',NULL,'2026',NULL,NULL)").run(message, position);
    db.prepare("INSERT INTO import_keys VALUES ('message',?,?)").run(message, message);
  };
  add('first', 0);
  db.prepare("INSERT INTO import_keys VALUES ('message','message','message')").run();
  grant(db, account, project);
  const resume = notices => require('../lib/hub/continuity').resumeContext(db, account,
    { project: 'History', conversation: id, owner: true, ownerNotice: line => notices.push(line) });
  const released = () => db.prepare("SELECT message_id FROM history_trust WHERE trust='released' ORDER BY message_id")
    .all().map(row => row.message_id);
  const end = process.platform === 'win32' ? '"--"' : '--';
  const run = command => {
    const [program, ...args] = words(command);
    assert.equal(program, 'spar');
    const result = cli(...args);
    assert.equal(result.status, 0, command + '\n' + result.stderr);
    return JSON.parse(result.stdout);
  };
  // A chat with a held title gets its commands in an owner notice.
  const notices = [];
  resume(notices);
  const [, show, release] = notices.join('\n').match(/Run (spar history show .+?) or (spar history release .+?)\.$/m);
  assert.equal(show, `spar history show ${end} "${id}"`);
  assert.equal(release, `spar history release ${end} "${id}"`);
  assert.deepEqual(run(show).messages.map(row => row.message_id), ['first']);
  assert.deepEqual(released(), []);
  assert.equal(run(release).released, 1);
  assert.deepEqual(released(), ['first']);
  // Once part of it is readable the commands are reply fields.
  add('second', 1);
  const context = resume([]);
  assert.equal(context.show_command, `spar history show ${end} "${id}"`);
  assert.equal(context.release_command, `spar history release ${end} "${id}"`);
  assert.deepEqual(run(context.show_command).messages.map(row => row.message_id), ['first', 'second']);
  assert.equal(run(context.release_command).released, 1);
  assert.deepEqual(released(), ['first', 'second']);
  ok('Suggested history commands select only the chat whose ID starts with a dash');
});

exports.remoteReferences = ok => fixture(({ db, account, project }) => {
  db.prepare("INSERT INTO conversation_segments VALUES ('match-s','chat',?,'spar-match:chat:left',NULL,'spar-match','2026',NULL)").run(account);
  db.exec(`INSERT INTO messages VALUES ('old-file','match-s','artifact:abc',0,'assistant','File text',NULL,'2026',NULL,NULL);
    INSERT OR REPLACE INTO history_trust VALUES ('old-file','spar-run','released'),('message','codex-capture','released')`);
  grant(db, account, project);
  const { createTools } = require('../lib/hub/mcp-tools');
  require('../lib/hub/continuity').createCheckpoint(db, account,
    { project: 'History', conversation: 'chat', objective: 'Review', source_refs: ['message', 'old-file'] });
  for (const remote of [false, true]) {
    const tools = createTools(db, { id: account, label: 'Codex' }, { local: !remote, remote });
    const expected = remote ? ['message'] : ['message', 'old-file'];
    assert.deepEqual(tools.get('spar_get_checkpoint').run({ project: 'History', conversation: 'chat' }).source_refs, expected);
    const context = tools.get('spar_resume_context').run({ project: 'History', conversation: 'chat' });
    assert.deepEqual(context.source_refs, expected);
  }
  ok('Remote checkpoint references leave out released old match files');
});

// A match file saved before local-only markers, released together with its attachment.
function oldMatchFile(db, account, conversation = 'chat') {
  const hash = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
  const note = { path: '/Clove.txt', sha256: 'clove' };
  db.prepare("INSERT INTO conversation_segments VALUES ('match-s',?,?,'spar-match:chat:left',NULL,'spar-match','2026',NULL)")
    .run(conversation, account);
  db.prepare("INSERT INTO messages VALUES ('old-file','match-s',?,0,'system','File text',NULL,'2026',NULL,NULL)")
    .run('artifact:' + note.sha256 + ':' + hash(note.path));
  db.prepare(`INSERT INTO attachments (id, message_id, name, kind, status, note)
    VALUES ('clove','old-file','Clove.txt','spar-file','present',?)`).run(JSON.stringify(note));
  db.exec(`UPDATE attachment_trust SET released = 1 WHERE attachment_id = 'clove';
    INSERT OR REPLACE INTO history_trust VALUES ('old-file','spar-run','released')`);
}

const readers = (db, account) => [false, true].map(remote => require('../lib/hub/mcp-tools')
  .createTools(db, { id: account, label: 'Codex' }, { local: !remote, remote }));

exports.remoteMemory = ok => fixture(({ db, account, project }) => {
  oldMatchFile(db, account);
  grant(db, account, project);
  const add = db.prepare(`INSERT INTO memory_entries (id, scope, project_id, kind, status, content, source_message_id,
    owner_account_id, source, created_at, updated_at) VALUES (?,'project',?,'fact','verified',?,?,?,'test','2026','2026')`);
  add.run('linked', project, 'Heron linked', 'old-file', account);
  add.run('plain', project, 'Heron plain', null, account);
  const [local, remote] = readers(db, account);
  assert.equal(local.get('spar_get_memory').run({ memory_id: 'linked' }).source_message_id, 'old-file');
  assert.equal(remote.get('spar_get_memory').run({ memory_id: 'linked' }).source_message_id, null);
  const origin = row => Object.fromEntries(Object.entries(row).filter(([key]) =>
    !['memory_id', 'excerpt'].includes(key)));
  const found = tools => new Map(tools.get('spar_search_memory').run({ query: 'Heron' }).items.map(row => [row.memory_id, row]));
  assert.equal(found(local).get('linked').source_message_id, 'old-file');
  const rows = found(remote);
  assert.equal(rows.get('linked').source_message_id, null);
  assert.deepEqual(origin(rows.get('linked')), origin(rows.get('plain')));
  ok('Remote memory shows no message or origin for a released old match file');
});

exports.remoteCounts = ok => fixture(({ db, account, project }) => {
  oldMatchFile(db, account);
  grant(db, account, project);
  db.exec("INSERT OR REPLACE INTO history_trust VALUES ('message','codex-capture','released')");
  const [local, remote] = readers(db, account);
  const resume = tools => tools.get('spar_resume_context').run({ project: 'History', conversation: 'chat' });
  // The match file does not label the chat for a reader that cannot see it.
  assert.equal(resume(local).source, 'mixed');
  assert.equal(resume(remote).source, 'codex-capture');
  db.exec("UPDATE attachment_trust SET released = 0 WHERE attachment_id = 'clove'");
  assert.equal(resume(local).held_attachments, 1);
  assert.equal(resume(remote).held_attachments, 0);
  db.exec("DELETE FROM history_trust WHERE message_id = 'old-file'");
  assert.equal(resume(local).held_messages, 1);
  assert.equal(resume(remote).held_messages, 0);
  assert.equal(resume(remote).trust, 'released');
  assert.equal(resume(local).trust, 'quarantined');
  ok('Remote source labels and held counts leave out old match files');
});

exports.remoteTitlesAndLinks = ok => fixture(({ db, account, project }) => {
  db.prepare("INSERT INTO conversations VALUES ('files', ?, 'Files', '2026', '2026')").run(project);
  oldMatchFile(db, account, 'files');
  grant(db, account, project);
  db.exec("DELETE FROM history_trust; INSERT INTO history_trust VALUES ('message','codex-capture','released')");
  const [local, remote] = readers(db, account);
  const missing = tools => () => tools.get('spar_get_conversation').run({ conversation: 'absent' });
  assert.throws(missing(local), /1 held conversation\./);
  assert.throws(missing(remote), /0 held conversations\./);
  // A later reply in the match segment names the file as its parent.
  db.exec(`INSERT INTO messages SELECT 'reply','match-s','reply',1,'assistant','Reply',NULL,'2026',NULL,native_id
    FROM messages WHERE id = 'old-file';
    INSERT OR REPLACE INTO history_trust VALUES ('old-file','spar-run','released'),('reply','spar-run','released')`);
  const parent = tools => tools.get('spar_get_messages').run({ conversation: 'files' })
    .items.find(row => row.message_id === 'reply').parent_native_id;
  assert.match(parent(local), /^artifact:clove:/);
  assert.equal(parent(remote), null);
  ok('Remote held counts and parent links leave out old match files');
});

exports.webLabels = ok => fixture(({ db, reopen }) => {
  // [id, account provider, imported_from, expected source]
  const rows = [
    ['site', 'claude', '/tmp/client-website/archive.jsonl', 'export'],
    ['app-dir', 'claude', '/tmp/my-web-app/chats.jsonl', 'export'],
    ['notes', 'claude', '/tmp/websync/websync-notes.jsonl', 'export'],
    ['other-file', 'claude', '/tmp/websync/archive.jsonl', 'export'],
    ['suffix', 'claude', '/tmp/oldwebsync.jsonl', 'export'],
    ['case', 'claude', '/tmp/WEBSYNC.jsonl', 'export'],
    ['unix', 'claude', '/tmp/websync/.run-Abc/websync.jsonl', 'claude-web'],
    ['windows', 'claude', 'C:\\Temp\\websync\\.run-Abc\\websync.jsonl', 'claude-web'],
    ['bare', 'claude', 'websync.jsonl', 'claude-web'],
    ['codex-file', 'codex', '/tmp/websync/websync.jsonl', 'export'],
    ['wrong-name', 'claude', 'chatgpt-web', 'export'],
    ['codex-name', 'codex', 'claude-web', 'export'],
    ['own-name', 'claude', 'claude-web', 'claude-web'],
    ['web-account', 'claude-web', 'claude-web', 'claude-web']
  ];
  db.exec("DELETE FROM messages WHERE id='message'");
  for (const [id, provider, label] of rows) {
    db.prepare("INSERT INTO conversation_segments VALUES (?,'chat',?,?,NULL,?,'2026',NULL)")
      .run(id, addAccount(db, provider, id), id, label);
    db.prepare("INSERT INTO messages VALUES (?,?,NULL,0,'user','Import',NULL,'2026',NULL,NULL)").run(id, id);
  }
  db = reopen();
  const sources = () => Object.fromEntries(db.prepare(`SELECT message_id, source FROM (SELECT m.id AS message_id, ${q.source} AS source
    FROM messages m JOIN conversation_segments s ON s.id = m.segment_id JOIN provider_accounts a ON a.id = s.provider_account_id
    ${q.sourceRevision})`).all().map(row => [row.message_id, row.source]));
  const expected = Object.fromEntries(rows.map(row => [row[0], row[3]]));
  // Older captures without import keys follow the same rule. An account named for the web keeps its name.
  assert.deepEqual(sources(), { ...expected, 'codex-file': 'codex-capture' });
  for (const [id] of rows) db.prepare("INSERT INTO import_keys VALUES ('message',?,?)").run(id, id);
  assert.deepEqual(sources(), expected);
  const web = rows.filter(row => row[3] === 'claude-web').map(row => row[0]).sort();
  assert.equal(q.release(db, null, 'claude-web').released, web.length);
  assert.deepEqual(db.prepare("SELECT message_id FROM history_trust WHERE trust='released' ORDER BY message_id")
    .all().map(row => row.message_id), web);
  ok('Only exact web names of the same provider and websync.jsonl files count as web history');
});

exports.remoteFileOnlyChat = ok => fixture(({ db, account, project }) => {
  db.prepare("INSERT INTO conversations VALUES ('files', ?, 'Quillwort', '2026', '2026')").run(project);
  oldMatchFile(db, account, 'files');
  grant(db, account, project);
  const [local, remote] = readers(db, account);
  const list = tools => JSON.stringify(tools.get('spar_list_conversations').run({}));
  const open = tools => () => tools.get('spar_get_conversation').run({ conversation: 'files' });
  const resume = tools => () => tools.get('spar_resume_context').run({ chat: 'Quillwort' });
  assert.match(list(local), /Quillwort/);
  assert.equal(open(local)().title, 'Quillwort');
  assert.doesNotMatch(list(remote), /Quillwort/);
  for (const call of [open(remote), resume(remote)]) {
    assert.throws(call, error => !error.message.includes('Quillwort') && /unknown conversation/.test(error.message));
  }
  // With a readable reply the chat opens, but its leaf still cannot name the file.
  db.exec(`INSERT INTO messages VALUES ('reply','match-s','reply',1,'assistant','Reply',NULL,'2026',NULL,NULL);
    INSERT INTO history_trust VALUES ('reply','spar-run','released');
    UPDATE conversation_segments SET current_leaf_native_id = (SELECT native_id FROM messages WHERE id = 'old-file')
      WHERE id = 'match-s'`);
  const leaf = tools => open(tools)().segments.find(row => row.id === 'match-s').current_leaf_native_id;
  assert.match(leaf(local), /^artifact:clove:/);
  assert.equal(leaf(remote), null);
  ok('A chat holding only an old match file has no remote title, and its file is not a remote leaf');
});

exports.turnOrder = ok => fixture(({ db }) => {
  const matches = require('../lib/hub/matches');
  const record = matches.startMatch({ players: ['claude'], files: [], efforts: {}, models: {} }, 'Rowan', false);
  matches.saveMatch(db, record);
  db.prepare("UPDATE matches SET raw_json = json_set(raw_json, '$.sync_origin', 'peer') WHERE id = ?").run(record.id);
  db.prepare('DELETE FROM conversation_segments WHERE conversation_id = ?').run(record.id);
  db.prepare("INSERT INTO conversation_segments VALUES ('turns',?,(SELECT id FROM provider_accounts LIMIT 1),?,NULL,'spar-match','2026',NULL)")
    .run(record.id, `spar-match:${record.id}:left`);
  // Equal times, and IDs that sort against the turn order.
  for (const [id, position] of [['z-first', 0], ['a-second', 1]]) {
    db.prepare("INSERT INTO messages VALUES (?,'turns',NULL,?,'assistant',?,NULL,'2026',NULL,NULL)").run(id, position, id);
    db.prepare("INSERT INTO history_trust VALUES (?,'spar-run','released')").run(id);
  }
  for (const player of [false, true]) {
    const match = matches.matchDetails(db, matches.findMatch(db, record.id, false), 10, 0, player);
    assert.deepEqual(match.turns.map(turn => turn.attempts[0].reply), ['z-first', 'a-second'], 'player ' + player);
  }
  ok('Turns with equal times keep their order inside a segment for players');
});

exports.showOrder = ok => fixture(({ db, account }) => {
  // Insert the newest segment first, and two segments that share a date in reverse ID order.
  for (const [id, date] of [['late', '2030'], ['tie-b', '2027'], ['tie-a', '2027']]) {
    db.prepare("INSERT INTO conversation_segments VALUES (?,'chat',?,?,NULL,NULL,'2026',NULL)").run(id, account, id);
    db.prepare("INSERT INTO messages VALUES (?,?,NULL,0,'user','Order',NULL,?,NULL,NULL)").run(id, id, date);
  }
  db.exec("INSERT OR REPLACE INTO history_trust SELECT id, 'export', 'released' FROM messages");
  const show = player => require('../lib/hub/continuity').showHistory(db, 'chat', player).messages.map(row => row.message_id);
  assert.deepEqual(show(true), ['message', 'tie-a', 'tie-b', 'late']);
  assert.deepEqual(show(false), ['message', 'late', 'tie-b', 'tie-a']);
  ok('Players see history segments in readable date order and the owner order is unchanged');
});

// A finished two-turn match, released, whose left segment the tests add rows to.
function twoTurns(db) {
  const matches = require('../lib/hub/matches');
  const record = matches.startMatch({ players: ['claude'], files: [], efforts: {}, models: {} }, 'Rowan', false);
  record.turns = [1, 2].map(sequence => ({ sequence, side: 'left', attempts: [{ prompt: 'Ask ' + sequence,
    reply: 'Answer ' + sequence, started_at: record.started_at, ended_at: record.started_at }] }));
  record.status = 'finished';
  matches.saveMatch(db, record);
  const segment = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').get(record.id).id;
  const read = context => matches.matchDetails(db, matches.findMatch(db, record.id, false), -1, 0, context);
  return { id: record.id, segment, read };
}

exports.fileNeverATurn = ok => fixture(({ db }) => {
  const { id, segment, read } = twoTurns(db);
  // An assistant row that is a file copy: its text is released, its attachment is held.
  db.prepare("INSERT INTO messages VALUES ('file-reply',?,'artifact:clove:abc',1000000,'assistant','File text',NULL,'2099',NULL,NULL)").run(segment);
  db.exec(`INSERT INTO attachments (id, message_id, name, kind, status, note)
      VALUES ('clove','file-reply','Clove.txt','spar-file','present','{"path":"/Clove.txt","sha256":"clove"}');
    INSERT OR REPLACE INTO history_trust VALUES ('file-reply','spar-run','released');
    DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE content = 'Answer 2')`);
  const check = name => {
    for (const context of [true, { player: true, remote: true }, { player: true, remote: true, ownRun: true }]) {
      const match = read(context);
      assert.doesNotMatch(JSON.stringify(match), /File text/, name);
      assert.deepEqual(match.turns.map(turn => [turn.turn, turn.sequence, turn.attempts[0].reply]), [[1, 1, 'Answer 1']], name);
      assert.equal(match.total, 1, name);
      assert.equal(match.has_more, false, name);
    }
  };
  check('mixed match');
  db.prepare("UPDATE matches SET raw_json = json_set(raw_json, '$.sync_origin', 'peer') WHERE id = ?").run(id);
  check('synced archive');
  ok('A match file row is never returned as a turn');
});

exports.importedRawTurn = ok => fixture(({ db }) => {
  const { segment, read } = twoTurns(db);
  // An import file can put a row with its own raw turn into a local match segment. The owner reviews
  // the message text, never the raw turn.
  db.prepare("INSERT INTO messages VALUES ('extra',?,'extra',50,'assistant','Reviewed text',NULL,'2099',?,NULL)").run(segment,
    JSON.stringify({ sequence: 3, side: 'left', attempts: [{ prompt: 'Unreviewed', reply: 'Unreviewed' }] }));
  db.exec(`INSERT INTO import_keys VALUES ('message','extra','extra');
    INSERT OR REPLACE INTO history_trust VALUES ('extra','export','released')`);
  for (const context of [true, { player: true, remote: true }]) {
    const text = JSON.stringify(read(context));
    assert.doesNotMatch(text, /Unreviewed/);
    assert.match(text, /Reviewed text/);
  }
  assert.match(JSON.stringify(read(false)), /Unreviewed/);
  ok('Players never read the raw turn of an imported message');
});

exports.releaseKind = ok => fixture(({ db, cli, checkpoint }) => {
  // The chat's own checkpoint shares its ID.
  checkpoint('chat');
  db.exec("UPDATE checkpoints SET conversation_id = 'chat' WHERE id = 'chat'");
  const chat = cli('history', 'release', 'chat');
  assert.equal(chat.status, 0, chat.stderr);
  assert.match(chat.stderr, /Allow player recall for conversation "chat"\?\n1 messages/);
  checkpoint('solo');
  const solo = cli('history', 'release', 'solo');
  assert.equal(solo.status, 0, solo.stderr);
  assert.match(solo.stderr, /Allow player recall for checkpoint "solo"\?/);
  ok('The release question names the kind of target that was selected');
});

exports.plantedSlot = ok => fixture(({ db }) => {
  const matches = require('../lib/hub/matches');
  const record = matches.startMatch({ players: ['claude'], files: [], efforts: {}, models: {} }, 'Rowan', false);
  const turn = (sequence, reply) => ({ sequence, side: 'left',
    attempts: [{ prompt: 'Ask ' + sequence, started_at: record.started_at, ...(reply && { reply, ended_at: record.started_at }) }] });
  record.turns = [turn(1)];
  matches.saveMatch(db, record);
  const segment = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').get(record.id).id;
  const trusted = content => db.prepare(`SELECT 1 FROM messages m JOIN history_trust h ON h.message_id = m.id
    WHERE m.content = ? AND h.trust = 'released'`).get(content) !== undefined;
  assert.ok(trusted('Ask 1'));
  // A paired computer's rows take the slots of the next two prompts while the match runs here.
  for (const [id, position, content] of [['planted', 2, 'Planted'], ['unmarked', 3, 'Unmarked']]) {
    db.prepare("INSERT INTO messages VALUES (?,?,NULL,?,'user',?,NULL,'2026',NULL,NULL)").run(id, segment, position, content);
  }
  db.exec("UPDATE history_revision SET capture_run = 'sync' WHERE message_id = 'planted'");
  record.turns = [turn(1, 'Answer'), turn(2), turn(3)];
  matches.saveMatch(db, record);
  assert.ok(db.prepare("SELECT raw_json FROM messages WHERE id = 'planted'").get().raw_json, 'the raw prompt update ran');
  assert.equal(trusted('Planted'), false);
  assert.equal(trusted('Unmarked'), false);
  // The local prompt was released before its raw update, so it stays released.
  assert.ok(trusted('Ask 1'));
  assert.ok(trusted('Answer'));
  q.markRun(db, 'planted');
  assert.equal(trusted('Planted'), false);
  ok('A raw prompt update releases no row a paired computer planted');
});

function syncedMatch(db, header = {}) {
  const matches = require('../lib/hub/matches');
  const data = require('../lib/hub/sync-data');
  const record = matches.startMatch({ players: ['claude'], files: [], efforts: {}, models: {}, code: header.code }, 'Rowan', false);
  record.turns = [{ sequence: 1, side: 'left', attempts: [{ prompt: 'Ask', reply: 'Answer',
    started_at: record.started_at, ended_at: record.started_at }] }];
  Object.assign(record, { status: 'finished', ended_at: record.started_at }, header.record);
  matches.saveMatch(db, record);
  const stored = () => JSON.parse(db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(record.id).raw_json);
  const wire = data.outgoing(db, { entity: 'matches', id: record.id, clock: 1 }, 'peer');
  // The state this computer holds when the copy arrives. A null value drops the field.
  if (header.here) db.prepare('UPDATE matches SET raw_json = json_patch(raw_json, ?) WHERE id = ?')
    .run(JSON.stringify(header.here), record.id);
  let clock = 1;
  const receive = row => {
    const changes = [{ ...wire, clock: ++clock, device: 'peer', origin: 'peer', row }];
    require('../lib/hub/store').transaction(db, () => {
      const natural = new Map();
      data.indexChanges(db, changes, natural);
      assert.equal(data.apply(db, 'here', changes, natural, () => {}, undefined, 10), true);
    });
  };
  return { id: record.id, stored, receive, row: wire.row };
}

exports.changedHeader = ok => fixture(({ db }) => {
  const { id, stored, receive, row } = syncedMatch(db);
  db.prepare("UPDATE matches SET raw_json = json_set(raw_json, '$.sync_origin', 'peer') WHERE id = ?").run(id);
  const count = () => db.prepare(`SELECT count(*) n FROM history_trust h JOIN messages m ON m.id = h.message_id
    JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ? AND h.trust = 'released'`).get(id).n;
  receive(row);
  q.release(db, id);
  assert.equal(count(), 2);
  // The same header again, or only a new revision, changes nothing a reader sees.
  receive(row);
  receive({ ...row, revision: row.revision + 1 });
  assert.equal(count(), 2);
  for (const [field, change] of [
    ['players', { players: [{ ...row.players[0], id: 'Quillwort' }] }],
    ['model', { players: [{ ...row.players[0], reported_model: 'Sundew' }] }],
    ['time', { ended_at: '2099-01-01' }],
    ['outcome', { outcome: { ended_reason: 'limit', completed_turns: 9 } }]
  ]) {
    q.release(db, id);
    const before = q.preview(db, id);
    assert.equal(count(), 2, field);
    receive({ ...row, ...change, revision: stored().revision + 1 });
    assert.equal(count(), 0, field);
    assert.equal(before.messages.size, 0);
    receive(row);
  }
  ok('A changed header of a released synced match holds it again');
});

exports.checkpointHint = ok => fixture(({ db, account, project, checkpoint, cli }) => {
  const id = '-held checkpoint';
  checkpoint('other');
  checkpoint(id);
  grant(db, account, project);
  const notices = [];
  require('../lib/hub/continuity').resumeContext(db, account, { project, ownerCommands: true, ownerNotice: line => notices.push(line) });
  const hint = notices.find(line => line.includes(id)).match(/Run spar history release (.+)\.$/)[1];
  const shell = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Write-Output ' + hint], { encoding: 'utf8' })
    : spawnSync('sh', ['-c', "printf '%s\\n' " + hint], { encoding: 'utf8' });
  assert.equal(shell.status, 0, shell.stderr);
  const args = shell.stdout.trimEnd().split(/\r?\n/);
  const shown = cli('history', 'show', ...args);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).checkpoint.id, id);
  assert.deepEqual(args, ['--checkpoint=' + id]);
  const released = cli('history', 'release', ...args);
  assert.equal(released.status, 0, released.stderr);
  assert.deepEqual(db.prepare('SELECT id FROM checkpoint_trust').all().map(row => row.id), [id]);
  ok('The owner hint selects just the held checkpoint with a leading dash and a space');
});

exports.collision = ok => fixture(({ db, cli, player, checkpoint }) => {
  checkpoint('chat');
  const run = (...args) => {
    const result = cli('history', ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const target = ['--checkpoint', 'chat'];
  assert.deepEqual(run('show', 'chat').messages.map(row => row.message_id), ['message']);
  assert.equal(run('show', 'chat').checkpoint, undefined);
  const shown = run('show', ...target);
  assert.equal(shown.checkpoint.objective, 'Review');
  assert.deepEqual(shown.messages, []);
  assert.deepEqual(shown.checkpoint.source_refs, ['message']);
  assert.match(player('history', 'release', ...target).stderr, /Only the owner/);
  const denied = player('history', 'show', ...target);
  assert.equal(denied.status, 2);
  assert.equal(denied.stderr, player('history', 'show', '--checkpoint', 'missing').stderr);
  for (const args of [['show'], ['show', 'chat', ...target], ['show', '--source', 'sync'], ['release'],
    ['release', 'chat', ...target], ['release', '--source', 'sync', ...target], ['release', ...target, ...target]]) {
    assert.match(cli('history', ...args).stderr, /Usage: spar history/);
  }
  const approved = () => q.checkpointApproved(db, db.prepare("SELECT * FROM checkpoints WHERE id='chat'").get());
  const release = cli('history', 'release', ...target);
  assert.equal(release.status, 0, release.stderr);
  assert.match(release.stderr, /Allow player recall for checkpoint "chat"\?\n1 checkpoint\. Type release to confirm/);
  assert.equal(JSON.parse(release.stdout).checkpoints, 1);
  assert(approved());
  const readable = JSON.parse(player('history', 'show', ...target).stdout);
  assert.equal(readable.checkpoint.objective, 'Review');
  assert.deepEqual(readable.checkpoint.source_refs, []);
  assert.equal(q.marker(db, 'chat').trust, 'quarantined');
  db.exec('DELETE FROM checkpoint_trust');
  assert.equal(run('release', 'chat').released, 1);
  assert.equal(q.marker(db, 'chat').trust, 'released');
  assert(!approved());
  ok('A checkpoint and conversation with the same ID can be inspected and released separately');
});

exports.audit = ok => fixture(({ db, cli, checkpoint, reopen }) => {
  checkpoint('project');
  // A hub from before the metadata tables, with a release already logged.
  db.exec(`DROP TABLE IF EXISTS history_release_counts; DROP TABLE IF EXISTS history_release_targets;
    INSERT INTO history_release_log VALUES ('old','chat',NULL,3)`);
  db = reopen();
  q.release(db, 'chat');
  db.exec("INSERT INTO attachments VALUES ('file','message','File.txt','file','present',NULL,x'41')");
  assert.equal(q.release(db, 'chat').attachments, 1);
  assert.equal(q.release(db, 'project').checkpoints, 1);
  q.release(db, null, 'codex-capture');
  // Older writers still insert by position, into both tables they know.
  db.exec("INSERT INTO history_release_log VALUES ('later',NULL,'sync',2)");
  db.exec("INSERT INTO history_release_counts VALUES (last_insert_rowid(), 0, 0)");
  const result = cli('runs', 'audit');
  assert.equal(result.status, 0, result.stderr);
  const entries = result.stdout.trim().split('\n').map(line => JSON.parse(line).history_release).filter(Boolean);
  assert.deepEqual(entries.map(({ released_at, ...entry }) => entry), [
    { conversation_id: 'chat', source: null, messages: 3 },
    { conversation_id: 'chat', source: null, messages: 1, files: 0, checkpoints: 0, kind: 'conversation' },
    { conversation_id: 'chat', source: null, messages: 0, files: 1, checkpoints: 0, kind: 'conversation' },
    { conversation_id: null, source: null, messages: 0, files: 0, checkpoints: 1, kind: 'checkpoint', checkpoint_id: 'project' },
    { conversation_id: null, source: 'codex-capture', messages: 0, files: 0, checkpoints: 0, kind: 'source' },
    { conversation_id: null, source: 'sync', messages: 2, files: 0, checkpoints: 0 }
  ]);
  ok('Release audit shows files and checkpoints and preserves four-value writes');
});
