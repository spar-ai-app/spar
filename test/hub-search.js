'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub, openHubReadOnly, isDefaultHubDir, isDefaultHubFile, projectByName, addAccount, addProject, grant } = require('../lib/hub/store');
const { createTools } = require('../lib/hub/mcp-tools');
const { maxPendingAliases } = require('../lib/hub/aliases');
const { searchMessages, searchMemory, capitalPair } = require('../lib/hub/search');
const planDetail = require('./plan-detail');

module.exports = function testSearch(db, cli, mcp, reader, date, ok, dir) {
  const downgrade = () => db.exec(`
    DROP TABLE aliases;
    DROP TABLE messages_vocab;
    DROP TABLE memory_entries_vocab;
    DROP INDEX IF EXISTS conversation_segments_account_source;
    DROP INDEX IF EXISTS messages_segment_created;
    DROP INDEX IF EXISTS import_runs_format_status;
    DROP INDEX IF EXISTS attachments_message;
    DROP TRIGGER sync_matches_INSERT;
    DROP TRIGGER sync_matches_UPDATE;
    DROP TRIGGER sync_matches_DELETE;
    DROP VIEW sync_identity_matches;
    DELETE FROM migrations WHERE version >= 8;
  `);
  const indexPages = () => db.prepare("SELECT name, rootpage FROM sqlite_schema WHERE name GLOB '*_fts_*' ORDER BY name").all();
  const pages = indexPages();
  const backups = () => fs.readdirSync(dir).filter(file => file.endsWith('.bak'));
  const oldBackups = backups();
  downgrade();
  // A read-only open (recall) refuses a version 7 hub with a clear message instead of a raw SQL error.
  assert.throws(() => openHubReadOnly(dir), /needs an upgrade before it can be read/);
  openHub(dir).close();
  assert.deepEqual(backups().filter(file => !file.includes('.pre-v7-')), oldBackups);
  assert.equal(backups().filter(file => file.includes('.pre-v7-')).length, 1);
  assert.deepEqual(indexPages(), pages);
  ok('hub upgrades version 7 with a quarantine backup and no search index rebuild');

  const visible = projectByName(db, 'X').id;
  const privateProject = projectByName(db, 'Y').id;
  const chat = cli('account', 'add', 'chatgpt', 'Search app').id;
  const coding = cli('account', 'add', 'claude-code', 'Search coding').id;

  function add(id, content, { account = chat, project = visible, source = 'app-export.json', status = 'verified', title = id } = {}) {
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, project, title, date, date);
    db.prepare(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, imported_from, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, id, account, id, source, date);
    db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
      VALUES (?, ?, 0, 'user', ?, ?)`).run(id, id, content, date);
    require('../lib/hub/quarantine').release(db, id);
    db.prepare(`INSERT INTO memory_entries (id, project_id, conversation_id, scope, kind, status, content, source_message_id, created_at, updated_at)
      VALUES (?, ?, ?, 'conversation', 'fact', ?, ?, ?, ?, ?)`).run(id, project, id, status, content, id, date, date);
  }

  add('company', 'Blue Lake Granite Supply. Granite Granite. Paint paint paint.');
  add('game', 'The game has blue lake walls.');
  add('single-word-game', 'Lake');
  add('code-name', 'Blue Lake Developments', { account: coding, source: 'coding.jsonl' });
  add('match-name', 'Blue Lake Granite Supply', { source: 'spar-match' });
  add('paint-project', 'Paint supplies and brushes.');
  add('joined', 'bluelake website');
  add('private-search', 'Blue Lake Granite Supply. Private stoneworks.', { project: privateProject });
  add('pending-search-memory', 'Paint and granite notes', { status: 'pending' });

  for (const search of [searchMessages, searchMemory]) {
    const find = query => search(db, reader, query);
    const name = find('Blue Lake Developments');
    assert.equal(name[0].provider, 'chatgpt');
    assert.equal(name[0].match, 'partial');
    assert.ok(name.some(row => row.conversation_id === 'code-name' && row.match === 'phrase'));
    assert.ok(name.some(row => row.conversation_id === 'company' && row.match === 'partial'));
    assert.ok(name.findIndex(row => row.conversation_id === 'company') < name.findIndex(row => row.conversation_id === 'single-word-game'));
    assert.ok(name.findIndex(row => row.conversation_id === 'game') < name.findIndex(row => row.conversation_id === 'match-name'));
    assert.equal(find('Blue Lake Granite Supply')[0].conversation_id, 'company');
    assert.equal(find('bluelake')[0].conversation_id, 'joined');
    assert.ok(find('bluelake').some(row => row.conversation_id === 'company' && row.match === 'fuzzy'));
    assert.ok(find('blue lake').some(row => row.conversation_id === 'joined' && row.match === 'fuzzy'));
    for (const query of ['granit', 'xranite', 'grnite', 'grannite', 'granife']) {
      assert.ok(find(query).some(row => row.conversation_id === 'company' && row.match === 'fuzzy'), query);
      assert.ok(find(query).every(row => row.conversation_id !== 'private-search'));
    }
    assert.ok(find('granite').every(row => row.excerpt.toLowerCase().includes('granite')));
    assert.equal(find('paint')[0].conversation_id, 'company');
  }

  // A phrase in a coding session outranks chats that hold one word of it, even for a name.
  add('ladder-code', 'Order the blue ladder from the depot.', { account: coding, source: 'coding.jsonl' });
  for (let i = 0; i < 12; i++) add('ladder-chat-' + i, 'The ladder is in the shed ' + i);
  // A chat with both words, but apart, is not the phrase.
  add('blue-shed-chat', 'The blue shed has a ladder.');
  // "filename" is common as typed in coding sessions, so its split "file name" does not make it a name.
  for (let i = 0; i < 3; i++) add('filename-code-' + i, 'Read the filename from the config ' + i, { account: coding, source: 'coding.jsonl' });
  add('file-name-chat', 'Which file name do you prefer?');
  // Joins with a stop word ("setup" from "set up") never make a name.
  add('setup-chat', 'The setup guide.');
  add('set-up-code', 'Set up the build server.', { account: coding, source: 'coding.jsonl' });
  // "cannot" splits into "can not", but halves of three letters do not make it a name.
  add('cannot-code', 'The build cannot start.', { account: coding, source: 'coding.jsonl' });
  add('cannot-chat', 'We can not start the build.');
  for (const search of [searchMessages, searchMemory]) {
    for (const query of ['blue ladder', 'Blue Ladder']) {
      const hits = search(db, reader, query);
      assert.deepEqual([hits[0].conversation_id, hits[0].match], ['ladder-code', 'phrase'], query);
    }
    assert.equal(search(db, reader, 'cannot')[0].conversation_id, 'cannot-code');
    const blue = search(db, reader, 'Blue Ladder', { limit: 100 });
    assert.ok(blue.findIndex(row => row.conversation_id === 'ladder-code') < blue.findIndex(row => row.conversation_id === 'blue-shed-chat'));
    const files = search(db, reader, 'filename', { limit: 100 });
    assert.ok(files[0].conversation_id.startsWith('filename-code-'), 'filename');
    assert.ok(files.findIndex(row => row.conversation_id === 'file-name-chat') > 2, 'filename chat came before the sessions');
    assert.equal(search(db, reader, 'set up')[0].conversation_id, 'set-up-code');
  }
  for (const text of ['Did I order it', 'Can I go', 'Should I paint', 'How To Fix The Build', 'Where is Paris']) {
    assert.equal(capitalPair(text), false, text);
  }
  for (const text of ['Blue Lake Developments', 'Re: Blue Lake', 'ask (Blue Lake) today', 'Should Blue Lake']) {
    assert.equal(capitalPair(text), true, text);
  }
  ok('hub ranks phrase matches above one-word and scattered-word chat matches, and only real names prefer chats');

  for (const search of [searchMessages, searchMemory]) {
    const find = query => search(db, reader, query);
    // Colons and carets in ordinary text are words, not FTS5 syntax.
    assert.ok(find('Re: Blue Lake').some(row => row.conversation_id === 'company'));
    assert.ok(find('Blue Lake 10:30').some(row => row.conversation_id === 'company'));
    assert.ok(find('https://example.com/bluelake').some(row => row.conversation_id === 'joined'));
    assert.ok(find('blue^lake').some(row => row.conversation_id === 'company'));
    assert.ok(find('"unfinished paint').some(row => row.conversation_id === 'company'));
    // A real column filter and strict syntax still work.
    assert.deepEqual(find('content: stoneworks'), []);
    assert.ok(find('content: paint').every(row => /paint/i.test(row.excerpt)));
    assert.ok(find('granite AND paint').length > 0);
    assert.throws(() => find('"'), /Invalid FTS5 search query/);
  }
  // Other database errors are reported as themselves.
  db.exec('DROP TABLE messages_vocab');
  try {
    assert.throws(() => searchMessages(db, reader, 'granit'), err => /messages_vocab/.test(err.message));
  } finally {
    db.exec("CREATE VIRTUAL TABLE messages_vocab USING fts5vocab(messages_fts, 'row')");
  }
  ok('hub treats colons and carets in plain text as words and reports only FTS5 syntax errors as invalid queries');

  // Spelling help depends only on what the reader can see. "stoneworks" exists only in project Y, so a
  // reader without that grant gets the same correction as for a word that is nowhere in the hub.
  add('near-spelling', 'stoneworkz quote');
  for (let i = 0; i < 10; i++) add('hidden-prefix-' + i, 'prefixqqa' + i, { project: privateProject });
  add('visible-prefix', 'prefixqqvisible');
  for (const search of [searchMessages, searchMemory]) {
    for (const query of ['stoneworks', 'stoneworkq']) {
      const hits = search(db, reader, query);
      assert.deepEqual(hits.map(row => [row.conversation_id, row.match]), [['near-spelling', 'fuzzy']], query);
    }
    assert.deepEqual(search(db, reader, 'prefixqq').map(row => row.conversation_id), ['visible-prefix']);
  }
  ok('hub spelling corrections and completions only consider words the reader can see');

  const [proposal, historyBefore, memoryBefore] = mcp('Reader', [
    ['propose_alias', { name: 'Stygian Nickname', other_name: 'Blue Lake Granite Supply' }],
    ['search_history', { query: 'Stygian Nickname' }],
    ['search_memory', { query: 'Stygian Nickname' }]
  ]);
  assert.equal(proposal.status, 'pending');
  assert.equal(historyBefore.total, 0);
  assert.equal(memoryBefore.total, 0);
  const [pending] = cli('alias', 'list');
  assert.equal(pending.status, 'pending');
  assert.equal(cli('alias', 'verify', pending.id).status, 'verified');
  const { id } = cli('alias', 'add', 'Vendor Handle', 'Stygian Nickname');
  add('nickname', 'Stygian Nickname contact.');

  for (const tool of ['search_history', 'search_memory']) {
    const [first, second, reverse] = mcp('Reader', [
      [tool, { query: 'vendor handle', limit: 1 }],
      [tool, { query: 'vendor handle', offset: 1 }],
      [tool, { query: 'blue lake granite supply' }]
    ]);
    assert.ok(first.has_more);
    assert.equal(first.total, second.total);
    assert.equal(first.total, first.items.length + second.items.length);
    const hits = [...first.items, ...second.items];
    assert.ok(hits.some(row => row.conversation_id === 'company' && row.match === 'fuzzy'));
    assert.ok(hits.every(row => row.conversation_id !== 'private-search'));
    assert.ok(reverse.items.some(row => row.conversation_id === 'nickname' && row.match === 'fuzzy'));
  }
  const remote = createTools(db, { id: reader }, { remote: true });
  assert.equal(remote.has('spar_propose_alias'), false);
  assert.equal(createTools(db, { id: reader }).has('spar_propose_alias'), true);
  const proposer = createTools(db, { id: coding, label: 'Search coding' }).get('spar_propose_alias');
  for (let i = 0; i < maxPendingAliases; i++) proposer.run({ name: 'Flood name ' + i, other_name: 'Flood other ' + i });
  assert.throws(() => proposer.run({ name: 'One more', other_name: 'Name too many' }), /already has 100 alias proposals waiting/);
  db.prepare('DELETE FROM aliases WHERE proposed_by = ?').run(coding);
  assert.equal(proposer.run({ name: 'One more', other_name: 'Name too many' }).status, 'pending');
  db.prepare('DELETE FROM aliases WHERE proposed_by = ?').run(coding);
  assert.ok(remote.get('spar_search_memory').run({ query: 'paint' }).items
    .every(row => row.conversation_id !== 'pending-search-memory'));
  assert.ok(remote.get('spar_search_history').run({ query: 'vendor handle' }).items
    .every(row => row.conversation_id !== 'private-search'));

  const [cliHit] = cli('memory', 'search', 'paint', '--as', 'Reader');
  assert.deepEqual([cliHit.conversation_id, cliHit.match], ['company', 'exact']);
  assert.equal(cli('alias', 'remove', id).id, id);
  assert.equal(searchMessages(db, reader, 'vendor handle').length, 0);
  ok('hub CLI and MCP rank forgiving matches and expand verified alias groups within account grants');
  ok('hub offers alias proposals to local connections only and caps waiting proposals per account');

  const matchPlayer = cli('account', 'add', 'openai', 'Search match player').id;
  add('rare-spelling', 'Lark shop.');
  add('email-draft', 'Could you revise the email to Blue Lake Granite Supply?', { title: 'Supplier email draft' });
  add('generic-concrete', 'Granite delivery quote for the patio.');
  for (let i = 0; i < 12; i++) {
    add('build-notes-' + i, 'Blue Lake Developments bluelake', {
      account: i % 2 ? coding : matchPlayer, source: i % 2 ? 'coding.jsonl' : 'spar-match'
    });
  }
  for (const search of [searchMessages, searchMemory]) {
    const corrections = search(db, reader, 'Lak', { limit: 100 });
    assert.equal(corrections[0].match, 'fuzzy');
    assert.notEqual(corrections[0].conversation_id, 'rare-spelling');
    assert.ok(corrections.some(row => row.conversation_id === 'rare-spelling'));
    for (const query of ['Blue Lake Developments', 'bluelake', 'Blue Lak Granite']) {
      const hits = search(db, reader, query, { limit: 100 });
      assert.ok(hits.some(row => row.conversation === 'Supplier email draft'), query);
      const email = hits.findIndex(row => row.conversation_id === 'email-draft');
      const codingHit = hits.findIndex(row => row.conversation_id.startsWith('build-notes-'));
      assert.ok(codingHit > email, query);
      assert.equal(new Set(hits.map(row => row.conversation_id)).size, hits.length);
      assert.equal(search(db, reader, query, { count: true }), hits.length);
      if (query === 'Blue Lak Granite') {
        assert.equal(hits[email].match, 'fuzzy');
        // The corrected name outranks chats that only share the generic word.
        assert.ok(email < hits.findIndex(row => row.conversation_id === 'generic-concrete'), 'Lak was not corrected to Lake');
      }
    }
  }
  ok('hub ranks business chats above coding and match transcripts for all three reported names');

  add('crypto-chat', 'Blue skies for Bitcoin, one trader said. Several developments this week, and the lake house finally sold.');
  add('main-st', 'Main St project: blue tile, granite pour, granite curing and granite finish.');
  add('drafting', 'Drafting assistant: model the blue edge of the granite slab.');
  const place = (hits, id) => {
    const index = hits.findIndex(row => row.conversation_id === id);
    return index < 0 ? Infinity : index;
  };
  const checkTypo = (search, label) => {
    const hits = search(db, reader, 'Blue Lak Granite', { limit: 100 });
    for (const generic of ['main-st', 'drafting', 'generic-concrete']) {
      assert.ok(place(hits, 'email-draft') < place(hits, generic), label + ': ' + generic);
    }
    assert.match(hits[0].excerpt, /blue lake granite/i, label);
    assert.equal(hits[place(hits, 'email-draft')].match, 'fuzzy', label);
  };
  for (const search of [searchMessages, searchMemory]) {
    const hits = search(db, reader, 'Blue Lake Developments', { limit: 100 });
    assert.equal(hits[place(hits, 'crypto-chat')].match, 'exact');
    assert.ok(place(hits, 'email-draft') < place(hits, 'crypto-chat'), 'scattered words outranked the phrase Blue Lake');
    assert.notEqual(hits[0].conversation_id, 'crypto-chat');
    checkTypo(search, 'Lak missing');
  }
  // A hub may hold a few real "Lak" words (a person's name), so Lak is in the vocabulary but rare next to Lake.
  add('lak-name', 'Lak said the delivery is late.');
  for (const search of [searchMessages, searchMemory]) {
    checkTypo(search, 'Lak rare');
    assert.equal(search(db, reader, 'Lak')[0].conversation_id, 'lak-name');
  }
  ok('hub ranks neighbouring query words above scattered ones and corrects Lak beside Blue and Granite');

  // The owner's hub: one ChatGPT thread about the company, many coding sessions and match transcripts
  // that hold the literal name, and chats that share single words.
  const ownerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-owner-search-'));
  const owner = openHub(ownerDir);
  try {
    const work = addProject(owner, 'Work');
    const me = addAccount(owner, 'codex', 'Me');
    grant(owner, me, work);
    const gpt = addAccount(owner, 'chatgpt', 'ChatGPT');
    const code = addAccount(owner, 'claude-code', 'Claude Code');
    const player = addAccount(owner, 'openai', 'codex');
    const put = (id, content, account = gpt, source = 'conversations.json', title = id) => {
      owner.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, work, title, date, date);
      owner.prepare(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, imported_from, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(id, id, account, id, source, date);
      owner.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
        VALUES (?, ?, 0, 'user', ?, ?)`).run(id, id, content, date);
      owner.prepare(`INSERT INTO memory_entries (id, project_id, conversation_id, scope, kind, status, content, source_message_id, created_at, updated_at)
        VALUES (?, ?, ?, 'conversation', 'fact', 'verified', ?, ?, ?, ?)`).run(id, work, id, content, id, date, date);
    };
    put('email-draft', 'Could you revise the email to Blue Lake Granite Supply about the invoice?', gpt, 'conversations.json', 'Supplier email draft');
    for (let i = 0; i < 24; i++) {
      put('session-' + i, 'Deploy notes for Blue Lake Developments: bluelake site build ' + i,
        i % 2 ? code : player, i % 2 ? 'session.jsonl' : 'spar-match');
    }
    put('crypto', 'Blue skies for Bitcoin, one trader said. Several developments this week, and the lake house finally sold.');
    put('main-st', 'Main St project: blue tile, granite pour, granite curing and granite finish.');
    put('drafting', 'Drafting assistant: model the blue edge of the granite slab.');
    put('patio', 'Granite delivery quote for the patio.');
    put('housing', 'Housing developments near the river.');
    put('lak-name', 'Lak said the delivery is late.');
    for (const search of [searchMessages, searchMemory]) {
      for (const query of ['Blue Lake Developments', 'bluelake', 'Blue Lak Granite']) {
        for (const limit of [10, 20]) {
          const hits = search(owner, me, query, { limit });
          assert.equal(hits[0].conversation, 'Supplier email draft', `${query} (limit ${limit})`);
          assert.equal(hits.length, limit, query);
        }
      }
      // The chat with the three words scattered comes after every session that holds the literal name.
      const name = search(owner, me, 'Blue Lake Developments', { limit: 100 });
      const crypto = name.findIndex(row => row.conversation_id === 'crypto');
      const sessions = name.map((row, index) => row.conversation_id.startsWith('session-') ? index : -1).filter(index => index >= 0);
      assert.equal(sessions.length, 24);
      assert.ok(crypto > Math.max(...sessions), 'a scattered-words chat outranked a session with the phrase');
    }
    require('../lib/hub/quarantine').release(owner, null, 'export');
    const [history] = createTools(owner, { id: me }).get('spar_search_history').run({ query: 'bluelake' }).items;
    assert.equal(history.conversation, 'Supplier email draft');

    // Capitalized "Blue Lake" is a name, and a chat that only says "bluelake" holds it through the
    // joined spelling, so it comes before the sessions.
    put('bluelake-chat', 'The quote is on bluelake.example now.');
    // For "The Blue Lake", a chat saying "the blue part" shares only a stop word and one name word.
    put('blue-part-chat', 'The blue part is the wait.');
    put('the-lake-session', 'Ship the Blue Lake order today.', code, 'session.jsonl');
    for (const search of [searchMessages, searchMemory]) {
      const pair = search(owner, me, 'Blue Lake', { limit: 100 });
      const joined = pair.findIndex(row => row.conversation_id === 'bluelake-chat');
      assert.ok(joined >= 0 && pair.every((row, index) => !row.conversation_id.startsWith('session-') || index > joined),
        'a chat with the joined spelling came after the sessions');
      const the = search(owner, me, 'The Blue Lake', { limit: 100 });
      const session = the.findIndex(row => row.conversation_id === 'the-lake-session');
      const part = the.findIndex(row => row.conversation_id === 'blue-part-chat');
      assert.ok(session >= 0 && (part < 0 || session < part), 'a stop-word pair made "the blue part" hold The Blue Lake');
    }

    // Both "codebase" and "code base" pass visibleCap (500). The typed word is more common, so it is an
    // ordinary word and the sessions come first instead of the chats.
    owner.exec('BEGIN');
    for (let i = 0; i < 520; i++) put('codebase-session-' + i, 'Open the codebase now ' + i, code, 'session.jsonl');
    for (let i = 0; i < 510; i++) put('code-base-chat-' + i, 'The code base is large ' + i);
    owner.exec('COMMIT');
    for (const search of [searchMessages, searchMemory]) {
      const hits = search(owner, me, 'codebase', { limit: 20 });
      assert.ok(hits.every(row => row.conversation_id.startsWith('codebase-session-')), 'codebase chats came before the sessions');
    }
  } finally {
    owner.close();
    fs.rmSync(ownerDir, { recursive: true, force: true });
  }
  ok('hub puts the Supplier email draft chat first for Blue Lake Developments, bluelake and Blue Lak Granite');
  ok('hub name checks ignore stop-word pairs, keep joined spellings for capitalized names, and do not tie at the count cap');

  // Expansion runs only when literal matches leave the page short.
  add('shopping-chat', 'Shopping list for Friday.');
  for (const search of [searchMessages, searchMemory]) {
    const full = search(db, reader, 'shop', { limit: 1 });
    assert.deepEqual(full.map(row => row.match), ['exact']);
    assert.equal(search(db, reader, 'shop', { limit: 1, count: true }), 1);
    assert.ok(search(db, reader, 'shop', { limit: 10 }).some(row => row.match === 'fuzzy'));
    // Without expansion, all words apart are labelled exact, never phrase.
    const apart = search(db, reader, 'lake blue', { limit: 3 });
    assert.equal(apart.length, 3);
    assert.ok(apart.every(row => row.match === 'exact'), JSON.stringify(apart.map(row => row.match)));
  }
  ok('hub skips spelling and prefix expansion when literal matches fill the page');

  // More than 32 hidden words share a prefix and are more common than the one visible word.
  for (let i = 0; i < 40; i++) {
    for (let j = 0; j < 2; j++) add(`hidden-hh-${i}-${j}`, 'prefixhhh' + i, { project: privateProject });
  }
  add('visible-hh', 'prefixhhvisible');
  for (const search of [searchMessages, searchMemory]) {
    assert.deepEqual(search(db, reader, 'prefixhh').map(row => row.conversation_id), ['visible-hh']);
  }
  ok('hub prefix completions keep looking past hidden words until visible ones are found');

  // The memory-mapped read speed-up is for the real default folder only, not one reached by a symlink.
  const realHub = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-real-hub-')));
  const linkedHub = realHub + '-link';
  const linkedFileHub = realHub + '-file-link';
  try {
    assert.equal(isDefaultHubDir(realHub, realHub), true);
    assert.equal(isDefaultHubDir(path.join(realHub, 'missing'), path.join(realHub, 'missing')), false);
    let linked = true;
    try { fs.symlinkSync(realHub, linkedHub, 'dir'); }
    catch (err) { if (err.code !== 'EPERM') throw err; linked = false; }
    if (linked) assert.equal(isDefaultHubDir(linkedHub, linkedHub), false);
    // A spar.db that is itself a symlink into another folder does not count either.
    const realFile = path.join(realHub, 'spar.db');
    fs.writeFileSync(realFile, '');
    assert.equal(isDefaultHubFile(realFile, realHub), true);
    fs.mkdirSync(linkedFileHub);
    let fileLinked = true;
    try { fs.symlinkSync(realFile, path.join(linkedFileHub, 'spar.db'), 'file'); }
    catch (err) { if (err.code !== 'EPERM') throw err; fileLinked = false; }
    if (fileLinked) assert.equal(isDefaultHubFile(path.join(linkedFileHub, 'spar.db'), linkedFileHub), false);
  } finally {
    try { fs.unlinkSync(linkedHub); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    fs.rmSync(linkedFileHub, { recursive: true, force: true });
    fs.rmSync(realHub, { recursive: true, force: true });
  }
  ok('hub maps database pages only for the default folder and database file reached without symlinks');

  db.exec('BEGIN');
  db.prepare(`
    WITH RECURSIVE ids(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM ids WHERE n < 50000)
    INSERT INTO messages (id, segment_id, position, role, content, created_at)
    SELECT 'search-load-' || n, 'build-notes-0', n, 'user',
      'Blue Lake Developments bluelake granite sample' || n || '. What did we do about the order? ' ||
      hex(zeroblob(1024)), ?
    FROM ids
  `).run(date);
  db.exec('COMMIT');
  require('../lib/hub/quarantine').release(db, 'build-notes-0');
  const prepare = db.prepare;
  const checked = new Set();
  const indexedSearch = work => {
    let usedFts = false;
    db.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      const fts = /\bmessages_fts\b/i.test(sql);
      const attachments = /\bFROM attachments\b/i.test(sql);
      return new Proxy(statement, {
        get(target, method) {
          const value = target[method];
          if (method !== 'all' && method !== 'get') return value;
          return (...params) => {
            usedFts ||= fts;
            if (!checked.has(sql)) {
              const plan = prepare.call(db, 'EXPLAIN QUERY PLAN ' + sql).all(...params).map(planDetail);
              assert.ok(!plan.some(line => /^SCAN (?:m|messages|attachments)\b/i.test(line)), plan.join('\n'));
              if (fts) {
                // FTS5's M constraint is a MATCH posting lookup. A virtual table scan alone proves neither.
                const scans = plan.filter(line => /\bSCAN messages_fts VIRTUAL TABLE INDEX\b/i.test(line));
                assert.ok(scans.length > 0 && scans.every(line => /:[^ ]*M\d/.test(line)), plan.join('\n'));
              }
              if (attachments) assert.ok(plan.some(line => /^SEARCH attachments USING INDEX /i.test(line)), plan.join('\n'));
              checked.add(sql);
            }
            return value.apply(target, params);
          };
        }
      });
    };
    try {
      const result = work();
      assert.ok(usedFts, 'Search did not execute an FTS query');
      return result;
    } finally { db.prepare = prepare; }
  };

  const queries = ['Blue Lake Developments', 'bluelake', 'Blue Lak Granite'];
  for (const query of queries) {
    const hits = indexedSearch(() => searchMessages(db, reader, query));
    assert.ok(hits.some(row => row.conversation === 'Supplier email draft'), query);
  }
  ok('hub searches 50,000 messages through the FTS index');

  // An MCP page with a full first page also reports the total, without doing the search twice.
  const history = createTools(db, { id: reader }).get('spar_search_history');
  for (const query of queries) {
    const result = indexedSearch(() => history.run({ query }));
    assert.equal(result.total, indexedSearch(() => searchMessages(db, reader, query, { limit: 20, count: true })), query);
    assert.ok(result.has_more, query);
  }
  // A limit above the 100-row cap still gives the full total.
  const capped = indexedSearch(() => history.run({ query: 'bluelake', limit: 150 }));
  assert.equal(capped.items.length, 100);
  assert.ok(capped.total >= 50000 && capped.has_more);
  ok('hub MCP search_history returns indexed results and totals over 50,000 messages');

  // Every loaded message holds what, did, we, about and the. The first query has no literal match, so
  // it expands. The second fills the page literally. Both count as an MCP page does.
  for (const [query, expected] of [['what did we say about the meeting', 'meeting-chat'], ['what did we do about the order', null]]) {
    if (expected) add(expected, 'Notes from the meeting with the supplier.');
    const hits = indexedSearch(() => searchMessages(db, reader, query, { limit: 20 }));
    const total = indexedSearch(() => searchMessages(db, reader, query, { limit: 20, count: true }));
    if (expected) assert.equal(hits[0].conversation_id, expected, query);
    else assert.ok(total >= 50000 && hits.every(row => row.match === 'phrase'), query);
  }
  ok('hub uses the FTS index for stop-word-heavy searches over 50,000 messages');

  // Sixty-six unique one-edit candidates exist. The expansion admits at most 64.
  const base = 'zzsequence';
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  const variants = [];
  for (let i = 0; variants.length < 66; i++) {
    for (const letter of alphabet) {
      if (letter === base[i]) continue;
      variants.push(base.slice(0, i) + letter + base.slice(i + 1));
      if (variants.length === 66) break;
    }
  }
  variants.forEach((variant, i) => add('vocab-' + i, variant));
  for (let i = 0; i < 10; i++) add('prefix-' + i, 'prefixzzword' + i);
  for (const search of [searchMessages, searchMemory]) {
    assert.equal(search(db, reader, base, { count: true }), 64);
    assert.equal(search(db, reader, 'prefixzz', { count: true }), 8);
  }
  ok('hub caps vocabulary candidates even when more one-letter variants are indexed');
};
