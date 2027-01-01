'use strict';

// Saved text leaves the hub through recall and through the chat-app tools. Both mask it with the one
// redactor used to store imported history, so a short password cannot reach a player on either path.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub, openHubReadOnly, addAccount, addProject, grant, requireGrant } = require('../lib/hub/store');
const { createTools } = require('../lib/hub/mcp-tools');
const { brief, pinRecall, prepareRecall } = require('../lib/hub/recall');
const { redactor, startMatch, saveMatch } = require('../lib/hub/matches');
const { initialize, runScope, grantCommand, everywhereCommand, setRunsEverywhere, selectProject } = require('../lib/hub/runs');
const { changeRunGrant } = require('../lib/hub/run-owner');
const { recalledContext, recallSearch } = require('../lib/prompts');

const at = '2026-10-01T00:00:00.000Z';
const SHORT = ['hunter2x', 'hunter2x99', 'a1b2c3d4', 'Tulip-River-88'];
const SECRETS = `Marble Finch boat. password: "hunter2x" then password=hunter2x99\npassword: a1b2c3d4\nurl ?password=Tulip-River-88`;
const PLAIN = ['password: string;',
  'The password field is hidden until you sign in.', 'Reset the password: follow the link we sent.',
  'Never store a password: encrypted values only.', 'login({ user, password: getPassword() })'];
const NAME = 'Lake password=hunter2x99';
const filler = n => 'filler '.repeat(n);

// The excerpt SQLite cuts for this word, before any masking.
const rawExcerpt = (db, id, word) => db.prepare(`SELECT snippet(messages_fts, 0, '', '', '', 24) AS s FROM messages_fts
  WHERE messages_fts MATCH ? AND rowid = (SELECT rowid FROM main.messages WHERE id = ?)`).get(word, id).s;

module.exports = function testRecallRedaction(ok) {
  const clean = value => { const text = JSON.stringify(value); for (const secret of SHORT) assert.ok(!text.includes(secret), secret + ' in ' + text); };
  const redact = redactor();
  for (const text of [...SHORT.map(value => `password: "${value}"`), 'password=hunter2x99', SECRETS]) clean(redact(text));
  for (const text of PLAIN) assert.equal(redact(text), text);
  // A comma after a password in a sentence is punctuation, not part of the value.
  assert.equal(redact('Use password: hunter2x, then continue'), 'Use password: [redacted], then continue');
  assert.equal(redact('Use password: hunter2x, note: keep going'), 'Use password: [redacted], note: keep going');
  assert.equal(redact('Use password: hunter2x,, then continue'), 'Use password: [redacted],, then continue');
  for (const word of ['protected', 'changed', 'hidden', 'required']) {
    for (const text of [`password: ${word}`, `password=${word}`, `?password=${word}`, `--password=${word}`, `Server=a;Password=${word}`]) {
      assert.ok(!redact(text).includes(word), text + ' -> ' + redact(text));
    }
  }
  assert.equal(redact(JSON.stringify({ password: 'hunter2x', note: 'kept' })), '{"password":"[redacted]","note":"kept"}');
  // What the removed recall rules masked stays masked. Every value is made up.
  const corpus = [
    ['Cookie: sid=9f8e7d6c5b4a39281706', '9f8e7d6c5b4a'],
    ['Set-Cookie: sid=1a2b3c4d5e6f70819203; Path=/', '1a2b3c4d5e6f'],
    ['{"auths":{"example.test":{"auth":"bWFwbGU6c3lydXA0Mg=="}}}', 'bWFwbGU6c3lydXA0Mg'],
    ['xox' + 'b-123456789012-abcdefghij', 'abcdefghij'],
    ['AKIA' + 'ABCDEFGHIJKLMNOP', 'ABCDEFGHIJKLMNOP'],
    ['eyJ' + 'hbGciOiJub25lIn0.eyJ' + 'zdWIiOiJtYXBsZSJ9.c2lnbmF0dXJl', 'c2lnbmF0dXJl'],
  ];
  for (const [text, secret] of corpus) assert.ok(!redact(text).includes(secret), redact(text));
  // Six megabytes on one line, as a session file with an image can be.
  const big = 'a'.repeat(6 * 1024 * 1024) + ' password=hunter2x99';
  const started = process.cpuUsage();
  clean(redact(big));
  const used = process.cpuUsage(started);
  assert.ok((used.user + used.system) / 1000 < 5000, 'six megabytes took too long');
  ok('text leaving the hub is masked as strictly as stored text, and ordinary text stays');

  // A value known only to the caller is masked in every JSON position, and one text does not change
  // how the next is masked.
  const value = 'maple-syrup-4471';
  const prior = process.env.MAPLE_TOKEN;
  process.env.MAPLE_TOKEN = value;
  try {
    const known = redactor();
    const nested = JSON.stringify({ [value]: 1, id: value, mode: [{ note: value }], inner: JSON.stringify({ note: value }) });
    const first = known(nested);
    assert.ok(!first.includes(value), first);
    assert.ok(!known(`plain ${value} line`).includes(value));
    const other = JSON.stringify({ note: 'kept', id: 'row' });
    assert.equal(known(other), redactor()(other));
    assert.equal(known(nested), first);
    // A longer value the parent described goes before a shorter one held here.
    const both = redactor(text => text.replaceAll(value + '-river', '[redacted]'));
    assert.equal(both(`plain ${value}-river line`), 'plain [redacted] line');
  } finally {
    if (prior === undefined) delete process.env.MAPLE_TOKEN; else process.env.MAPLE_TOKEN = prior;
  }
  ok('known values are masked in every JSON position, the same way every time');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-recall-redaction-'));
  const hub = path.join(tmp, 'hub');
  const db = openHub(hub);
  try {
    const account = addAccount(db, 'anthropic', 'claude', at);
    addProject(db, NAME, '', at, at, 'lake');
    grant(db, account, 'lake');
    grant(db, account, null);
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run('chat', 'lake', 'Marble password=a1b2c3d4', at, at);
    db.prepare(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, native_title, imported_from, created_at)
      VALUES ('seg', 'chat', ?, 'native', 'Marble password=a1b2c3d4', 'synthetic', ?)`).run(account, at);
    // The window starts at the value, after the word that names it: SQLite favours a start after ":".
    const long = `${filler(30)}password: hunter2x99 ${filler(5)}walrus ${filler(30)}`;
    // A value known only by fingerprint, cut in the middle by the window.
    const held = 'zq7kd: mm41xw9: pp92cr3vv58t';
    const cut = `${filler(30)}${held} ${filler(5)}heron ${filler(30)}`;
    // Two values known by fingerprint overlap here.
    const overlap = 'plain maple42xriver73 beside the badger';
    [SECRETS, long, 'password: hunter2x99\nwritten beside the pelican', cut, overlap].forEach((content, i) => db.prepare(`
      INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at) VALUES (?, 'seg', ?, ?, 'user', ?, ?)`)
      .run(`m${i}`, `n${i}`, i, content, at));
    require('../lib/hub/quarantine').release(db, 'chat');
    for (const [id, scope, project] of [['mem', 'project', 'lake'], ['global', 'global', null]]) {
      db.prepare(`INSERT INTO memory_entries (id, scope, project_id, kind, status, content, created_at, updated_at)
        VALUES (?, ?, ?, 'fact', 'verified', ?, ?, ?)`).run(id, scope, project, 'Marble Finch walrus pelican. ' + SECRETS, at, at);
    }

    const found = brief(db, { id: 'lake', name: NAME }, account, 'What is Marble Finch walrus?', null, { connector: true });
    assert.ok(found.body.includes('[redacted]') && found.items.memory_ids.length, found.body);
    clean(found.body);
    clean(found.topics);
    ok('a recalled brief carries no short password');

    // No redactor passed: the tools a chat app gets mask on their own.
    for (const remote of [false, true]) {
      const tools = createTools(db, { id: account, label: 'claude' }, { remote });
      const run = (name, args) => tools.get(name).run(args);
      run('spar_create_checkpoint', { project: 'lake', objective: 'Ship it. password=hunter2x99', facts: ['password: a1b2c3d4'] });
      const proposed = run('spar_propose_memory', { project: 'lake', content: 'Proposed. password: "Tulip-River-88"' });
      clean(db.prepare('SELECT content FROM memory_entries WHERE id = ?').get(proposed.id).content);
      clean(db.prepare('SELECT objective, facts FROM checkpoints').all());
      const replies = [
        run('spar_list_projects', {}), run('spar_get_project', { project: 'lake' }),
        run('spar_list_conversations', {}), run('spar_get_conversation', { conversation: 'chat' }),
        run('spar_get_messages', { conversation: 'chat' }), run('spar_search_history', { query: 'walrus' }),
        run('spar_search_history', { query: 'pelican' }), run('spar_search_memory', { query: 'pelican' }),
        run('spar_get_memory', { memory_id: 'mem' }), run('spar_get_checkpoint', { project: 'lake' }),
        run('spar_get_working_state', { project: 'lake' }), run('spar_resume_context', { project: 'lake' })
      ];
      for (const reply of replies) clean(reply);
      assert.ok(replies[5].items.length && replies[7].items.length, 'searches found nothing');
      // IDs come back unchanged, so each one selects its own row again.
      assert.equal(run('spar_get_project', { project: replies[0].items[0].id }).id, 'lake');
      assert.equal(run('spar_get_conversation', { conversation: replies[2].items[0].id }).id, 'chat');
      assert.equal(run('spar_get_memory', { memory_id: replies[7].items[0].memory_id }).id, replies[7].items[0].memory_id);

      const raw = rawExcerpt(db, 'm1', 'walrus');
      assert.ok(raw.includes('hunter2x99') && !raw.includes('password'), 'the window must start at the value: ' + raw);
      const hit = replies[5].items.find(item => item.message_id === 'm1').excerpt;
      assert.ok(hit.includes('walrus') && hit.includes('[redacted]'), hit);
    }
    // Rows saved before masking at the source are masked on the way out too.
    db.prepare(`INSERT INTO memory_entries (id, scope, project_id, kind, status, content, created_at, updated_at)
      VALUES ('old', 'project', 'lake', 'fact', 'verified', 'password: hunter2x99', ?, ?)`).run(at, at);
    clean(createTools(db, { id: account, label: 'claude' }, { remote: true }).get('spar_get_memory').run({ memory_id: 'old' }));
    ok('chat app history, memory, checkpoints, titles and project names are masked, saved and read');

    // Imports can carry IDs that look like keys. Only the selector stays exact.
    const imported = 'sk-' + 'Md5'.repeat(8);
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(imported, 'lake', imported, at, at);
    // A chat app lists only a chat with released history.
    const segment = 'sk-' + 'Sg7'.repeat(8);
    db.prepare(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, imported_from, created_at)
      VALUES (?, ?, ?, ?, 'synthetic', ?)`).run(segment, imported, account, 'otter-' + segment, at);
    db.prepare(`INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at)
      VALUES (?, ?, 'o', 0, 'user', 'Otter', ?)`).run('otter-' + segment, segment, at);
    require('../lib/hub/quarantine').release(db, imported);
    for (const remote of [false, true]) {
      const tools = createTools(db, { id: account, label: 'claude' }, { remote });
      const row = tools.get('spar_list_conversations').run({}).items.find(item => item.id !== 'chat');
      assert.equal(row.id, imported);
      assert.equal(row.title, '[redacted]');
      assert.equal(tools.get('spar_get_conversation').run({ conversation: row.id }).id, imported);
    }
    ok('desktop and remote connectors can reopen imported conversations with key-shaped IDs');

    // The other result lists carry selectors too: segments of a conversation and resume choices.
    const twin = 'sk-' + 'Tw9'.repeat(8);
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(twin, 'lake', 'Otter choice', at, at);
    db.prepare("UPDATE conversations SET title = 'Otter choice' WHERE id = ?").run(imported);
    for (const [id, own] of [[imported, segment], [twin, segment + 'b']]) {
      db.prepare(`INSERT OR IGNORE INTO conversation_segments (id, conversation_id, provider_account_id, native_id, imported_from, created_at)
        VALUES (?, ?, ?, ?, 'synthetic', ?)`).run(own, id, account, 'otter-' + own, at);
      db.prepare(`INSERT OR IGNORE INTO messages (id, segment_id, native_id, position, role, content, created_at)
        VALUES (?, ?, 'o', 0, 'user', 'Otter', ?)`).run('otter-' + own, own, at);
      require('../lib/hub/quarantine').release(db, id);
    }
    for (const remote of [false, true]) {
      const tools = createTools(db, { id: account, label: 'claude' }, { remote });
      const run = (name, args) => tools.get(name).run(args);
      const [found] = run('spar_get_conversation', { conversation: imported }).segments;
      assert.equal(found.id, segment);
      assert.equal(run('spar_get_messages', { segment: found.id }).items.length, 1);
      const { candidates } = run('spar_resume_context', { chat: 'Otter choice' });
      assert.deepEqual(candidates.map(item => item.conversation_id).sort(), [imported, twin].sort());
      for (const item of candidates) assert.equal(run('spar_resume_context', { conversation: item.conversation_id }).conversation_id, item.conversation_id);
    }
    ok('segments and resume choices with key-shaped IDs can be selected again');

    // The recall server masks by fingerprint, before the excerpt is cut.
    const salt = 'ab'.repeat(32);
    const fingerprints = path.join(tmp, 'fingerprints.json');
    fs.writeFileSync(fingerprints, JSON.stringify({ salt,
      entries: [held, 'maple42x', '42xriver73'].map(text =>
        [text.length, createHash('sha256').update(salt).update(text, 'utf16le').digest('hex')]) }), { mode: 0o600 });
    const window = rawExcerpt(db, 'm3', 'heron');
    assert.ok(window.includes('pp92cr3vv58t') && !window.includes(held), 'the window must cut the value: ' + window);
    const pinnedDb = openHubReadOnly(hub);
    try {
      const pinned = pinRecall(pinnedDb, { id: account, label: 'claude' }, 'lake', undefined, fingerprints);
      for (const name of ['spar_health', 'spar_enterprise_context']) assert.equal(pinned.tools.has(name), false);
      const reply = pinned.tools.get('spar_search_history').run({ query: 'heron' });
      const excerpt = reply.items.find(item => item.message_id === 'm3').excerpt;
      for (let i = 0; i + 8 <= held.length; i++) assert.ok(!excerpt.includes(held.slice(i, i + 8)), excerpt);
      const both = pinned.tools.get('spar_search_history').run({ query: 'badger' }).items.find(item => item.message_id === 'm4');
      assert.equal(both.excerpt, 'plain [redacted] beside the badger');
      clean(pinned.instructions);
      clean(pinned.output.envelope(reply));
    } finally { pinnedDb.close(); }
    ok('the recall server cuts excerpts from text masked by fingerprint and never names the project in the open');

    // What a CLI match puts in each first prompt, built from the name prepareRecall returns.
    const priorHub = process.env.SPAR_HUB_DIR;
    process.env.SPAR_HUB_DIR = hub;
    try {
      const prepared = prepareRecall({ selector: NAME, repo: null, folder: tmp,
        players: [{ id: 'claude', provider: 'anthropic' }], task: 'What is Marble Finch walrus?', matchId: null, code: false });
      assert.equal(prepared.project.id, 'lake');
      assert.match(prepared.project.name, /\[redacted\]/);
      clean(prepared.project);
      clean(recalledContext({ project: prepared.project.name, text: prepared.body, user: 'the user' }));
      clean(recallSearch({ project: prepared.project.name, user: 'the user', server: 'spar_recall' }));
    } finally {
      if (priorHub === undefined) delete process.env.SPAR_HUB_DIR; else process.env.SPAR_HUB_DIR = priorHub;
    }
    ok('CLI recall prompts carry a masked project name');

    // Run tools, with rows stored as they were before masking.
    initialize(db);
    const phone = addAccount(db, 'remote', 'Phone', at);
    grant(db, phone, 'lake');
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(phone, 'lake', runScope);
    const stored = synced => {
      const match = startMatch({ players: ['claude'], files: [], models: {}, efforts: {} }, 'Walrus MARKER', false);
      const stamp = new Date().toISOString();
      match.turns = [{ turn: 1, sequence: 1, round: 1, side: match.players[0].side,
        attempts: [{ prompt: 'Walrus', started_at: stamp, ended_at: stamp, reply: 'Reply MARKER' }] }];
      Object.assign(match, { connector_project: 'lake', connector_account: phone, status: 'finished', ended_at: stamp,
        outcome: { ended_reason: 'limit', completed_turns: 1 }, ...(synced && { sync_origin: 'peer-device' }) });
      delete match.writer;
      if (!synced) db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
        .run(match.id, phone, 'lake', JSON.stringify({ players: ['claude'], turns: 1 }), stamp, stamp);
      saveMatch(db, match);
      const unmasked = 'password=hunter2x99';
      db.prepare("UPDATE matches SET raw_json = replace(raw_json, 'MARKER', ?) WHERE id = ?").run(unmasked, match.id);
      db.prepare(`UPDATE messages SET content = replace(content, 'MARKER', ?), raw_json = replace(raw_json, 'MARKER', ?)
        WHERE segment_id IN (SELECT id FROM conversation_segments WHERE conversation_id = ?)`).run(unmasked, unmasked, match.id);
      // The task of a filtered record from elsewhere is its released title.
      db.prepare("UPDATE conversations SET title = replace(title, 'MARKER', ?) WHERE id = ?").run(unmasked, match.id);
      // Run tools answer chat apps from released history only, and changed text is held again.
      require('../lib/hub/quarantine').release(db, match.id);
      return match.id;
    };
    const runs = [stored(false), stored(true)];
    for (const options of [{ local: true, runAccess: 'local' }, { remote: true, runAccess: 'remote' }]) {
      const tools = createTools(db, { id: phone, label: 'Phone', provider: 'remote' }, { ...options, connector: { authorize: () => true } });
      const run = (name, args) => tools.get(name).run(args);
      const listed = run('spar_list_runs', {});
      assert.ok(listed.items.some(item => item.run_id === runs[1] && item.task.includes('[redacted]')), JSON.stringify(listed));
      clean(listed);
      for (const id of runs) {
        for (const reply of [run('spar_get_run_result', { run_id: id }), run('spar_get_run_result', { run_id: id, turn: 1 }),
          run('spar_get_run_events', { run_id: id })]) {
          assert.ok(JSON.stringify(reply).includes('[redacted]'), JSON.stringify(reply));
          clean(reply);
        }
        // A page that starts inside the value holds none of it: paging counts the masked text.
        const tail = run('spar_get_run_result', { run_id: id, turn: 1, offset: 'Reply password='.length + 2 });
        assert.ok(!tail.turns[0].reply.includes('nter2x99'), JSON.stringify(tail));
      }
    }
    // A command names the project by ID. A second project is named like the masked text, so a command
    // with that text would grant the wrong one.
    addProject(db, redactor()(NAME), '', at, at, 'decoy');
    const hinted = createTools(db, { id: account, label: 'claude' }, { connector: { authorize: () => true } }).get('spar_list_projects').run({});
    const hint = hinted.items.find(item => item.id === 'lake').runs_hint;
    assert.ok(hint.includes(grantCommand('claude', 'lake')), hint);
    clean(hinted);
    changeRunGrant(db, 'grant', account, 'lake', runScope, { allProjects: true });
    assert.deepEqual(db.prepare('SELECT project_id FROM connector_permissions WHERE account_id = ?').all(account).map(row => row.project_id), ['lake']);
    // An error that quotes saved text is masked too, and its command selects the same project.
    const off = createTools(db, { id: phone, label: 'Phone', provider: 'remote' },{ remote: true, runAccess: 'remote' });
    assert.throws(() => off.get('spar_request_run_access').run({ project: 'Willow', reason: 'synthetic' }), error => {
      assert.match(error.message, /project ID/);
      assert.doesNotMatch(error.message, /spar runs grant|Willow/);
      return true;
    });
    assert.throws(() => off.get('spar_request_run_access').run({ project: 'lake', reason: 'synthetic' }), error => {
      assert.ok(error.message.includes(grantCommand('Phone', 'lake')), error.message);
      clean(error.message);
      return true;
    });
    db.prepare('DELETE FROM connector_permissions WHERE account_id = ?').run(phone);
    assert.throws(() => selectProject(db, phone, 'lake', runScope), error => {
      assert.ok(error.message.includes(grantCommand('Phone', 'lake')), error.message);
      clean(error.message);
      return true;
    });
    ok('run tools mask stored runs, before paging, and the errors they raise');

    // The whole refusal is masked, and the mask can hide the rest of a line from a value onwards. So the
    // command or instruction comes first, and a project or connection name that looks like a password last.
    const kept = (call, needed) => assert.throws(call, error => {
      const message = redactor()(error.message);
      assert.ok(message.includes(needed), needed + ' | ' + message);
      assert.doesNotMatch(message, /hunter2x99/);
      return true;
    });
    const refusal = (who, project, options) => () => selectProject(db, who, project, runScope, options);
    setRunsEverywhere(db, account, false);
    const asker = addAccount(db, 'remote', 'Asker', at);
    ['Heron password="hunter2x99', 'Heron sshpass -p hunter2x99'].forEach((name, i) => {
      const id = 'heron' + i;
      addProject(db, name, '', at, at, id);
      grant(db, phone, id);
      grant(db, account, id);
      kept(() => off.get('spar_request_run_access').run({ project: id, reason: 'synthetic' }), grantCommand('Phone', id));
      kept(refusal(phone, id), grantCommand('Phone', id));
      kept(refusal(account, id, { local: true }), everywhereCommand('claude'));
      kept(() => requireGrant(db, asker, id), `spar grant "Asker" --project-id "${id}"`);
    });
    const odd = addAccount(db, 'remote', 'Phone password="hunter2x99', at);
    kept(refusal(odd), 'Use spar_list_projects');
    kept(refusal(odd, 'nowhere'), 'Use spar_list_projects');
    setRunsEverywhere(db, account, true);
    ok('a refusal keeps its command when a project or connection name looks like a password');

    // Short password words, more option names and a table that does not open the text, through the brief
    // and the search tools.
    const made = 'Qx7' + 'made-up' + '93Lm';
    const listing = ['hello', 'Name                           Value', '----                           -----',
      'DB_PASSWORD                    ' + made, ''].join('\r\n');
    addProject(db, 'Quince', '', at, at, 'quince');
    grant(db, account, 'quince');
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run('quince-chat', 'quince', 'Quince notes', at, at);
    db.prepare(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, imported_from, created_at)
      VALUES ('quince-segment', 'quince-chat', ?, 'quince', 'synthetic', ?)`).run(account, at);
    [`Quincunx tool --secret-key ${made} and DB_PASS=${made}`, `Quincunx user_pw=${made} {"ADMIN_PWD":"${made}"}`,
      'Quincunx ' + listing, 'Quincunx compass=north_west_1'].forEach((content, i) => db.prepare(`INSERT INTO messages
      (id, segment_id, native_id, position, role, content, created_at) VALUES (?, 'quince-segment', ?, ?, 'user', ?, ?)`)
      .run('quince-' + i, 'q' + i, i, content, at));
    require('../lib/hub/quarantine').release(db, 'quince-chat');
    const recalled = brief(db, { id: 'quince', name: 'Quince' }, account, 'quincunx', null, { connector: true });
    assert.equal(recalled.items.message_ids.length, 3, recalled.body);
    assert.ok(!recalled.body.includes(made), recalled.body);
    for (const remote of [false, true]) {
      const tools = createTools(db, { id: account, label: 'claude' }, { remote });
      const found = tools.get('spar_search_history').run({ query: 'quincunx', project: 'quince' });
      const read = tools.get('spar_get_messages').run({ conversation: 'quince-chat' });
      assert.equal(found.items.length, 4);
      for (const reply of [found, read]) assert.ok(!JSON.stringify(reply).includes(made), JSON.stringify(reply));
      assert.ok(JSON.stringify(read).includes('compass=north_west_1'));
    }
    ok('brief and search hide short password names, more option names and a later environment table');

    // This project's name is another project's ID, so a command with the name would grant the other one.
    addProject(db, 'lake', '', at, at, 'reed');
    grant(db, phone, 'reed');
    const reed = grantCommand('Phone', 'reed');
    const phoneTools = createTools(db, { id: phone, label: 'Phone', provider: 'remote' }, { remote: true, connector: { authorize: () => true } });
    const listed = phoneTools.get('spar_list_projects').run({}).items.find(item => item.id === 'reed');
    assert.equal(listed.name, 'lake');
    assert.ok(listed.runs_hint.includes(reed), listed.runs_hint);
    assert.throws(() => off.get('spar_request_run_access').run({ project: 'reed', reason: 'synthetic' }), error => {
      assert.ok(error.message.includes(`${reed}\nProject: "lake"`), error.message);
      return true;
    });
    assert.throws(() => selectProject(db, phone, 'reed', runScope), error => {
      assert.ok(error.message.includes('Runs are off for lake ') && error.message.includes(reed), error.message);
      return true;
    });
    // History grants follow the same rule, and a name that looks like a secret is only a masked label.
    const reader = addAccount(db, 'remote', 'Reader', at);
    assert.throws(() => requireGrant(db, reader, 'reed'), /Run: spar grant "Reader" --project-id "reed"\n"Reader" has no grant for project "lake"\.$/);
    assert.throws(() => requireGrant(db, reader, 'lake'), error => {
      assert.match(error.message, /Run: spar grant "Reader" --project-id "lake"\n"Reader" has no grant for project "Lake password=\[redacted\]"\.$/);
      return true;
    });
    const hubBefore = process.env.SPAR_HUB_DIR;
    process.env.SPAR_HUB_DIR = hub;
    try {
      const recall = chosen => prepareRecall({ ...chosen, repo: null, folder: tmp,
        players: [{ id: 'Reader', provider: 'remote' }], task: 'Question', matchId: null, code: false });
      assert.throws(() => recall({ projectId: 'lake' }), error => {
        assert.ok(error.message.endsWith('Run: spar grant "Reader" --project-id "lake"'), error.message);
        clean(error.message);
        return true;
      });
      // The bare word is the name of one project and the ID of another.
      assert.throws(() => recall({ selector: 'lake' }), error => {
        assert.match(error.message, /^Two projects match: "lake" \(--project-id "reed"\) has that name and .* \(--project-id "lake"\) has that ID\./);
        clean(error.message);
        return true;
      });
    } finally {
      if (hubBefore === undefined) delete process.env.SPAR_HUB_DIR; else process.env.SPAR_HUB_DIR = hubBefore;
    }
    ok('every suggested grant command names the project by ID and shows the masked name beside it');
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
