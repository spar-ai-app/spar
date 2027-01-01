'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openHub, addProject, addAccount, grant } = require('../lib/hub/store');
const { createTools } = require('../lib/hub/mcp-tools');
const q = require('../lib/hub/quarantine');
const planDetail = require('./plan-detail');

module.exports = function titles(ok) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'spar-larch-'));
  const db = openHub(dir);
  try {
    const project = addProject(db, 'Oriole');
    const account = { id: addAccount(db, 'claude', 'Wren') };
    grant(db, account.id, project);
    db.prepare("INSERT INTO conversations VALUES ('pine', ?, 'Larch', '2026', '2026')").run(project);
    for (const key of ['ash', 'oak']) {
      db.prepare("INSERT INTO conversation_segments VALUES (?, 'pine', ?, ?, 'Juniper', NULL, '2026', NULL)").run(key, account.id, key);
      db.prepare("INSERT INTO messages VALUES (?,?,NULL,1,'user','Plum',NULL,'2026',NULL,NULL)").run(key, key);
    }
    for (const sql of ["UPDATE conversations SET title='Larch Sky'", "UPDATE conversation_segments SET native_title='Cypress' WHERE id='ash'"]) {
      assert.equal(q.release(db, 'pine').released, 2);
      db.exec(sql);
      assert.equal(q.preview(db, 'pine').messages.size, 2, sql);
    }
    ok('Larch history_title and history_segment revoke both segments');
    db.prepare(`INSERT INTO memory_entries (id,scope,project_id,conversation_id,source_message_id,kind,status,content,created_at,updated_at)
      VALUES ('seed','conversation',?,'pine','ash','fact','verified','Plum','2026','2026')`).run(project);
    const { startMatch, saveMatch, matchDetails, findMatch } = require('../lib/hub/matches');
    const empty = startMatch({ players: ['claude'], files: [], models: {}, efforts: {} }, 'Sorrel', false);
    empty.connector_project = project;
    empty.id = 'sorrel';
    saveMatch(db, empty);
    for (const remote of [false, true]) {
      const reader = createTools(db, account, { remote });
      assert.equal(reader.get('spar_get_conversation').run({ conversation: 'sorrel' }).created_at, null);
      const hit = reader.get('spar_search_memory').run({ query: 'Plum' }).items[0];
      const entry = reader.get('spar_get_memory').run({ memory_id: 'seed' });
      assert.deepEqual([hit.source_message_id, hit.message_timestamp, entry.source_message_id, entry.conversation_id],
        [null, null, null, null]);
    }
    ok('Larch local and remote memory readers hide held source IDs and dates');
    const previous = process.env.SPAR_PLAYER;
    delete process.env.SPAR_PLAYER;
    try { ownerReads(db, dir, account, project); }
    finally { if (previous !== undefined) process.env.SPAR_PLAYER = previous; }
    ok('Wren can select held chats from stderr without exposing them in the resume package');
    const tools = createTools(db, account);
    const list = () => tools.get('spar_list_conversations').run({}).items.map(row => row.title);
    assert.deepEqual(list(), ['Sorrel']);
    db.prepare("INSERT INTO import_keys VALUES ('conversation', 'seed', ?)").run(empty.id);
    assert.deepEqual(list(), []);
    for (const id of [empty.id, 'absent']) {
      assert.throws(() => matchDetails(db, findMatch(db, id), -1, 0, true), { message: 'Unknown match.' });
    }
    ok('Sorrel empty local match keeps its title and imported match behaves like missing');
    const hidden = addProject(db, 'Indigo');
    db.prepare("INSERT INTO conversations VALUES ('hidden', ?, 'Larch', '2026', '2026')").run(hidden);
    const lookup = args => tools.get('spar_resume_context').run(args);
    for (const args of [{ chat: 'Larch' }, { chat: 'Cypress' }, { conversation: 'pine' }, { conversation: 'ash' }, { chat: 'absent' }]) {
      assert.throws(() => lookup(args), error => /2 held conversations/.test(error.message) && !/Indigo|Larch|Cypress/.test(error.message));
    }
    const state = name => tools.get('spar_' + name).run({ project: 'Oriole' });
    for (const name of ['get_working_state', 'get_checkpoint', 'get_project', 'list_conversations']) {
      assert.doesNotMatch(JSON.stringify(state(name)), /Indigo|Larch|Cypress/);
    }
    assert.throws(() => tools.get('spar_get_checkpoint').run({ project: 'Oriole', conversation: 'pine' }), /2 held conversations/);
    ok('Larch counts exclude Indigo and project readers omit held names');
    const memory = () => JSON.stringify(tools.get('spar_search_memory').run({ query: 'Plum' }));
    assert.doesNotMatch(memory(), /Larch|Cypress/);
    // Both SQLite wordings of an indexed lookup pass, and a table scan still fails in either.
    for (const word of ['', ' EXISTS']) {
      assert.match(planDetail({ detail: `SEARCH th${word} USING INDEX sqlite_autoindex_history_trust_1 (message_id=?)` }), /SEARCH th USING INDEX/);
      assert.match(planDetail({ detail: `SCAN th${word}` }), /SCAN (tm|ts|th)\b/);
      assert.doesNotMatch(planDetail({ detail: `SCAN th${word}` }), /SEARCH th USING INDEX/);
    }
    const plan = [];
    const explained = new Set();
    const prepare = db.prepare.bind(db);
    db.prepare = sql => {
      // The list dates one chat at a time and then reads the rows of the page.
      const wanted = / AS (updated_at|match_json) FROM conversations c .*WHERE c\.id = \?/s.exec(sql);
      if (wanted) {
        explained.add(wanted[1]);
        plan.push(...prepare('EXPLAIN QUERY PLAN ' + sql).all(account.id, 'pine', account.id).map(planDetail));
      }
      return prepare(sql);
    };
    try { tools.get('spar_list_conversations').run({}); } finally { delete db.prepare; }
    assert.deepEqual([...explained].sort(), ['match_json', 'updated_at']);
    assert.match(plan.join(' '), /SEARCH ts USING COVERING INDEX segments_by_conversation/);
    assert.match(plan.join(' '), /SEARCH tm USING (COVERING )?INDEX messages_segment_created/);
    assert.match(plan.join(' '), /SEARCH th USING INDEX/);
    assert.doesNotMatch(plan.join(' '), /SCAN (tm|ts|th)\b/);
    ok('Larch list plan ' + plan.join(', '));
    q.release(db, 'pine');
    db.exec("UPDATE messages SET content='Pear' WHERE id='oak'");
    assert.match(memory(), /Larch Sky.*Cypress/);
    assert.equal(lookup({ chat: 'Larch' }).title, 'Larch Sky');
    const remote = addAccount(db, 'remote', 'spar_client_' + 'a'.repeat(48));
    db.prepare("UPDATE conversation_segments SET provider_account_id=?, native_title='Gemini' WHERE id='ash'").run(remote);
    assert.doesNotMatch(memory(), /Gemini|aaaaaaaa|Larch/);
    q.release(db, 'pine');
    assert.match(memory(), /Gemini .*aaaaaaaa/);
    ok('Larch memory evidence, native alias and mixed release');
    creationTimes(db, dir, account, project);
    ok('Larch creation follows message order for terminal players, both connectors and recall');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

function ownerReads(db, dir, account, project) {
  db.prepare("INSERT INTO conversations VALUES ('bay', ?, 'Larch Bay', '2027', '2027')").run(project);
  db.prepare("INSERT INTO conversation_segments VALUES ('reed','bay',?,'reed',NULL,NULL,'2027',NULL)").run(account.id);
  db.exec(`INSERT INTO messages VALUES ('dawn','reed',NULL,1,'user','Plum dawn',NULL,'2027',NULL,NULL);
    INSERT INTO messages VALUES ('dusk','reed',NULL,2,'assistant','Plum dusk',NULL,'2029',NULL,NULL);
    INSERT INTO history_trust VALUES ('dawn','export','released');
    UPDATE conversations SET updated_at='2030' WHERE id='pine'`);
  let notice;
  const read = (...args) => {
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, SPAR_HUB_DIR: dir };
    const result = require('node:child_process').spawnSync(process.execPath,
      [...process.execArgv.filter(flag => flag === '--experimental-sqlite'), path.resolve(__dirname, '../bin/spar.js'), ...args],
      { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    notice = result.stderr;
    return JSON.parse(result.stdout);
  };
  const history = (...args) => read('history', ...args);
  const resume = (...args) => history('resume', ...args);
  // Recorded these projections by running the commands above in a git archive of edccd29d.
  // Cleared pine's grants there explicitly to reproduce the current title revocation.
  assert.deepEqual(history('matches').map(row => row.task), ['Sorrel']);
  assert.equal(history('match', 'sorrel').task, 'Sorrel');
  assert.deepEqual(history('search', 'Plum', '--as', 'Wren').map(row => [row.message_id, row.created_at, row.native_title]),
    [['ash', '2026', 'Cypress'], ['oak', '2026', 'Juniper'], ['dusk', '2029', null], ['dawn', '2027', null]]);
  const expected = [['bay', 'Larch Bay', '2027']];
  const choices = result => result.candidates.map(c => [c.conversation_id, c.title, c.last_message_date]);
  const result = resume('Larch');
  assert.deepEqual(choices(result), expected);
  assert.equal(result.held_count, 1);
  assert.doesNotMatch(JSON.stringify(result), /pine|Larch Sky|2026|2029/);
  assert.match(notice, /Larch Sky.*pine.*2026/);
  const held = JSON.parse(notice.match(/Held chat (.+)/)[1]);
  assert.deepEqual(choices(require('../lib/hub/continuity').resumeContext(db, null, { owner: true, chat: 'Larch' })), expected);
  for (const select of [() => resume('--conversation', held.conversation_id), () => resume('Larch Sky'), () => read('resume', '--as', 'Wren', '--project', 'Oriole')]) {
    const selected = select();
    assert.match(notice, /Larch Sky.*pine.*history show.*history release/);
    assert.equal(selected.conversation_id, null);
    assert.doesNotMatch(JSON.stringify(selected), /pine|Larch Sky/);
    assert.deepEqual(selected.reference_material.messages, []);
    assert.doesNotMatch(JSON.stringify(selected.reference_material), /"ash"/);
    assert.equal(selected.release_command, undefined);
  }
  const mixed = resume('--conversation', 'bay');
  assert.equal(mixed.conversation_id, 'bay');
  assert.deepEqual(mixed.reference_material.messages.map(m => m.content), ['Plum dawn']);
  db.exec("DELETE FROM messages WHERE segment_id='reed'; DELETE FROM conversation_segments WHERE id='reed'; DELETE FROM conversations WHERE id='bay'");
}

function creationTimes(db, dir, account, project) {
  db.exec(`DELETE FROM import_keys WHERE local_id='sorrel';
    UPDATE conversations SET created_at='10:00' WHERE id IN ('pine','sorrel');
    UPDATE messages SET created_at=CASE id WHEN 'ash' THEN '10:05' ELSE '10:10' END WHERE segment_id IN ('ash','oak');
    INSERT INTO messages VALUES ('elm','oak',NULL,2,'user','Elm',NULL,'10:01',NULL,NULL)`);
  q.release(db, 'pine');
  const previous = process.env.SPAR_PLAYER;
  const recall = require('../lib/hub/store').openHubReadOnly(dir);
  try {
    delete process.env.SPAR_PLAYER;
    const readers = {
      local: createTools(db, account, { local: true, connector: {} }),
      remote: createTools(db, account, { remote: true, connector: {} }),
      recall: require('../lib/hub/recall').pinRecall(recall, account, project).tools
    };
    process.env.SPAR_PLAYER = '1';
    readers.terminal = createTools(db, account);
    delete process.env.SPAR_PLAYER;
    for (const state of ['released', 'mixed', 'held']) {
      if (state === 'mixed') db.exec("DELETE FROM history_trust WHERE message_id='ash'");
      if (state === 'held') db.exec("DELETE FROM history_trust WHERE message_id IN ('oak','elm')");
      for (const [name, tools] of Object.entries(readers)) {
        const rows = tools.get('spar_list_conversations').run({}).items;
        const chat = rows.find(row => row.id === 'pine');
        assert.equal(rows.find(row => row.id === 'sorrel').created_at, null);
        if (state === 'held') assert.equal(chat, undefined);
        else assert.equal(chat.created_at, state === 'released' ? '10:00' : '10:10', name);
      }
      assert.equal(db.prepare("SELECT created_at FROM conversations WHERE id='pine'").get().created_at, '10:00');
    }
  } finally {
    recall.close();
    if (previous === undefined) delete process.env.SPAR_PLAYER;
    else process.env.SPAR_PLAYER = previous;
  }
}
