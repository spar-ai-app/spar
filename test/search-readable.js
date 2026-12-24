'use strict';

// A search works out the rows its reader may read once and starts from them. On a made-up hub where few
// messages are released, it answers exactly what asking the rule for every match answers, and asks it far
// less often. All data is made up.
const assert = require('node:assert/strict');
const path = require('node:path');
const { openHub, openHubReadOnly, addAccount, addProject, grant, transaction } = require('../lib/hub/store');
const search = require('../lib/hub/search');
const { markSaved } = require('../lib/hub/quarantine');
const recall = require('../lib/hub/recall');

const at = minutes => new Date(Date.UTC(2026, 8, 1) + minutes * 60000).toISOString();
// Common words, a name that appears next to itself and apart, and a rare one.
const words = ['garden', 'water', 'bed', 'seed', 'soil', 'plant', 'blue', 'lake', 'granite', 'path', 'the', 'and',
  'harvest', 'trellis', 'compost', 'shed', 'fence', 'rain', 'sun', 'stone'];

// Fills an empty hub with messages in pieces of every kind: the reader's own app chats, the same with a
// piece or a message that came from an import or another computer, spar matches with file copies, chat
// apps and coding sessions. About one message in ten is released. filler adds that many words of a large
// vocabulary to each message, for timing by hand.
function build(dir, size, filler = 0) {
  const db = openHub(dir);
  let seed = 7;
  const random = n => (seed = (seed * 48271) % 2147483647) % n;
  const tail = () => Array.from({ length: filler }, () => words[random(words.length)] +
    (random(3) ? '' : String.fromCharCode(97 + random(26), 97 + random(26)))).join(' ');
  const app = addAccount(db, 'claude', 'App');
  const coder = addAccount(db, 'claude-code', 'Coder');
  const phone = addAccount(db, 'remote', 'Phone');
  const projects = [addProject(db, 'Garden', '', at(0), at(0), 'garden'), addProject(db, 'Orchard', '', at(0), at(0), 'orchard')];
  for (const account of [app, coder, phone]) {
    for (const project of projects) grant(db, account, project);
    grant(db, account, null);
  }
  const conversation = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)');
  const segment = db.prepare(`INSERT INTO conversation_segments
    (id, conversation_id, provider_account_id, native_id, imported_from, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
  const message = db.prepare(`INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const trust = db.prepare("INSERT OR REPLACE INTO history_trust VALUES (?, 'synthetic', ?)");
  const localOnly = db.prepare('INSERT INTO local_only_messages VALUES (?)');
  const imported = db.prepare('INSERT INTO import_keys VALUES (?, ?, ?)');
  const synced = db.prepare("INSERT INTO sync_versions VALUES (?, ?, ?, 1, 'other-computer', 0, 'other-computer')");
  const revision = db.prepare('SELECT 1 FROM history_revision LIMIT 0');
  revision.all();
  const match = db.prepare("INSERT INTO matches (id, mode, raw_json) VALUES (?, 'chat', ?)");
  transaction(db, () => {
    for (let c = 0; c * 50 < size; c++) {
      const id = 'c' + c, piece = 's' + c;
      const kind = ['app', 'app-imported', 'app-synced', 'match', 'chat', 'code', 'code', 'code', 'code', 'code'][c % 10];
      const account = kind.startsWith('app') || kind === 'chat' ? app : coder;
      const from = kind.startsWith('app') ? 'spar-app' : { match: 'spar-match', chat: null, code: 'claude-code' }[kind];
      conversation.run(id, c % 7 === 0 ? null : projects[c % 2], `Chat ${c} ${words[c % words.length]}`, at(c), at(c));
      segment.run(piece, id, account, 'n' + c, from, at(c));
      if (from === 'spar-app') markSaved(db, piece, account);
      if (kind === 'app-imported') imported.run('segment', 'seg-' + c, piece);
      if (kind === 'app-synced') synced.run('conversation_segments', 'seg-' + c, piece);
      if (kind === 'match') match.run(id, JSON.stringify({ id, mode: 'chat', ...(c % 20 === 3 && { kind: 'plan' }) }));
      for (let p = 0; p < 50 && c * 50 + p < size; p++) {
        const key = `m${c}-${p}`;
        const text = Array.from({ length: 6 + random(14) }, () => words[random(words.length)]);
        if (random(40) === 0) text.push('Blue Lake');
        if (random(900) === 0) text.push('zebrafinch');
        message.run(key, piece, kind === 'match' && p % 9 === 0 ? 'artifact:' + key : 'native-' + key, p,
          p % 2 ? 'assistant' : 'user', filler ? text.join(' ') + ' ' + tail() : text.join(' '), at(c * 50 + p));
        trust.run(key, random(10) === 0 ? 'released' : 'quarantined');
        if (random(30) === 0) localOnly.run(key);
        if (kind === 'app' && p % 11 === 3) imported.run('message', 'msg-' + key, key);
        if (kind === 'app' && p % 13 === 5) synced.run('messages', 'msg-' + key, key);
      }
    }
  });
  db.close();
  return { app, coder, phone };
}

// The search tools' readers: a player, the owner's app with its own chats, and a chat app on a phone,
// which gets no file copies and nothing kept local.
const readers = ({ app, coder, phone }) => [
  ['a local account', coder, { releasedOnly: true }],
  ['an app with its own chats', app, { releasedOnly: true, ownChats: true, excludePlans: true }],
  ['a remote account', phone, { releasedOnly: true, artifacts: false, excludeLocalOnly: true }],
  ['a recall player with no plan turns', coder, { releasedOnly: true, excludePlans: true }]
];
const searches = [['garden water', {}], ['garden water', { project: 'Garden' }], ['gardne watr compost', {}],
  ['"blue lake" granite', {}], ['Where is Blue Lake', {}], ['zebrafinch', {}], ['harvest trellis', { offset: 10, limit: 5 }],
  ['soil', { count: true }], ['nothinghere', {}]];

// Runs every search for every reader both ways and compares the answers. measure wraps the fast run.
function compare(dir, accounts, ok = () => {}) {
  const db = openHubReadOnly(dir);
  const prepare = db.prepare.bind(db);
  // Runs of a statement that asks the release rule while going through the search index.
  let asked = 0;
  db.prepare = sql => {
    const statement = prepare(sql);
    if (!/messages_fts/.test(sql) || !/h\.trust = 'released'/.test(sql)) return statement;
    return { get: (...args) => { asked++; return statement.get(...args); },
      all: (...args) => { asked++; return statement.all(...args); } };
  };
  const answer = (account, query, options) => {
    const found = search.searchMessages(db, account, query, options);
    return options.count ? found : { found, more: found.more };
  };
  try {
    let most = 0, before = 0, hits = 0;
    for (const [who, account, rules] of readers(accounts)) {
      for (const [query, more] of searches) {
        const options = { includeAttachments: false, ...rules, ...more };
        search.settings.readableFirst = true;
        asked = 0;
        const fast = answer(account, query, options);
        most = Math.max(most, asked);
        search.settings.readableFirst = false;
        asked = 0;
        // The way before: the whole rule in every count and page query.
        const slow = answer(account, query, options);
        before = Math.max(before, asked);
        assert.deepEqual(fast, slow, `${who}: ${query} ${JSON.stringify(more)}`);
        if (!options.count) hits += fast.found.length;
      }
    }
    // The brief's history search, and the recall server's own connection, the same both ways.
    const both = run => [true, false].map(on => { search.settings.readableFirst = on; return run(); });
    for (const [account, how] of [[accounts.coder, {}], [accounts.coder, { connector: true }],
      [accounts.phone, { connector: true, remote: true }], [accounts.app, { connector: true, scope: { wide: true } }]]) {
      const [fast, slow] = both(() => recall.brief(db, { id: 'garden', name: 'Garden' }, account, 'water the blue lake garden harvest', null, how));
      assert.ok(fast.items.message_ids.length, 'the brief finds history');
      assert.deepEqual(fast, slow, 'brief ' + JSON.stringify(how));
    }
    const server = openHubReadOnly(dir);
    try {
      const pinned = recall.pinRecall(server, { id: accounts.coder, label: 'Coder' }, 'garden');
      for (const query of ['garden water', 'gardne watr compost', 'Where is Blue Lake', 'harvest trellis']) {
        const [fast, slow] = both(() => pinned.tools.get('spar_search_history').run({ query }));
        assert.ok(fast.items.length, 'the recall server finds ' + query);
        assert.deepEqual(fast, slow, 'recall server: ' + query);
      }
    } finally { server.close(); }
    assert.ok(before > 5, 'the way before asked the rule in every query: ' + before);
    assert.ok(hits > 100, 'the searches find something: ' + hits);
    assert.ok(most <= 1, 'only the page asks the rule through the index: ' + most);
    ok('a search over readable rows answers what asking every match answered, for every reader');
  } finally {
    search.settings.readableFirst = true;
    db.close();
  }
}

module.exports = { build, compare, readers, searches };
