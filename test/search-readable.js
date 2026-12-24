'use strict';

// A search works out the rows its reader may read once and starts from them. On a made-up hub where few
// messages are released, it answers exactly what asking the rule for every match answers, and asks it far
// less often. All data is made up.
const assert = require('node:assert/strict');
const fs = require('node:fs');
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

// Two projects of which each connection may see one: a private bridge narrowed by its temporary views, a
// recall server, and the owner's app with its own chats and no grant for the second. Some chats are held
// whole. Rows, count, has_more and the second page are those of asking every match.
function scoped(dir, accounts, ok = () => {}) {
  const writer = openHub(dir);
  writer.prepare("DELETE FROM access_grants WHERE provider_account_id = ? AND project_id = 'orchard'").run(accounts.app);
  const heldChats = [4, 14, 22].map(c => 'c' + c);
  for (const c of [4, 14, 22]) writer.prepare("UPDATE history_trust SET trust = 'quarantined' WHERE message_id LIKE ?").run(`m${c}-%`);
  writer.close();
  // The private bridge opens only the hub named as the real one.
  const { storage } = require('../lib/remote/state');
  const named = process.env.SPAR_HUB_DIR;
  process.env.SPAR_HUB_DIR = fs.realpathSync(dir);
  let bridge;
  try { bridge = storage().openPrivate(process.env.SPAR_HUB_DIR, 'garden', false, true, false).db; }
  finally {
    if (named === undefined) delete process.env.SPAR_HUB_DIR;
    else process.env.SPAR_HUB_DIR = named;
  }
  const app = openHubReadOnly(dir);
  const server = openHubReadOnly(dir);
  const truth = openHubReadOnly(dir);
  try {
    recall.pinRecall(server, { id: accounts.coder, label: 'Coder' }, 'garden');
    const released = truth.prepare("SELECT 1 FROM history_trust WHERE message_id = ? AND trust = 'released'");
    const foreign = truth.prepare(`SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = ?
      UNION SELECT 1 FROM sync_versions WHERE entity = 'messages' AND id = ?`);
    const remote = { releasedOnly: true, artifacts: false, excludeLocalOnly: true };
    const connections = [
      ['a narrowed bridge', bridge, accounts.phone, remote],
      ['a recall server', server, accounts.coder, { ...remote, excludePlans: true }],
      ['an app with its own chats', app, accounts.app, { releasedOnly: true, ownChats: true, excludePlans: true }]
    ];
    for (const [who, db, account, rules] of connections) {
      let rows = 0, second = 0, own = 0;
      for (const query of ['water', 'garden water', 'gardne watr compost', 'Where is Blue Lake', 'harvest trellis']) {
        for (const more of [{ limit: 5 }, { limit: 5, offset: 5 }, { limit: 100 }, { count: true }, { project: 'Orchard' }]) {
          const options = { includeAttachments: false, ...rules, ...more };
          const [fast, slow] = [true, false].map(on => {
            search.settings.readableFirst = on;
            const found = search.searchMessages(db, account, query, options);
            return options.count ? found : { found, more: found.more };
          });
          const what = `${who}: ${query} ${JSON.stringify(more)}`;
          assert.deepEqual(fast, slow, what);
          if (options.count) continue;
          if (more.project) assert.deepEqual(fast.found, [], what);
          if (more.offset) second += fast.found.length;
          for (const hit of fast.found) {
            rows++;
            assert.notEqual(hit.project, 'Orchard', what);
            assert.ok(!heldChats.includes(hit.conversation_id), what + ' shows a held chat');
            if (released.get(hit.message_id)) continue;
            // Unreleased: only the app's own chats, and nothing in them that came from elsewhere.
            assert.ok(rules.ownChats && Number(hit.conversation_id.slice(1)) % 10 === 0 &&
              !foreign.get(hit.message_id, hit.message_id), what + ' shows ' + hit.message_id);
            own++;
          }
        }
      }
      assert.ok(rows > 50 && second > 5, `${who} finds rows on both pages: ${rows}, ${second}`);
      assert.equal(own > 0, Boolean(rules.ownChats), who);
    }
    ok('narrowed connections answer as asking every match did, and show no held or unreleased chat');
  } finally {
    search.settings.readableFirst = true;
    for (const db of [bridge, app, server, truth]) db.close();
  }
}

// The child masks what the parent would: the values of secret variables in its environment, in a search
// and in a brief. The value has no shape that any other rule knows.
async function masked(dir, accounts, ok = () => {}) {
  const value = 'harvest-moon-over-the-shed';
  const writer = openHub(dir);
  writer.prepare("UPDATE messages SET content = 'quince ' || ? WHERE id = 'm4-1'").run(value);
  writer.prepare("INSERT OR REPLACE INTO history_trust VALUES ('m4-1', 'synthetic', 'released')").run();
  writer.close();
  const searchProcess = require('../lib/hub/search-process');
  const db = openHubReadOnly(dir);
  const ask = () => searchProcess.apart(db, { kind: 'search', name: 'spar_search_history', args: { query: 'quince' },
    accountId: accounts.coder, remote: false });
  const named = process.env.FIXTURE_API_TOKEN;
  // Its own limit and no hook: a caller that tests slow searches leaves those set.
  const before = { ...searchProcess.settings };
  Object.assign(searchProcess.settings, { ms: 10_000, execArgv: [], execPath: process.execPath });
  try {
    delete process.env.FIXTURE_API_TOKEN;
    assert.ok(JSON.stringify(await ask()).includes(value), 'without the variable the value is ordinary text');
    process.env.FIXTURE_API_TOKEN = value;
    const found = JSON.stringify(await ask());
    assert.ok(found.includes('[redacted]') && !found.includes(value), found);
    const brief = await searchProcess.apart(db, { kind: 'brief',
      args: [{ id: 'garden', name: 'Garden' }, accounts.coder, 'quince', null] });
    assert.ok(brief.body.includes('[redacted]') && !brief.body.includes(value), brief.body);
    ok('the search child masks the secrets of its environment');
  } finally {
    Object.assign(searchProcess.settings, before);
    if (named === undefined) delete process.env.FIXTURE_API_TOKEN;
    else process.env.FIXTURE_API_TOKEN = named;
    db.close();
  }
}

// A disk too full for the index: the hub opens without it, and the error SQLite gave is the one seen.
function full(dir, ok = () => {}) {
  const { DatabaseSync } = require('node:sqlite');
  const quarantine = require('../lib/hub/quarantine');
  const writer = new DatabaseSync(path.join(dir, 'spar.db'));
  // No free page is left for the index to reuse.
  writer.exec('DROP INDEX messages_readable; VACUUM');
  writer.close();
  const install = quarantine.installIndex;
  const errors = [];
  quarantine.installIndex = db => {
    const { page_count } = db.prepare('PRAGMA page_count').get();
    db.exec('PRAGMA max_page_count = ' + page_count);
    try { install(db); } catch (error) {
      errors.push(error.errcode);
      throw error;
    } finally { db.exec('PRAGMA max_page_count = 1073741823'); }
  };
  const indexed = db => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'messages_readable'").get());
  try {
    const db = openHub(dir);
    assert.deepEqual(errors.map(code => code & 255), [13], 'SQLITE_FULL');
    assert.ok(!indexed(db));
    db.close();
  } finally { quarantine.installIndex = install; }
  const db = openHub(dir);
  assert.ok(indexed(db), 'the next open with room adds it');
  db.close();
  ok('a disk too full for the index leaves the hub open without it');
}

// Every statement that builds or uses the readable rows, asked for its plan. A table read of messages
// there reads each message whole, since created_at stands behind its content.
function covered(dir, accounts, ok = () => {}) {
  const messageReads = plan => plan.filter(line => /^(SCAN|SEARCH) m(essages)?( |$)/.test(line));
  const seen = { built: 0, used: 0 };
  const watch = (db, builtFrom = /./) => {
    const prepare = db.prepare.bind(db);
    db.prepare = sql => {
      const statement = prepare(sql);
      const builds = /INSERT INTO temp\.search_readable/.test(sql);
      // The page query reads the few rows it shows, so it is not one of these.
      if (!builds && (!/temp\.search_readable/.test(sql) || /snippet\(/.test(sql))) return statement;
      const check = args => {
        const plan = prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail);
        const reads = messageReads(plan);
        if (builds) {
          assert.ok(reads.length, 'the set reads messages: ' + plan.join(' | '));
          seen.built++;
        } else seen.used++;
        for (const line of reads) assert.match(line, builds ? /USING COVERING INDEX/ : /^$/, plan.join(' | '));
      };
      // messageSource is rewritten by its text. A change to it that the rewrite misses shows here.
      if (builds) {
        assert.doesNotMatch(sql, /^\s*JOIN /m, 'every join of the set is a CROSS JOIN');
        assert.match(sql, builtFrom);
      }
      return { run: (...args) => { check(args); return statement.run(...args); },
        get: (...args) => { check(args); return statement.get(...args); },
        all: (...args) => { check(args); return statement.all(...args); } };
    };
    return db;
  };
  const db = watch(openHubReadOnly(dir));
  // The set is held in memory, so a search needs no temporary folder.
  assert.equal(db.prepare('PRAGMA temp_store').get().temp_store, 2, 'temporary tables of a search are kept in memory');
  const server = openHubReadOnly(dir);
  try {
    for (const [, account, rules] of readers(accounts)) {
      for (const [query, more] of [...searches, ['garden water', { since: at(10), until: at(2000) }]]) {
        search.searchMessages(db, account, query, { includeAttachments: false, ...rules, ...more });
      }
    }
    for (const [account, how] of [[accounts.coder, {}], [accounts.coder, { connector: true }],
      [accounts.phone, { connector: true, remote: true }], [accounts.app, { connector: true, scope: { wide: true } }]]) {
      recall.brief(db, { id: 'garden', name: 'Garden' }, account, 'water the blue lake garden harvest', null, how);
    }
    const pinned = recall.pinRecall(server, { id: accounts.coder, label: 'Coder' }, 'garden');
    watch(server, /CROSS JOIN main\.conversations c\b/);
    const elsewhere = seen.built;
    assert.ok(pinned.tools.get('spar_search_history').run({ query: 'garden water' }).items.length);
    assert.ok(seen.built > elsewhere, 'the recall server builds the set too');
    assert.ok(seen.built > 30 && seen.used > 30, JSON.stringify(seen));
    ok('the readable rows are built from indexes alone and no step on the way reads a message');
  } finally {
    server.close();
    db.close();
  }
}

// A hub without the index, as a read-only open finds one before a writer added it, answers the same.
function unindexed(dir, accounts, ok = () => {}) {
  const ask = () => {
    const db = openHubReadOnly(dir);
    try {
      return readers(accounts).flatMap(([, account, rules]) => searches.map(([query, more]) =>
        search.searchMessages(db, account, query, { includeAttachments: false, ...rules, ...more })));
    } finally { db.close(); }
  };
  const indexed = ask();
  const { DatabaseSync } = require('node:sqlite');
  const writer = new DatabaseSync(path.join(dir, 'spar.db'));
  writer.exec('DROP INDEX messages_readable');
  writer.close();
  assert.deepEqual(ask(), indexed);
  openHub(dir).close();
  const db = openHubReadOnly(dir);
  try {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'messages_readable'").get(), 'a writer adds it again');
  } finally { db.close(); }
  ok('a hub without the covering index still searches, and the next writer adds it');
}

module.exports = { masked, scoped, full, covered, unindexed, build, compare, readers, searches };
