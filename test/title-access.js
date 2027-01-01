'use strict';

const assert = require('node:assert/strict');
const { openHub, addProject, addAccount, grant } = require('../lib/hub/store');
const { createTools } = require('../lib/hub/mcp-tools');
const { startMatch, saveMatch, findMatch, matchDetails } = require('../lib/hub/matches');
const q = require('../lib/hub/quarantine');

function denial(call) {
  try { call(); } catch (error) { return [error.message, error.code, error.expose]; }
  assert.fail('Expected denial');
}

function readerFields(db, account, project, ok) {
  const readers = [false, true].map(remote => createTools(db, account, { local: !remote, remote }));
  const chat = { conversation: 'fir' };
  db.prepare("INSERT INTO conversations VALUES ('fir',?,'Silver fir','2001','2030')").run(project);
  const segment = db.prepare("INSERT INTO conversation_segments VALUES (?,'fir',?,?,NULL,NULL,?,NULL)");
  segment.run('zinc', account.id, 'zinc', '2001');
  const continuity = require('../lib/hub/continuity');
  continuity.setCrossAccountResume(db, account.id, true);
  segment.run('amber', addAccount(db, 'codex', 'Sandpiper'), 'amber', '2010');
  db.prepare("INSERT INTO conversations VALUES ('pine',?,'Silver pine','2009','2009')").run(project);
  db.prepare("INSERT INTO conversation_segments VALUES ('pine','pine',?,'pine',NULL,NULL,'2009',NULL)").run(account.id);
  db.exec("INSERT INTO messages VALUES ('pine','pine',NULL,0,'user','Pine',NULL,'2009',NULL,NULL);" +
    "INSERT INTO history_trust VALUES ('pine','export','released')");
  db.exec(`INSERT INTO messages VALUES
    ('seed','zinc',NULL,0,'user','Seed',NULL,'2001',NULL,NULL),
    ('cone','zinc',NULL,1,'user','Cone',NULL,'2030',NULL,NULL),
    ('twig','amber',NULL,0,'user','Twig',NULL,'2010',NULL,NULL),
    ('bark','amber',NULL,1,'user','Bark',NULL,'2030',NULL,NULL);
    INSERT INTO history_trust VALUES ('cone','export','released'),('twig','export','released'),('bark','export','released')`);
  for (const tools of readers) {
    const read = name => tools.get('spar_' + name).run(chat);
    assert.deepEqual([
      read('get_conversation').segments.map(s => [s.id, s.created_at]),
      read('get_messages').items.map(m => m.content),
      read('resume_context').reference_material.messages.map(m => m.content)
    ], [[['amber', '2010'], ['zinc', '2030']], ['Twig', 'Bark', 'Cone'], ['Twig', 'Bark', 'Cone']]);
  }
  const choice = readers[0].get('spar_resume_context').run({ chat: 'Silver' });
  assert.equal(choice.candidates.find(row => row.conversation_id === 'fir').account_label, account.label);
  const stored = continuity.resumeContext(db, null, { owner: true, chat: 'Silver' });
  assert.equal(stored.candidates.find(row => row.conversation_id === 'fir').account_label, 'Sandpiper');
  db.exec("DELETE FROM history_trust WHERE message_id='twig'");
  assert.deepEqual(readers[0].get('spar_get_conversation').run(chat).segments.map(s => s.id), ['amber', 'zinc']);
  assert.deepEqual(readers[0].get('spar_get_messages').run(chat).items.map(m => m.content), ['Bark', 'Cone']);
  continuity.setCrossAccountResume(db, account.id, false);
  require('../lib/hub/owner').deleteConversation(db, 'pine');
  require('../lib/hub/owner').deleteConversation(db, 'fir');
  ok('Fir segments use the first readable date for display, paging and tied resume messages');

  const record = startMatch({ players: ['claude'], files: [], models: {}, efforts: {} }, 'Hazelwood', false);
  const { id } = record;
  const start = '2026-01-01T00:00:00.000Z';
  const prompt = '2026-01-01T00:00:03.000Z';
  const end = '2026-01-01T00:00:09.000Z';
  Object.assign(record, { connector_project: project, status: 'finished', started_at: start, ended_at: end, updated_at: end,
    duration_ms: 9000, last_output_at: end, result: { sequence: 2 }, warnings: ['Fog'], notices: ['Fog'],
    usage: 12, recall: {}, git: {}, artifact: {}, exit_code: 1, extra: 'Fog',
    outcome: { ended_reason: 'limit', score: { left: 2 }, completed_turns: 2, stood: true, refused: true, stopped: true } });
  Object.assign(record.players[0], { requested_model: 'Cypress', reported_model: 'Cypress' });
  record.turns = ['Ashwood', 'Elmwood'].map((reply, i) => ({ sequence: i + 1, side: 'left', attempts: [{
    prompt: i ? 'Redwood' : 'Juniper', reply, started_at: i ? prompt : start, ended_at: i ? end : start,
    provider: { model: i ? 'Cypress' : null }
  }] }));
  saveMatch(db, record);
  const details = player => matchDetails(db, findMatch(db, id), -1, 0, player);
  const owner = details(false);
  const { writer, revision, ...storedHeader } = JSON.parse(findMatch(db, id).raw_json);
  for (const [key, value] of Object.entries(storedHeader)) assert.deepEqual(owner[key], value, key);
  const read = tools => tools.get('spar_get_conversation').run({ conversation: id }).match;
  const { host, artifacts, ...full } = structuredClone(owner);
  assert.deepEqual(read(readers[0]), owner);
  for (const entry of [...full.players, ...full.turns.flatMap(turn => turn.attempts)]) {
    delete entry.cli_path;
    delete entry.cli_realpath;
    delete entry.config_dir;
  }
  assert.deepEqual(read(readers[1]), full);
  db.exec("DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE content='Elmwood')");
  const history = player => require('../lib/hub/continuity').showHistory(db, id, player);
  assert.equal(history(false).messages.find(m => m.content === 'Redwood').model, 'Cypress');
  assert.equal(details(false).duration_ms, 9000);
  assert.equal(details(false).outcome.score.left, 2);
  for (const synced of [false, true]) {
    if (synced) {
      db.prepare("UPDATE conversation_segments SET imported_from=NULL WHERE conversation_id=?").run(id);
      db.prepare("UPDATE matches SET raw_json=json_set(raw_json,'$.sync_origin','cedar') WHERE id=?").run(id);
      db.exec("INSERT OR REPLACE INTO history_trust SELECT id,'export','released' FROM messages WHERE content IN ('Juniper','Redwood','Ashwood')");
    }
    assert.equal(history(true).messages.find(m => m.content === 'Redwood').model, null);
    for (const tools of readers) {
      const messages = tools.get('spar_get_messages').run({ conversation: id });
      assert.equal(messages.items.find(m => m.content === 'Redwood').model, null);
      assert.equal(tools.get('spar_search_history').run({ query: 'Redwood' }).items[0].model, null);
      const header = tools.get('spar_list_conversations').run({}).items.find(row => row.id === id).match;
      for (const match of [details(true), read(tools), header]) {
        assert.deepEqual(match.outcome, { ended_reason: 'limit', completed_turns: 1 });
        assert.deepEqual(match.players, [{ side: 'left', id: 'claude', reported_model: null }]);
        assert.doesNotMatch(JSON.stringify(match), /Cypress|Fog|00:00:09/);
        assert.equal(match.started_at, start);
        for (const key of ['duration_ms','last_output_at','usage','result','notices','warnings','recall','git','host',
          'turn_limit','exit_code','files','artifact','extra','connector_project']) assert.ok(!(key in match), key);
        if (match !== header) assert.deepEqual([match.updated_at, match.ended_at, match.total], [prompt, prompt, 1]);
      }
    }
  }
  require('../lib/hub/owner').deleteConversation(db, id);
  ok('Hazelwood held replies lose cached fields locally and after sync while owner and full views keep them');
}

module.exports = async function access(ok) {
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'spar-rowan-'));
  const db = openHub(dir);
  const previous = { SPAR_PLAYER: process.env.SPAR_PLAYER, SPAR_HUB_DIR: process.env.SPAR_HUB_DIR };
  const cli = (...args) => {
    const lines = [];
    const code = require('../lib/hub/cli').runHub(args, line => lines.push(line));
    return [code, ...lines];
  };
  try {
    const project = addProject(db, 'Meadow');
    const account = { label: 'Swallow', id: addAccount(db, 'claude-desktop', 'Swallow') };
    grant(db, account.id, project);
    readerFields(db, account, project, ok);
    const record = startMatch({ players: ['claude'], files: [], efforts: {}, models: {} }, 'Rowan', false);
    record.connector_project = project;
    record.status = 'finished';
    for (const reply of ['Acorn', 'Birch']) {
      record.turns.push({ side: 'left', sequence: record.turns.length + 1, attempts: [{
        prompt: 'Tree', reply, started_at: record.started_at, ended_at: record.started_at
      }] });
    }
    record.turns.push({ side: 'left', sequence: 3, attempts: [{
      prompt: 'Cedar', reply: 'Oak', started_at: '2000-01-01', ended_at: '2099-01-01'
    }] });
    saveMatch(db, record);
    require('../lib/hub/artifacts').saveArtifacts(db, record, [
      { path: '/Clove.txt', name: 'Clove.txt', sha256: 'clove', text: 'Clove' },
      { path: '/Spruce.txt', name: 'Spruce.txt', sha256: 'spruce', text: 'Spruce' }
    ]);
    db.exec("UPDATE attachments SET name='Pine.txt' WHERE name='Spruce.txt'");
    const id = record.id;
    const segment = db.prepare('SELECT id, native_id FROM conversation_segments WHERE conversation_id=?').get(id);
    const detail = (key, limit) => matchDetails(db, findMatch(db, key, false), limit, 0, true);
    db.exec("UPDATE messages SET content='Maple' WHERE content='Birch'");
    db.exec("UPDATE messages SET content='Hidden', model='Holly' WHERE content='Cedar'");
    process.env.SPAR_PLAYER = '1';
    process.env.SPAR_HUB_DIR = dir;
    assert.match(cli('history', 'matches')[1], /Rowan/);
    assert.match(cli('history', 'match', id)[1], /Acorn/);
    assert.doesNotMatch(cli('history', 'matches')[1], /Holly/);
    db.exec(`UPDATE matches SET raw_json=json_set(raw_json,'$.players[0].reported_model','Holly','$.outcome.completed_turns',3)`);
    const mixed = detail(id, 10);
    const checkTurns = match => {
      assert.deepEqual(match.turns.map(t => [t.sequence, t.attempts[0].reply, t.attempts[0].started_at]),
        [[1, 'Acorn', record.started_at], [2, 'Oak', '2099-01-01']]);
      assert.equal(match.total, 2);
      assert.equal(match.outcome.completed_turns, 2);
      assert.doesNotMatch(JSON.stringify(match), /Holly/);
    };
    checkTurns(mixed);
    assert.doesNotMatch(cli('history', 'matches')[1], /Holly/);
    assert.equal(JSON.parse(cli('history', 'matches')[1])[0].outcome.completed_turns, 2);
    const shown = require('../lib/hub/continuity').showHistory(db, id, true);
    assert.equal(shown.messages.find(m => m.content === 'Oak').position, 3);
    assert.deepEqual(mixed.artifacts.map(file => file.name), ['Clove.txt']);
    assert.doesNotMatch(JSON.stringify(mixed), /Spruce|Pine/);
    assert.equal(mixed.task, 'Rowan');
    assert.equal(mixed.trust, 'quarantined');
    assert.doesNotMatch(JSON.stringify(mixed), /Birch|Maple/);
    db.exec("SAVEPOINT choices; UPDATE messages SET created_at='2100-01-01' WHERE content='Maple'");
    db.prepare("INSERT INTO conversations VALUES ('grove',?,'Rowan Grove','2026','2026')").run(project);
    db.exec("INSERT INTO conversation_segments VALUES ('elm','grove',(SELECT provider_account_id FROM conversation_segments LIMIT 1),'grove',NULL,NULL,'2026',NULL)");
    db.exec("INSERT INTO messages VALUES ('leaf','elm',NULL,0,'user','Leaf',NULL,'2026',NULL,NULL)");
    db.exec("INSERT INTO history_trust VALUES ('leaf','export','released')");
    const choices = require('../lib/hub/continuity').resumeContext(db, null, { owner: true, chat: 'Row' });
    assert.equal(choices.candidates.find(c => c.conversation_id === id).last_message_date, '2099-01-01');
    db.exec('ROLLBACK TO choices; RELEASE choices');
    db.exec("UPDATE matches SET raw_json=json_set(raw_json,'$.sync_origin','other')");
    const runs = require('../lib/hub/runs');
    runs.initialize(db);
    for (const scope of [runs.historyScope, runs.runScope]) {
      db.prepare('INSERT INTO connector_permissions VALUES (?,?,?)').run(account.id, project, scope);
    }
    const readers = [false, true].map(remote => createTools(db, account, { connector: {}, local: !remote, remote, runAccess: remote ? 'remote' : 'local' }));
    const continuity = require('../lib/hub/continuity');
    continuity.setCrossAccountResume(db, account.id, true);
    db.exec(`UPDATE conversations SET updated_at='2102';
      UPDATE messages SET created_at='2102' WHERE content='Maple';
      INSERT INTO conversations SELECT 'alder',project_id,'Alder','2020','2101' FROM conversations;
      INSERT INTO matches SELECT 'alder',mode,json_set(raw_json,'$.id','alder','$.task','Alder') FROM matches;
      INSERT INTO conversation_segments SELECT 'alder','alder',provider_account_id,'alder',NULL,NULL,'2020',NULL
        FROM conversation_segments LIMIT 1;
      INSERT INTO messages VALUES ('seed','alder',NULL,0,'user','Seed',NULL,'2101',NULL,NULL);
      INSERT INTO history_trust VALUES ('seed','export','released')`);
    const savedLeaf = continuity.createCheckpoint(db, account.id, { project, objective: 'Leaf' });
    db.prepare("INSERT INTO import_keys VALUES ('checkpoint','leaf',?)").run(savedLeaf);
    assert.equal(q.release(db, savedLeaf).checkpoints, 1);
    const savedRoot = continuity.createCheckpoint(db, account.id, { project, objective: 'Root' });
    db.prepare("UPDATE checkpoints SET created_at='2200' WHERE id=?").run(savedRoot);
    db.prepare("INSERT INTO import_keys VALUES ('checkpoint','root',?)").run(savedRoot);
    for (const tools of readers) {
      assert.equal(tools.get('spar_get_checkpoint').run({ project }).objective, 'Leaf');
    }
    db.prepare("UPDATE checkpoints SET conversation_id='alder' WHERE id=?").run(savedRoot);
    for (const tools of readers) {
      assert.equal(tools.get('spar_resume_context').run({ project }).checkpoint.id, savedLeaf);
    }
    db.prepare('DELETE FROM checkpoints WHERE id IN (?,?)').run(savedLeaf, savedRoot);
    db.exec("DELETE FROM import_keys WHERE type='checkpoint' AND source_id IN ('root','leaf')");
    const pinnedDb = require('../lib/hub/store').openHubReadOnly(dir);
    try {
      const pinned = require('../lib/hub/recall').pinRecall(pinnedDb, account, project);
      const page = tools => tools.get('spar_list_conversations').run({ project }).items;
      for (const tools of [...readers, pinned.tools]) {
        assert.equal(tools.get('spar_list_conversations').run({ project, limit: 1 }).items[0].id, 'alder');
      }
      const match = page(pinned.tools).find(item => item.id === id).match;
      const actual = {
        turns: match.outcome.completed_turns, model: match.players[0].reported_model, source: match.source,
        held: continuity.resumeContext(pinnedDb, account.id, { conversation: id }).held_messages,
        recall: page(pinned.tools)[0].id,
        matches: require('../lib/hub/matches').listMatches(db, true)[0].id,
        lists: readers.map(tools => page(tools)[0].id),
        runs: readers.map(tools => tools.get('spar_list_runs').run({ limit: 1 }).items[0].run_id),
        resume: readers.map(tools => tools.get('spar_resume_context').run({ project }).conversation_id)
      };
      assert.deepEqual(actual, {
        turns: 2, model: null, source: 'spar-run', held: 2, recall: 'alder', matches: 'alder',
        lists: ['alder', 'alder'], runs: ['alder', 'alder'], resume: ['alder', 'alder']
      });
      assert.equal(JSON.parse(cli('history', 'matches')[1])[0].id, 'alder');
      delete process.env.SPAR_PLAYER;
      const ownerMatch = JSON.parse(cli('history', 'matches')[1])[0];
      assert.deepEqual([ownerMatch.id, ownerMatch.players[0].reported_model, ownerMatch.outcome.completed_turns], [id, 'Holly', 3]);
      assert.match(cli('history', 'show', id)[1], /Maple/);
      assert.equal(continuity.resumeContext(db, null, { owner: true, project }).conversation_id, id);
      assert.equal(require('../lib/hub/matches').listMatches(db, false)[0].id, id);
      process.env.SPAR_PLAYER = '1';
    } finally { pinnedDb.close(); }
    db.exec(`DELETE FROM messages WHERE id='seed';
      DELETE FROM conversation_segments WHERE id='alder';
      DELETE FROM matches WHERE id='alder';
      DELETE FROM conversations WHERE id='alder'`);
    continuity.setCrossAccountResume(db, account.id, false);
    ok('Rowan mixed recall and Alder readable activity across connector, phone, runs and owner');
    inventory(readers);
    for (const tools of readers) {
      assert.equal(tools.get('spar_create_checkpoint').inputSchema.properties.source_refs.description,
        'Players see only readable chat or message IDs from this project. Put paths and URLs in files and sentences in the checkpoint text.');
    }
    assert.match(cli('checkpoint', 'save', '--help')[1], /--source-refs.*chat or message IDs[\s\S]*--files/);
    ok('Every tool parameter is classified as a history selector or other input');
    const foreign = addAccount(db, 'claude-desktop', 'Finch');
    const run = require('node:crypto').randomUUID();
    db.prepare(`INSERT INTO connector_runs (id, account_id, project_id, plan, created, started)
      VALUES (?, ?, ?, '{}', '2026', '2026')`).run(run, foreign, project);
    const status = run_id => request(readers[0], 'get_run', { run_id });
    const denied = await status(run);
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /Run access denied/);
    assert.deepEqual(denied, await status(require('node:crypto').randomUUID()));
    ok('Finch run and unknown run give Swallow the same denial');
    await heldAccess(db, dir, project, account, foreign, id, cli);
    ok('Held sync rows, checkpoints, segment selectors, dates, doctor and owner handoffs respect reader access');
    checkTurns(detail(id, 10));
    assert.equal(detail(id, 1).next_offset, 1);
    for (const tools of readers) {
      const read = async (name, args) => {
        const response = await request(tools, name, args);
        assert(!response.isError, response.content[0].text);
        return JSON.parse(response.content[0].text);
      };
      assert.equal((await read('list_runs', {})).items[0].task, 'Rowan');
      const conversation = await read('get_conversation', { conversation: id });
      assert.equal(conversation.match.task, 'Rowan');
      checkTurns(conversation.match);
      assert.doesNotMatch(JSON.stringify(await read('list_conversations', {})), /Holly/);
      const messages = await read('get_messages', { conversation: id, offset: 3, limit: 1 });
      assert.equal(messages.items[0].position, 3);
      assert.equal(messages.items[0].content, 'Oak');
      const events = await read('get_run_events', { run_id: id, offset: 1 });
      assert.equal(events.total, 2);
      assert.equal(events.items[0].started_at, '2099-01-01');
      const status = await read('get_run', { run_id: id });
      assert.equal(status.cursor, 3);
      assert.equal(status.turns[1].seconds, 0);
      assert.equal(status.turns[1].chars, 3);
      const result = JSON.stringify(await read('get_run_result', { run_id: id }));
      assert.match(result, /Acorn/);
      assert.doesNotMatch(result, /Birch|Maple/);
    }
    ok('Rowan mixed local and synced details keep only released replies');
    continuity.setCrossAccountResume(db, account.id, true);
    delete process.env.SPAR_PLAYER;
    await privacy(db, project, id, account, ok);
    process.env.SPAR_PLAYER = '1';
    continuity.setCrossAccountResume(db, account.id, false);
    db.exec(`UPDATE conversation_segments SET current_leaf_native_id='hidden-leaf';
      UPDATE messages SET native_id='hidden-leaf' WHERE content='Hidden';
      UPDATE messages SET parent_native_id='hidden-leaf' WHERE content='Oak'`);
    q.release(db, id);
    db.exec("UPDATE messages SET content='Held' WHERE native_id='hidden-leaf'");
    for (const tools of readers) {
      for (const name of ['get_conversation', 'get_messages']) {
        const answer = await request(tools, name, { conversation: id });
        assert.match(answer.content[0].text, /Oak/);
        assert.doesNotMatch(answer.content[0].text, /hidden-leaf/);
      }
    }
    db.exec("UPDATE messages SET content=content || 'x'");
    db.exec("UPDATE conversation_segments SET native_title='Sequoia'");
    const alias = require('node:crypto').randomUUID();
    db.prepare("INSERT INTO sync_versions VALUES ('matches',?,?,1,'other',0,'other')")
      .run(require('../lib/hub/sync-data').matchIdentity(alias), id);
    assert.equal(findMatch(db, alias, false).id, id);
    const keys = { id, prefix: id.slice(0, 8), native: segment.native_id, alias, nativeTitle: 'Sequoia', title: 'Rowan', phrase: 'Row' };
    for (const limit of [...sizes, undefined]) {
      assert.deepEqual(denial(() => detail(id, limit)), denial(() => detail('absent', limit)));
    }
    const removal = denial(() => cli('account', 'remove', 'claude'))[0];
    assert.match(removal, /Nothing was removed/);
    assert.doesNotMatch(removal, /conversation_segments|messages|checkpoints/);
    const empty = addAccount(db, 'claude-desktop', 'Empty');
    assert.equal(denial(() => cli('account', 'remove', 'Empty'))[0], removal);
    assert.ok(db.prepare('SELECT 1 FROM provider_accounts WHERE id=?').get(empty));
    const answers = async () => {
      const errors = [];
      errors.push(cli('history', 'status'), cli('history', 'matches'));
      for (const tools of readers) errors.push(await toolMatrix(db, tools, keys, segment.id));
      return JSON.stringify(errors);
    };
    const before = await answers();
    const hidden = addProject(db, 'Frost');
    db.prepare("INSERT INTO conversations VALUES ('snow',?,'Sleet','2026','2026')").run(hidden);
    db.prepare("INSERT INTO conversation_segments VALUES ('ice','snow',?,'ice',NULL,NULL,'2026',NULL)").run(account.id);
    db.exec("INSERT INTO messages VALUES ('ice','ice',NULL,1,'user','Sleet',NULL,'2026',NULL,NULL)");
    assert.equal(await answers(), before);
    db.exec("UPDATE matches SET raw_json=json_remove(raw_json,'$.sync_origin')");
    terminalMatrix(dir, keys);
    delete process.env.SPAR_PLAYER;
    assert.match(denial(() => cli('history', 'resume', 'absent'))[0], /2 held conversations/);
    assert.match(cli('history', 'status').join(' '), /Messages held/);
    assert.throws(() => q.heldTitles(db), TypeError);
    ok('Rowan held and missing errors agree across paging, views and unreadable projects');
    await artifactRun(db, project, account, readers[1]);
    ok('Remote file matches keep live progress, raw turns and duration without the file');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

async function returnedEdit(db, project, account, clients, sync) {
  const saver = createTools(db, account, { local: true, connector: {} });
  const saved = await request(saver, 'save_conversation', { project, chat_id: 'sedge', title: 'Sedge grove',
    messages: [{ id: 'sedge', role: 'user', content: 'Sedge here' }] });
  assert(!saved.isError, saved.content[0].text);
  const conversation = JSON.parse(saved.content[0].text).conversation_id;
  const { id, segment_id } = db.prepare("SELECT id, segment_id FROM messages WHERE content='Sedge here'").get();
  for (const client of clients) {
    const original = await request(client, 'get_messages', { conversation });
    assert.match(original.content[0].text, /Sedge here/);
  }
  const local = { entity: 'messages', id, clock: 10 };
  const sent = sync.outgoing(db, local, 'here');
  db.prepare("DELETE FROM sync_outbox WHERE entity='messages' AND id=?").run(id);
  sync.recordLocal(db, [sent], [local], () => {});
  const batch = [{ ...sent, clock: 11, device: 'away', row: { ...sent.row, content: 'Sedge abroad' } }];
  const natural = new Map();
  sync.indexChanges(db, batch, natural);
  const apply = () => {
    db.exec('UPDATE sync_config SET applying=1');
    try { assert(sync.apply(db, 'here', batch, natural, () => {}, undefined, 10)); }
    finally { db.exec('UPDATE sync_config SET applying=0'); }
  };
  apply();
  assert.equal(db.prepare('SELECT content FROM messages WHERE id=?').get(id).content, 'Sedge here');
  assert.equal(db.prepare('SELECT capture_run FROM history_revision WHERE message_id=?').get(id).capture_run, 'app');
  async function visible(allowed) {
    for (const client of clients) {
      for (const name of ['list_conversations', 'get_conversation', 'get_messages', 'search_history', 'resume_context']) {
        const args = name === 'list_conversations' ? {} : name === 'search_history' ? { query: 'Sedge' } : { conversation };
        const result = await request(client, name, args);
        const text = result.content[0].text;
        assert.doesNotMatch(text, /Sedge abroad/, name);
        if (name === 'list_conversations' || name === 'search_history') {
          assert(!result.isError, text);
          assert.equal(text.includes(conversation), allowed, name);
        } else assert.equal(!result.isError, allowed, name);
        if (allowed && name === 'get_conversation') assert.equal(JSON.parse(text).id, conversation);
        if (allowed && name !== 'list_conversations' && name !== 'get_conversation') assert.match(text, /Sedge here/, name);
      }
    }
  }
  await visible(true);
  assert.equal(db.prepare("SELECT device FROM sync_versions WHERE entity='messages' AND id=?").get(id).device, 'away');
  assert.equal(JSON.parse((await request(clients[0], 'get_conversation', { conversation })).content[0].text).title, 'Sedge grove');
  db.prepare('UPDATE history_revision SET capture_run=NULL WHERE message_id=?').run(id);
  await visible(true);
  db.prepare("UPDATE sync_versions SET origin='lost' WHERE id=?").run(id);
  await visible(false);
  const appended = await request(saver, 'save_conversation', { project, chat_id: 'sedge',
    messages: [{ id: 'twig', role: 'user', content: 'Twig' }] });
  assert(!appended.isError);
  for (const client of clients) {
    const detail = await request(client, 'get_conversation', { conversation });
    assert.equal(JSON.parse(detail.content[0].text).title, 'Your saved chat (title held)');
    const messages = await request(client, 'get_messages', { conversation });
    assert.match(messages.content[0].text, /Twig/);
    assert.doesNotMatch(messages.content[0].text, /Sedge/);
  }
  db.prepare("DELETE FROM messages WHERE segment_id=? AND content='Twig'").run(segment_id);
  db.prepare("UPDATE sync_versions SET origin='here' WHERE id=?").run(id);
  assert.equal(q.release(db, conversation).released, 1);
  apply();
  assert.equal(q.preview(db, conversation).messages.size, 0);
  await visible(true);
  db.prepare('DELETE FROM messages WHERE id=?').run(id);
  db.prepare('DELETE FROM conversation_segments WHERE id=?').run(segment_id);
  db.prepare('DELETE FROM conversations WHERE id=?').run(conversation);
}

async function checkpointSources(db, dir, project, account, id, cli, clients, bud) {
  const continuity = require('../lib/hub/continuity');
  const { pinRecall, brief } = require('../lib/hub/recall');
  const other = addProject(db, 'Orchard');
  db.prepare("INSERT INTO conversations VALUES ('pear',?,'Pear','2025','2025')").run(other);
  db.prepare("INSERT INTO conversation_segments VALUES ('pear-s','pear',?,'PearNative',NULL,NULL,'2025',NULL)").run(account.id);
  db.exec(`INSERT INTO messages VALUES ('fruit','pear-s',NULL,0,'user','Fruit',NULL,'2025',NULL,NULL);
    INSERT INTO history_trust VALUES ('fruit','export','released');
    INSERT INTO messages VALUES ('iris.md','lily',NULL,3,'user','Iris',NULL,'2025',NULL,NULL)`);
  const message = db.prepare("SELECT id FROM messages WHERE content='Acorn'").get().id;
  const readable = [id, message];
  const text = ['notes/iris', 'notes\\iris', 'iris.md', 'https://iris.example', 'Garden notes'];
  const recall = require('../lib/hub/store').openHubReadOnly(dir);
  const resume = () => cli('resume', '--as', 'Swallow', '--project', 'Meadow');
  try {
    const pinned = pinRecall(recall, account, project);
    let baseline;
    for (const guess of ['fern', bud, 'pear', 'reed', 'quince']) {
      const refs = [...readable, ...text, guess];
      const key = continuity.createCheckpoint(db, account.id, { project, objective: 'Dahlia', source_refs: refs });
      const time = db.prepare('SELECT created_at FROM checkpoints WHERE id=?').get(key).created_at;
      process.env.SPAR_PLAYER = '1';
      const terminal = resume();
      delete process.env.SPAR_PLAYER;
      const replies = [terminal];
      for (const tools of [...clients, pinned.tools]) {
        const result = await request(tools, 'get_checkpoint', { project });
        assert(!result.isError, result.content[0].text);
        replies.push(result);
      }
      const run = brief(db, { id: project, name: 'Meadow' }, account.id, 'Leaf', null, { connector: true });
      assert.equal(run.items.checkpoint_id, key);
      assert.match(run.body, /Dahlia/);
      replies.push(run);
      const bytes = JSON.stringify(replies).replaceAll(key, 'KEY').replaceAll(time, 'TIME');
      baseline ??= bytes;
      assert.equal(bytes, baseline, guess);

      assert.equal(terminal[0], 0);
      const context = JSON.parse(terminal[1]);
      assert.equal(context.checkpoint.id, key);
      assert.equal(context.checkpoint.objective, 'Dahlia');
      assert.deepEqual(context.source_refs, readable);
      for (const reply of replies.slice(1, -1)) {
        const row = JSON.parse(reply.content[0].text);
        assert.equal(row.id, key);
        assert.equal(row.objective, 'Dahlia');
        assert.deepEqual(row.source_refs, readable);
      }
      db.prepare('DELETE FROM checkpoints WHERE id=?').run(key);
    }
  } finally {
    recall.close();
    db.exec("DELETE FROM messages WHERE id IN ('iris.md','fruit'); DELETE FROM conversation_segments WHERE id='pear-s'; DELETE FROM conversations WHERE id='pear'");
    db.prepare('DELETE FROM projects WHERE id=?').run(other);
  }
}

async function heldAccess(db, dir, project, account, foreign, id, cli) {
  const original = db.prepare('SELECT created_at, updated_at FROM conversations WHERE id=?').get(id);
  delete process.env.SPAR_PLAYER;
  const continuity = require('../lib/hub/continuity');
  const sync = require('../lib/hub/sync-data');
  const clients = [false, true].map(remote => createTools(db, account, { remote, local: !remote }));
  const failures = [];
  const check = (name, condition) => { if (!condition) failures.push(name); };
  db.prepare("INSERT INTO conversations VALUES ('fern',?,'Fern grove','2024','2098')").run(project);
  db.prepare("INSERT INTO conversation_segments VALUES ('fern-s','fern',?,'FernNative',NULL,'spar-app','2024',NULL)").run(account.id);
  // An app save makes this row together with the segment.
  db.prepare("INSERT INTO saved_by VALUES ('fern-s',?)").run(account.id);
  db.exec("INSERT INTO sync_config(singleton,enabled,device,folder,group_id) VALUES(1,1,'here','','nest')");
  const change = { entity: 'messages', identity: 'frond', clock: 2, device: 'away', origin: 'away',
    row: { segment_id: 'fern-key', native_id: 'bud', position: 0, role: 'user', content: 'FernLeaf',
      model: null, created_at: '2098', parent_native_id: null } };
  const natural = new Map([['conversation_segments', new Map([['fern-key', 'fern-s']])]]);
  let notice;
  const empty = continuity.resumeContext(db, null, { owner: true, conversation: 'fern', ownerNotice: line => { notice = line; } });
  check('B3 empty selection', /Fern grove/.test(notice) && empty.conversation_id === null);
  assert(sync.apply(db, 'here', [change], natural, () => {}, undefined, 10));
  check('B1 sync mark', db.prepare("SELECT capture_run FROM history_revision JOIN messages ON messages.id=message_id WHERE content='FernLeaf'").get().capture_run === 'sync');
  db.prepare("INSERT INTO conversation_segments VALUES ('lily',?,?,'LilyNative','LilyTitle',NULL,'1901',NULL)").run(id, foreign);
  db.exec("INSERT INTO messages VALUES ('pond','lily',NULL,0,'user','Pond',NULL,'2111',NULL,NULL)");
  db.prepare("UPDATE conversations SET updated_at='2111' WHERE id=?").run(id);
  db.exec("INSERT INTO messages VALUES ('brook','lily',NULL,2,'user','Brook',NULL,'1901',NULL,NULL)");
  db.prepare("UPDATE conversations SET created_at='1901' WHERE id=?").run(id);
  const first = db.prepare(`SELECT m.created_at d FROM messages m JOIN conversation_segments s ON m.segment_id=s.id
    WHERE s.conversation_id=? AND ${q.released} ORDER BY s.created_at, s.rowid, m.position, m.rowid LIMIT 1`).get(id).d;
  assert(first && first > '1901');
  const saved = continuity.createCheckpoint(db, account.id, { project, conversation: 'fern', objective: 'Marigold' });
  const doctor = player => {
    const result = require('node:child_process').spawnSync(process.execPath, ['bin/spar.js', 'doctor'], {
      encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir, SPAR_PLAYER: player, NO_COLOR: '1', PATH: require('node:path').dirname(process.execPath) }
    });
    assert.match(result.stderr, /spar is running\./);
    return result.stdout + result.stderr;
  };
  assert.match(doctor(''), /Messages held/);
  check('B5 doctor', !doctor('1').includes('Messages held'));
  const notices = [];
  const choices = continuity.resumeContext(db, null, { owner: true, chat: 'r', ownerNotice: line => notices.push(line) });
  check('held choices', choices.held_count === 1 && choices.candidates.some(c => c.conversation_id === id) &&
    !/fern|2098|2111/i.test(JSON.stringify(choices)) && notices.some(line => line.includes('Fern grove') && line.includes('fern') && line.includes('2098')));
  const handoff = () => continuity.resumeContext(db, null, { owner: true, conversation: 'fern' });
  const partial = continuity.resumeContext(db, null, { owner: true, conversation: id });
  check('B3 source', partial.source === 'spar-run');
  check('B3 package', !/fern|Fern/.test(JSON.stringify(handoff())));
  db.exec(`INSERT INTO messages VALUES ('moss','lily',NULL,1,'user','Moss',NULL,'2101',NULL,NULL);
    INSERT INTO history_trust VALUES ('moss','export','released')`);
  sync.markLocalMessage(db, 'moss');
  const recall = require('../lib/hub/store').openHubReadOnly(dir);
  try {
    const pinned = require('../lib/hub/recall').pinRecall(recall, account, project);
    check('first readable recall', recall.prepare('SELECT created_at FROM conversations WHERE id=?').get(id).created_at === first);
    check('B4 recall', recall.prepare('SELECT updated_at FROM conversations WHERE id=?').get(id).updated_at === '2099-01-01');
    const page = pinned.tools.get('spar_list_conversations').run({});
    check('B4 recall list', page.items.find(row => row.id === id).updated_at === '2099-01-01');
  } finally { recall.close(); }
  db.exec("DELETE FROM messages WHERE id='moss'");
  const localRead = () => db.prepare(`SELECT 1 FROM messages m JOIN conversation_segments s ON s.id=m.segment_id
    WHERE m.id='reed' AND ${q.readableMessage}`).get(account.id);
  db.exec("INSERT INTO messages VALUES ('reed','fern-s',NULL,1,'user','Reed',NULL,'2025',NULL,NULL)");
  assert(localRead());
  const own = continuity.createCheckpoint(db, account.id, { project, objective: 'Reed', source_refs: ['fern', 'reed'] });
  assert.deepEqual(continuity.latestCheckpoint(db, account.id, { project }).source_refs, ['fern', 'reed']);
  db.prepare('DELETE FROM checkpoints WHERE id=?').run(own);
  db.exec(`INSERT INTO sync_versions VALUES ('messages','reed-key','reed',1,'here',0,'here');
    UPDATE sync_versions SET device='away',clock=2 WHERE identity='reed-key';
    UPDATE history_revision SET capture_run=NULL WHERE message_id='reed'`);
  check('legacy returned edit', localRead());
  db.exec("DELETE FROM messages WHERE id='reed'; DELETE FROM sync_versions WHERE identity='reed-key'");
  const bud = db.prepare("SELECT id FROM messages WHERE content='FernLeaf'").get().id;
  await returnedEdit(db, project, account, clients, sync);
  await checkpointSources(db, dir, project, account, id, cli, clients, bud);
  const kept = [id];
  const stored = [...kept, 'fern', 'pond', bud, 'reed', 'invented-source', 'notes/iris.md', 'https://iris.example', 'Garden notes'];
  const mixed = continuity.createCheckpoint(db, account.id, { project, conversation: 'fern',
    objective: 'Iris', facts: ['Lilac'], next_actions: ['Plant'], source_refs: stored });
  for (const client of clients) {
    for (const name of ['get_checkpoint', 'get_working_state']) {
      const result = await request(client, name, { project });
      assert(!result.isError);
      const value = JSON.parse(result.content[0].text);
      const row = value.checkpoint ?? value;
      assert.equal(row.id, mixed);
      check(name + ' references', JSON.stringify(row.source_refs) === JSON.stringify(kept));
      check(name + ' text', !/fern|pond/i.test(JSON.stringify(value)) && row.objective === 'Iris' && row.facts[0] === 'Lilac' && row.next_actions[0] === 'Plant');
    }
  }
  const terminal = (...args) => {
    const result = require('node:child_process').spawnSync(process.execPath, ['bin/spar.js', ...args], {
      encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir, SPAR_HUB_DIR: dir }
    });
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  for (const args of [['resume', '--as', 'Swallow', '--project', 'Meadow'], ['history', 'resume']]) {
    const { stdout, stderr } = terminal(...args, '--conversation', 'fern');
    const context = JSON.parse(stdout);
    assert.equal(context.checkpoint.id, mixed);
    assert.deepEqual(context.source_refs, kept);
    for (const ref of stored.slice(1)) {
      assert(!stdout.includes(ref), ref);
      assert(stderr.includes(ref), ref);
    }
  }
  assert.deepEqual(handoff().source_refs, kept);
  assert.deepEqual(JSON.parse(terminal('history', 'show', mixed).stdout).checkpoint.source_refs, stored);
  db.prepare('UPDATE checkpoints SET conversation_id=NULL WHERE id=?').run(mixed);
  const brief = require('../lib/hub/recall').brief(db, { id: project, name: 'Meadow' }, account.id, 'Leaf', null, { connector: true });
  assert.match(brief.body, /Iris/);
  assert.doesNotMatch(brief.body, /FernLeaf|Fern grove|Pond/);
  db.prepare('DELETE FROM checkpoints WHERE id=?').run(mixed);
  const solo = continuity.createCheckpoint(db, account.id, { project, objective: 'Juniper', decisions: ['Cypress'] });
  db.prepare("INSERT INTO sync_versions VALUES ('checkpoints','sprig',?,1,'away',0,'away')").run(solo);
  let ownerText = '';
  const packageOnly = continuity.resumeContext(db, account.id, { project, ownerCommands: true, ownerNotice: line => { ownerText += line; } });
  check('owner terminal', /Juniper/.test(ownerText) && /Cypress/.test(ownerText) && ownerText.includes(solo));
  assert(ownerText.includes('spar history release "--checkpoint=' + solo + '"'));
  assert(!JSON.stringify(packageOnly).includes('Juniper'));
  // A held project checkpoint cannot displace a readable chat checkpoint.
  for (const client of clients) {
    assert.equal(client.get('spar_get_checkpoint').run({ project }).id, saved);
  }
  db.prepare("INSERT INTO import_keys VALUES ('checkpoint','marigold',?)").run(saved);
  const inspectSolo = JSON.stringify(cli('history', 'show', solo));
  check('project inspection', /held/.test(inspectSolo) && /Juniper/.test(inspectSolo) && /Cypress/.test(inspectSolo));
  for (const client of clients) {
    const result = await request(client, 'get_checkpoint', { project });
    assert(!result.isError);
    assert.deepEqual(JSON.parse(result.content[0].text), { held: true, conversation_id: null });
  }
  db.exec("DELETE FROM import_keys WHERE type='checkpoint' AND source_id='marigold'");
  const before = q.preview(db, solo);
  check('project preview', before.checkpoints.has(solo));
  db.prepare("UPDATE checkpoints SET objective='Aspen' WHERE id=?").run(solo);
  assert.equal(q.release(db, solo, null, before).changed, 1);
  assert(continuity.readCheckpoint(db, project, null).held);
  check('project approval', q.preview(db, solo).exists && q.release(db, solo).checkpoints === 1 &&
    continuity.readCheckpoint(db, project, null).objective === 'Aspen');
  db.prepare('DELETE FROM checkpoints WHERE id=?').run(solo);
  db.exec("DELETE FROM sync_versions WHERE identity='sprig'");
  for (const client of clients) {
    const read = async (name, args) => {
      const result = await request(client, name, args);
      assert(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const detail = await read('get_conversation', { conversation: id });
    check('B2 segment source', detail.match.source === 'spar-run');
    check('B2 segments', detail.total === 1 && !JSON.stringify(detail).includes('Lily'));
    for (const args of [{}, { conversation: id }]) {
      const probe = segment => request(client, 'get_messages', { ...args, segment });
      const missing = await probe('absent');
      assert(missing.isError);
      check('B2 selector', JSON.stringify(await probe('lily')) === JSON.stringify(missing));
    }
    const list = (await read('list_conversations', {})).items;
    check('B4 dates', [detail, list.find(row => row.id === id)].every(row => row.created_at === first && row.updated_at === '2099-01-01'));
    check('B1 incoming', !list.some(row => row.id === 'fern'));
    db.exec("UPDATE history_revision SET capture_run=NULL WHERE message_id IN (SELECT id FROM messages WHERE segment_id='fern-s')");
    check('B1 legacy', (await request(client, 'get_messages', { conversation: 'fern' })).isError);
    const checkpoint = () => read('get_checkpoint', { project });
    const local = await checkpoint();
    assert.equal(local.objective, 'Marigold');
    check('B6 link', local.conversation_id === null);
    check('B6 working link', (await read('get_working_state', { project })).checkpoint.conversation_id === null);
    db.prepare("INSERT INTO sync_versions VALUES ('checkpoints','petal',?,1,'away',0,'away')").run(saved);
    for (const value of [await checkpoint(), await read('get_working_state', { project }), handoff()]) {
      check('B6 text', !JSON.stringify(value).includes('Marigold') && /held/i.test(JSON.stringify(value)));
    }
    if (client.get('spar_get_checkpoint').inputSchema.properties.history) {
      const history = await read('get_checkpoint', { project, history: true });
      check('B6 history', history.items[0].held === true);
    }
    db.exec("UPDATE sync_versions SET origin='here' WHERE entity='checkpoints'");
    check('B6 sync edit', (await checkpoint()).held === true);
    db.exec("DELETE FROM sync_versions WHERE entity='checkpoints'");
  }
  db.prepare("INSERT INTO import_keys VALUES ('checkpoint','blossom',?)").run(saved);
  check('B6 import', handoff().checkpoint?.held === true);
  const inspect = () => JSON.stringify(cli('history', 'show', 'fern'));
  check('B6 owner inspection', inspect().includes('Marigold'));
  const preview = q.preview(db, 'fern');
  db.prepare("UPDATE checkpoints SET objective='Marigold petals' WHERE id=?").run(saved);
  q.release(db, 'fern', null, preview);
  check('B6 changed during confirmation', handoff().checkpoint.held === true);
  q.release(db, 'fern');
  assert.equal(handoff().checkpoint.objective, 'Marigold petals');
  db.prepare("UPDATE checkpoints SET objective='Tulip' WHERE id=?").run(saved);
  check('B6 changed', handoff().checkpoint?.held === true);
  process.env.SPAR_PLAYER = '1';
  assert.doesNotMatch(inspect(), /Tulip/);
  delete process.env.SPAR_PLAYER;
  assert.equal(handoff().title, 'Fern grove');
  assert.match(JSON.stringify(handoff()), /FernLeaf/);
  const phone = { id: addAccount(db, 'remote', 'Gannet'), label: 'Gannet' };
  const chats = require('../lib/hub/store').chatsId;
  addProject(db, 'Chats', '', '2026', '2026', chats);
  grant(db, phone.id, chats);
  db.prepare("UPDATE conversations SET project_id=? WHERE id='fern'").run(chats);
  db.prepare("UPDATE checkpoints SET project_id=? WHERE id=?").run(chats, saved);
  db.exec("DELETE FROM import_keys WHERE type='checkpoint' AND source_id='blossom'");
  const privateTools = createTools(db, phone, { remote: true });
  const state = await request(privateTools, 'get_working_state', { project: chats });
  check('B6 scoped link', state.isError === true && /Access denied/.test(state.content[0].text) &&
    !state.content[0].text.includes('fern'));
  db.prepare('DELETE FROM checkpoints WHERE id=?').run(saved);
  db.prepare('DELETE FROM access_grants WHERE project_id=?').run(chats);
  db.prepare('DELETE FROM provider_accounts WHERE id=?').run(phone.id);
  db.exec(`DELETE FROM messages WHERE segment_id IN ('lily','fern-s');
    DELETE FROM conversation_segments WHERE id IN ('lily','fern-s');
    DELETE FROM conversations WHERE id='fern'; DELETE FROM sync_config;`);
  db.prepare('DELETE FROM projects WHERE id=?').run(chats);
  db.prepare('UPDATE conversations SET created_at=?, updated_at=? WHERE id=?').run(original.created_at, original.updated_at, id);
  assert.deepEqual(failures, []);
  process.env.SPAR_PLAYER = '1';
}

const { callTool } = require('../lib/hub/mcp');
const request = (tools, name, args) => callTool(tools, { name: 'spar_' + name, arguments: args });
const sizes = [1, 0, -2, 100001];
const views = ['all', 'active', 'wrong'];

function terminalMatrix(dir, keys) {
  const account = '--as Swallow --project Meadow';
  const resume = [...sizes.map(n => ['--budget-chars=' + n, '--view=all']), ...views.map(view => ['--view=' + view])];
  // history match has no paging or view options.
  const match = [['--delete'], ['--confirm'], ['--delete', '--confirm'], ['--outcome=wrong']];
  const rows = [
    ['history show'], ['history match', match], ['history delete --conversation'],
    ['history release'],
    ['checkpoint save ' + account + ' --objective Tree --conversation'],
    ['history resume', resume], ['history resume --conversation', resume],
    ['resume ' + account + ' --conversation', resume]
  ];
  const run = args => {
    const result = require('node:child_process').spawnSync(process.execPath, [
      ...process.execArgv.filter(flag => flag === '--experimental-sqlite'),
      require.resolve('../bin/spar.js'), ...args
    ], { env: { ...process.env, HOME: dir, USERPROFILE: dir, SPAR_PLAYER: '1', SPAR_HUB_DIR: dir, NODE_NO_WARNINGS: '1' } });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 2, args.join(' ') + ' ' + result.stderr);
    return [result.status, result.stdout, result.stderr];
  };
  for (const [command, options = []] of rows) {
    for (const flags of [[], ...options]) {
      const read = key => run([...command.split(' '), key, ...flags]);
      const missing = read('absent');
      for (const [kind, key] of Object.entries(keys)) {
        assert.deepEqual(read(key), missing, [command, kind, ...flags].join(' '));
      }
    }
  }
}

const selectors = ['chat', 'conversation', 'segment'];
// start_run and the run tools take account operation IDs, so held history selection
// does not apply. chat_id, native_id and title supply new data.
const others = [
  'account', 'budget_chars', 'budget_tokens', 'chat_id', 'closer', 'completed', 'content', 'cursor', 'decisions', 'end_line',
  'facts', 'file_id', 'files', 'folder_id', 'history', 'id', 'kind', 'limit', 'memory_id', 'messages', 'mode',
  'name', 'native_id', 'next_actions', 'objective', 'offset', 'open_issues', 'other_name', 'path_prefix',
  'plan_id', 'player', 'players', 'position', 'progress', 'project', 'provider', 'query', 'question', 'reason', 'recall',
  'relative_path', 'role', 'rounds', 'run_id', 'sequence', 'since', 'solo', 'source_refs', 'start_line', 'task', 'text_offset',
  'title', 'tools', 'turn', 'turns', 'until', 'view', 'wait_for_busy', 'wait_seconds', 'web'
];

function inventory(readers) {
  const names = new Set();
  function collect(schema) {
    for (const [name, field] of Object.entries(schema.properties ?? {})) {
      names.add(name);
      collect(field);
    }
    if (schema.items) collect(schema.items);
  }
  for (const tools of readers) {
    for (const name of require('../lib/hub/runs').runTools) assert(tools.has(name), name);
    for (const tool of tools.values()) collect(tool.inputSchema);
  }
  assert.deepEqual([...names].sort(), [...selectors, ...others].sort());
}

async function toolMatrix(db, tools, keys, segment) {
  // Only chat matches title phrases. Exact ID fields also get prefixes, native IDs and aliases as probes.
  const rows = [
    ['get_conversation', 'conversation'],
    ['get_messages', 'conversation'], ['get_messages', 'segment'],
    ['get_messages', 'conversation', { segment }],
    ['get_checkpoint', 'conversation'],
    ['resume_context', 'conversation'], ['resume_context', 'chat'],
    ['append_segment', 'conversation', { provider: 'claude-desktop', native_id: 'leaf' }],
    ['create_checkpoint', 'conversation', { project: 'Meadow', objective: 'Tree' }],
    ['propose_memory', 'conversation', { project: 'Meadow', content: 'Tree' }]
  ];
  for (const [name, tool] of tools) {
    for (const field of Object.keys(tool.inputSchema.properties)) {
      if (selectors.includes(field)) assert(rows.some(([n, key]) => name === 'spar_' + n && field === key), name + '.' + field);
    }
  }
  const answers = [];
  for (const [name, field, fixed = {}] of rows) {
    const schema = tools.get('spar_' + name).inputSchema.properties;
    assert(schema[field], name + '.' + field);
    // Paging and view apply only where declared. Local checkpoints have neither.
    const pages = [{}];
    for (const key of ['limit', 'offset', 'cursor', 'sequence', 'turn', 'text_offset', 'budget_chars']) {
      if (!schema[key]) continue;
      for (const n of [...sizes, schema[key].maximum + 1]) {
        pages.push({ ...(key === 'text_offset' && { sequence: 1 }), [key]: n });
      }
    }
    if (schema.since) pages.push({ since: 'wrong' });
    if (schema.history) pages.push(...pages.map(page => ({ ...page, history: true })));
    const options = schema.view ? pages.flatMap(page => [page, ...views.map(view => ({ ...page, view }))]) : pages;
    for (const option of options) {
      const read = async value => {
        const queries = [];
        const prepare = db.prepare.bind(db);
        db.prepare = sql => {
          queries.push(sql);
          return prepare(sql);
        };
        try {
          const response = await request(tools, name, { ...fixed, [field]: value, ...option });
          assert.equal(response.isError, true, name);
          return { bytes: JSON.stringify(response), queries };
        } finally { delete db.prepare; }
      };
      const missing = await read('absent');
      for (const [kind, key] of Object.entries(field === 'segment' ? { ...keys, segment } : keys)) {
        assert.deepEqual(await read(key), missing, [name, field, kind, JSON.stringify(option)].join(' '));
      }
      answers.push(missing.bytes);
    }
  }
  return answers;
}

async function artifactRun(db, project, account, tools) {
  const record = startMatch({ players: ['claude'], files: ['Clove.txt'], efforts: {}, models: {} }, 'Tree', false);
  // Keep the prompt earlier than the file save even on fast machines.
  record.started_at = new Date(Date.now() - 1000).toISOString();
  const { id, started_at } = record;
  record.connector_project = project;
  record.artifacts = [{ path: '/Clove.txt', name: 'Clove.txt', sha256: 'clove', text: 'Clove' }];
  const attempt = { prompt: 'Tree', started_at, thinking: 'Reading' };
  record.turns.push({ side: 'left', turn: 1, sequence: 1, attempts: [attempt] });
  saveMatch(db, record);
  db.prepare(`INSERT INTO connector_runs (id, account_id, project_id, plan, created, started)
    VALUES (?, ?, ?, '{}', ?, ?)`).run(id, account.id, project, started_at, started_at);
  db.prepare("INSERT INTO connector_run_leases VALUES (?, 'run', ?, ?, NULL)").run(id, JSON.stringify(record), Date.now());
  const run = () => tools.get('spar_get_run').run({ run_id: id });
  const live = await run();
  assert.equal(live.status, 'running');
  assert.equal(live.turns[0]?.progress, 'Reading');
  db.prepare('DELETE FROM connector_run_leases WHERE run_id=?').run(id);
  const ended_at = new Date(Date.parse(started_at) + 7000).toISOString();
  Object.assign(attempt, { reply: 'Acorn', ended_at });
  record.turns.push({ side: 'left', turn: 2, sequence: 2, attempts: [] });
  Object.assign(record, { status: 'finished', duration_ms: 7000, ended_at, result: { sequence: 1 } });
  saveMatch(db, record);
  const chat = tools.get('spar_get_conversation').run({ conversation: id });
  const done = await run();
  assert.equal(chat.match.duration_ms, 7000);
  assert.equal(chat.match.turns[0].attempts[0].prompt, 'Tree');
  assert.equal(chat.match.result.sequence, 1);
  assert.equal(chat.match.total, 2);
  assert.equal(done.elapsed_s, 7);
  assert.deepEqual(done.turns.map(t => t.n), [1, 2]);
  assert.equal(done.result.reply, 'Acorn');
  assert.doesNotMatch(JSON.stringify([chat, live, done, tools.get('spar_get_messages').run({ conversation: id })]), /Clove/);
  // A stale lease can outlive the last released message. Its clocks are private too.
  db.prepare(`DELETE FROM history_trust WHERE message_id IN (SELECT m.id FROM messages m JOIN conversation_segments s
    ON s.id=m.segment_id WHERE s.conversation_id=? AND m.role='assistant')`).run(id);
  db.prepare("UPDATE matches SET raw_json=json_set(raw_json,'$.status','running') WHERE id=?").run(id);
  db.prepare("INSERT INTO connector_run_leases VALUES (?, 'run', '{}', ?, ?)").run(id, Date.parse(ended_at), Date.parse(ended_at));
  const held = await run();
  // The run owner's clock includes the released file row, stamped at save time.
  const latest = db.prepare(`SELECT max(m.created_at) AS stamp FROM messages m JOIN conversation_segments s
    ON s.id=m.segment_id WHERE s.conversation_id=? AND ${q.released}`).get(id).stamp;
  assert.equal(held.elapsed_s, (Date.parse(latest) - Date.parse(started_at)) / 1000);
  assert.ok(held.elapsed_s < 7);
  assert.equal(held.last_output_s, null);
}

async function privacy(db, project, id, account, ok) {
  const readers = [false, true].map(remote => createTools(db, account, { connector: {}, local: !remote, remote }));
  {
    const other = addProject(db, 'Orchard');
    const saved = readers[0].get('spar_create_checkpoint').run({ project, conversation: id, objective: 'Branch' }).id;
    db.prepare("INSERT INTO import_keys VALUES ('checkpoint','branch',?)").run(saved);
    const initial = q.preview(db, id);
    assert.deepEqual([initial.messages.size, initial.files.size, initial.checkpoints.size], [2, 1, 1]);
    const recipient = addAccount(db, 'claude-desktop', 'Wagtail');
    grant(db, recipient, project);
    const marked = q.preview(db, id);
    assert.notDeepEqual(initial.messages, marked.messages);
    assert.notDeepEqual(initial.files, marked.files);
    assert.notDeepEqual(initial.checkpoints, marked.checkpoints);
    assert.deepEqual(q.release(db, id, null, initial), {
      released: 0, attachments: 0, changed: initial.messages.size + initial.files.size + 1
    });
    db.exec("INSERT INTO local_only_messages SELECT id FROM messages WHERE content='Maple'");
    const before = q.preview(db, id);
    const move = db.prepare('UPDATE conversations SET project_id=? WHERE id=?');
    const readline = require('node:readline/promises');
    const original = readline.createInterface;
    const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    const lines = [];
    try {
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
      readline.createInterface = () => ({
        question(prompt) {
          assert.ok(prompt.includes(id));
          assert.match(prompt, /2 messages and 1 attachments and 1 checkpoints. Type release to confirm/);
          move.run(other, id);
          return 'release';
        },
        close() {}
      });
      await require('../lib/hub/cli').runHub(['history', 'release', id], line => lines.push(line));
    } finally {
      readline.createInterface = original;
      if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
      else delete process.stdin.isTTY;
    }
    const stale = JSON.parse(lines[0]);
    assert.equal(lines[1], '4 arrived or changed meanwhile and stay held');
    const pending = q.preview(db, id);
    for (const key of ['messages', 'files']) {
      assert.deepEqual([...pending[key].keys()], [...before[key].keys()]);
    }
    assert.deepEqual(stale, { released: 0, attachments: 0, changed: before.messages.size + before.files.size + 1 });
    assert.ok(before.checkpoints.has(saved));
    db.prepare('UPDATE checkpoints SET project_id=? WHERE id=?').run(other, saved);
    assert.ok(q.preview(db, id).checkpoints.has(saved));
    assert.notDeepEqual(marked.messages, before.messages);
    db.exec("DELETE FROM local_only_messages WHERE message_id IN (SELECT id FROM messages WHERE content='Maple')");
    const retry = q.release(db, id, null, q.preview(db, id));
    assert.equal(retry.checkpoints, 1);
    db.prepare('DELETE FROM checkpoints WHERE id=?').run(saved);
    db.exec("DELETE FROM import_keys WHERE type='checkpoint' AND source_id='branch'");
    assert.equal(retry.released, before.messages.size);
    assert.equal(retry.attachments, before.files.size);
    move.run(project, id);
    assert.equal(q.preview(db, id).messages.size + q.preview(db, id).files.size, 0);
    ok('Moving projects invalidates confirmation but preserves grants');
  }

  try {
    const checkpoint = readers[0].get('spar_create_checkpoint').run({
      project, conversation: id, objective: 'Canopy', files: ['/private/rowan/tree.txt', 'https://example.org/tree']
    }).id;
    for (const [index, tools] of readers.entries()) {
      const saved = tools.get('spar_get_checkpoint').run({ project, conversation: id });
      assert.deepEqual(saved.files, [index ? 'tree.txt' : '/private/rowan/tree.txt', 'https://example.org/tree']);
    }
    db.prepare('DELETE FROM checkpoints WHERE id=?').run(checkpoint);
    db.exec(`UPDATE messages SET model='Willow' WHERE content IN ('Oak','Hidden');
      UPDATE matches SET raw_json=json_set(raw_json,'$.players[0].reported_model','Willow','$.players[0].requested_model','Willow',
        '$.ended_at','2099-01-01','$.updated_at','2099-01-01','$.last_output_at','2099-01-01',
        '$.unlaunched_turns',json('[{"sequence":4,"attempts":[],"started_at":"2099-01-01"}]'))`);
    q.release(db, id);
    const preview = q.preview(db, id);
    assert.equal(preview.messages.size, 0);
    db.exec("INSERT INTO local_only_messages SELECT id FROM messages WHERE content='Oak'");
    db.exec(`INSERT INTO memory_entries (id,scope,project_id,conversation_id,source_message_id,kind,status,content,created_at,updated_at)
      SELECT 'tree','conversation',project_id,conversation_id,m.id,'fact','verified','Tree memory','2026','2026'
      FROM messages m JOIN conversation_segments s ON s.id=m.segment_id JOIN conversations c ON c.id=s.conversation_id WHERE m.content='Oak'`);
    const source = readers.map(tools => tools.get('spar_get_memory').run({ memory_id: 'tree' }).source_message_id);
    assert.ok(source[0]);
    assert.equal(source[1], null);
    db.exec("UPDATE matches SET raw_json=json_remove(raw_json,'$.sync_origin')");
    const outgoing = (entity, id) => require('../lib/hub/sync-data').outgoing(db, { entity, id, clock: 1 }, 'local');
    const prompt = db.prepare("SELECT id FROM messages WHERE content='Hidden'").get();
    db.prepare("UPDATE conversations SET updated_at='2099-01-01' WHERE id=?").run(id);
    const wire = outgoing('matches', id).row;
    assert.doesNotMatch(outgoing('conversations', id).row.updated_at, /2099-01-01/);
    assert.equal(wire.outcome.completed_turns, 2);
    assert.doesNotMatch(JSON.stringify([wire, outgoing('messages', prompt.id).row]), /Willow|2099-01-01/);
    const raw = tools => tools.get('spar_get_conversation').run({ conversation: id }).match;
    assert.match(JSON.stringify(raw(readers[0])), /Oak/);
    assert.equal(matchDetails(db, findMatch(db, id, false), -1, 0, false).total, 4);
    assert.doesNotMatch(JSON.stringify(raw(readers[1])), /Oak|Willow|2099-01-01/);
    db.prepare(`INSERT INTO connector_runs (id, account_id, project_id, plan, created, started)
      VALUES (?, ?, ?, '{}', '2026', '2026')`).run(id, account.id, project);
    // Exercise non-owner filtering for both a conflicting account and a synced copy.
    db.prepare("UPDATE matches SET raw_json=json_set(raw_json,'$.connector_account','other') WHERE id=?").run(id);
    // The record was built up by the SQL above. It stands for another account's run on this computer.
    q.markMatch(db, id);
    // Its replies name a model that runs on this computer have reported.
    q.markModel(db, 'Willow');
    for (const synced of [false, true]) {
      if (synced) {
        q.release(db, id);
        db.prepare("UPDATE matches SET raw_json=json_set(json_remove(raw_json,'$.connector_account'),'$.sync_origin','other') WHERE id=?").run(id);
      }
      for (const mixed of [false, true]) {
        if (mixed) db.exec("DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE content='Maple')");
        for (const [index, tools] of readers.entries()) {
          const remote = index === 1;
          const count = 3 - Number(mixed) - index;
          const turns = count + Number(!synced && !mixed && !remote);
          const read = async (name, args) => {
            const value = await tools.get('spar_' + name).run(args);
            if (remote) assert.doesNotMatch(JSON.stringify(value), /Oak|Willow|2099-01-01/, name);
            return value;
          };
          const chat = { conversation: id };
          const run = { run_id: id };
          const details = (await read('get_conversation', chat)).match;
          assert.equal(details.total, turns);
          assert.equal(details.turns.some(t => t.attempts[0]?.reply === 'Oak'), !remote);
          const messages = await read('get_messages', chat);
          assert.equal(messages.items.some(m => m.content === 'Oak'), !remote);
          assert.equal(messages.items.filter(m => m.role === 'assistant').length, count);
          assert.equal((await read('search_history', { query: 'Hidden' })).total, 1);
          const header = (await read('list_conversations', { project })).items[0].match;
          assert.equal(header.outcome.completed_turns, count);
          if (!remote) assert.equal(header.players[0].reported_model, 'Willow');
          const listed = (await read('list_runs', {})).items;
          if (synced) assert.equal(listed[0].run_id, id);
          else assert.deepEqual(listed, []);
          if (synced) {
            assert.equal((await read('get_run', run)).turns.length, turns);
            assert.equal((await read('get_run_events', run)).total, count);
            assert.equal(JSON.stringify(await read('get_run_result', run)).includes('Oak'), !remote);
          } else {
            for (const name of ['get_run', 'get_run_events', 'get_run_result']) {
              await assert.rejects(read(name, run), /Run access denied/, name);
            }
          }
          assert.equal((await read('search_history', { query: 'Oak' })).total, Number(!remote));
          assert.equal(JSON.stringify(await read('resume_context', chat)).includes('Oak'), !remote);
        }
      }
    }
    db.prepare('DELETE FROM connector_runs WHERE id=?').run(id);
    const pinnedDb = require('../lib/hub/store').openHubReadOnly(process.env.SPAR_HUB_DIR);
    try {
      const { tools } = require('../lib/hub/recall').pinRecall(pinnedDb, account, project);
      const header = tools.get('spar_list_conversations').run({}).items[0].match;
      assert.equal(header.outcome.completed_turns, 1);
      assert.doesNotMatch(JSON.stringify(header), /Willow|2099-01-01/);
    } finally { pinnedDb.close(); }
    db.exec('INSERT OR IGNORE INTO local_only_messages SELECT id FROM messages');
    assert.equal(readers[1].get('spar_list_conversations').run({ project }).total, 0);
    assert.equal(readers[1].get('spar_list_runs').run({}).items.length, 0);
    const missing = () => denial(() => readers[1].get('spar_get_conversation').run({ conversation: id }));
    const denied = missing();
    assert.match(denied[0], /unknown conversation/);
    db.exec('DELETE FROM history_trust WHERE message_id IN (SELECT message_id FROM local_only_messages)');
    assert.deepEqual(missing(), denied);
    ok('Local-only replies, models, counts and dates stay local for released and mixed matches');
  } finally {
    db.exec(`DELETE FROM local_only_messages WHERE message_id IN (SELECT id FROM messages WHERE native_id IS NULL);
      DELETE FROM memory_entries WHERE id='tree'`);
  }
}
