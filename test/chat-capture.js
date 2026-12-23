'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { addAccount, addProject, grant, openHub } = require('../lib/hub/store');
const { runHub } = require('../lib/hub/cli');
const { runOwner } = require('../lib/hub/run-owner');
const { instructions, initialize, historyScope, saveEveryReply, chatsProject, chatsId } = require('../lib/hub/runs');
const { createTools } = require('../lib/hub/mcp-tools');
const { callTool } = require('../lib/hub/mcp');
const planDetail = require('./plan-detail');

module.exports = function testChatCapture(ok = console.log) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-chat-capture-'));
  const vars = { HOME: root, USERPROFILE: root, SPAR_HUB_DIR: path.join(root, 'hub') };
  const previous = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  Object.assign(process.env, vars);
  let db;
  try {
    const sqliteArgs = process.execArgv.filter(arg => arg === '--experimental-sqlite');
    const cli = (...args) => spawnSync(process.execPath, [...sqliteArgs, path.join(__dirname, '../bin/spar.js'), ...args], {
      env: { ...process.env, SPAR_PLAYER: '1' }, encoding: 'utf8'
    });
    const help = cli('--help');
    assert.equal(help.status, 0, help.stderr || help.stdout);
    assert.doesNotMatch(help.stderr + help.stdout, /history capture exports/);

    db = openHub();
    const accountId = addAccount(db, 'claude', 'Claude A');
    const chatgptId = addAccount(db, 'chatgpt', 'ChatGPT A');

    assert.throws(() => runHub(['history', 'capture', 'exports', '--as', 'Claude A'], () => {}),
      /supports claude-code, codex and gemini/);

    let status;
    assert.equal(runHub(['hub', 'status'], output => { status = JSON.parse(output); }), 0);
    assert.equal(status.accounts, undefined);

    // One-time migration turns save-every-reply ON only for existing history-write grants,
    // default OFF for new accounts, spar runs save-every-reply toggles it, and position+content dedupes.
    // Simulate a pre-migration hub that already has connector_permissions and connector_run_leases
    // before connector_save_every_reply existed.
    chatsProject(db);
    db.exec(`
      CREATE TABLE connector_permissions (
        account_id TEXT REFERENCES provider_accounts(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        scope TEXT, PRIMARY KEY(account_id, project_id, scope)
      );
      CREATE TABLE connector_run_settings (key TEXT PRIMARY KEY);
      CREATE TABLE connector_runs (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, project_id TEXT NOT NULL,
        plan TEXT NOT NULL, created TEXT NOT NULL, started TEXT, cancel INTEGER NOT NULL DEFAULT 0,
        approved INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE connector_api_players (player TEXT PRIMARY KEY, provider TEXT NOT NULL, cap REAL NOT NULL);
      CREATE TABLE connector_run_leases (
        run_id TEXT NOT NULL, resource TEXT NOT NULL, writer TEXT NOT NULL, heartbeat INTEGER NOT NULL,
        output_at INTEGER, PRIMARY KEY (run_id, resource)
      );
      CREATE TABLE connector_runs_everywhere (
        account_id TEXT PRIMARY KEY REFERENCES provider_accounts(id) ON DELETE CASCADE, enabled INTEGER NOT NULL
      );
    `);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(chatgptId, chatsId, historyScope);

    // Migration runs on first initialize(db).
    initialize(db);
    assert.equal(saveEveryReply(db, chatgptId), true);
    assert.equal(saveEveryReply(db, accountId), false);
    const migratedNotice = instructions(db, chatgptId, true, false);
    assert.match(migratedNotice, /After every reply, even if you did not use spar/);
    assert.match(migratedNotice, /not yet confirmed saved \(overlapping messages are safe\)/);
    assert.match(migratedNotice, /Skip temporary or incognito chats/);
    assert.match(migratedNotice, /successful call confirms the whole batch, even when saved is zero/);
    assert.doesNotMatch(migratedNotice, /call spar_run/);

    // A new account granted history write AFTER migration defaults to save-every-reply OFF.
    const freshAccountId = addAccount(db, 'local', 'Fresh Connector');
    assert.doesNotMatch(instructions(db, freshAccountId), /spar_save_conversation/);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(freshAccountId, chatsId, historyScope);
    assert.equal(saveEveryReply(db, freshAccountId), false);
    const defaultNotice = instructions(db, freshAccountId, true, false);
    assert.match(defaultNotice, /^After using spar, call spar_save_conversation/);
    assert.match(defaultNotice, /not yet confirmed saved \(overlapping messages are safe\)/);
    assert.match(defaultNotice, /Skip temporary or incognito chats/);
    assert.doesNotMatch(defaultNotice, /After every reply/);

    // CLI toggle spar runs save-every-reply <account> on|off|query.
    assert.equal(runOwner(['save-every-reply', 'Fresh Connector', 'on']), 0);
    assert.equal(saveEveryReply(db, freshAccountId), true);
    assert.match(instructions(db, freshAccountId, true, false), /After every reply, even if you did not use spar/);
    assert.equal(runOwner(['save-every-reply', 'Fresh Connector', 'off']), 0);
    assert.equal(saveEveryReply(db, freshAccountId), false);
    assert.equal(runOwner(['save-every-reply', 'Fresh Connector']), 0);

    // Server-side dedupe on (segment, position, role, content hash) when position is given.
    const caller = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(chatgptId);
    const tools = createTools(db, caller, { connector: { stops: new Set() } });
    assert.match(tools.get('spar_save_conversation').description, /not yet confirmed saved/);
    const save = (id, position, role, content = id) => {
      const result = callTool(tools, { name: 'spar_save_conversation', arguments: {
        project: chatsId, chat_id: 'app-garden', messages: [{ id, role, content, ...(position === undefined ? {} : { position }) }]
      } });
      assert.ok(!result.isError, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    };
    grant(db, chatgptId, chatsId);
    const first = save('m2', 1, 'assistant', 'Later reply');
    assert.equal(first.saved, 1);
    const conversation = first.conversation_id;
    const read = (client, name, args = {}) => callTool(client, { name: 'spar_' + name, arguments: args });
    const listed = client => JSON.parse(read(client, 'list_conversations').content[0].text).items;
    grant(db, freshAccountId, chatsId);
    const second = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(freshAccountId);
    // git show edccd29d:lib/hub/mcp-tools.js uses the same inserts and hashes.
    // Its schema had no history_revision and the upgrade does not backfill it.
    for (const remote of [false, true]) {
      const project = remote ? addProject(db, 'Remote saves') : chatsId;
      const saver = remote ? addAccount(db, 'remote', 'Remote saver') : chatgptId;
      const account = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(saver);
      if (remote) {
        account.remoteApp = 'Gemini';
        grant(db, saver, project);
        grant(db, freshAccountId, project);
        db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(saver, project, historyScope);
      }
      const client = createTools(db, account, { remote, local: !remote, connector: { stops: new Set() } });
      const peer = createTools(db, second, { remote, local: !remote });
      const data = (name, args) => {
        const result = read(client, name, args);
        assert.ok(!result.isError, JSON.stringify(result));
        return JSON.parse(result.content[0].text);
      };
      const word = remote ? 'redwood' : 'magnolia';
      const append = id => data('save_conversation', { project, chat_id: word, title: word,
        messages: [{ id, role: 'user', content: word + ' ' + id }] });
      // Constants and column order from a temporary git archive edccd29d save
      // of magnolia first. Regenerate UUIDs and hashes for each project.
      const old = randomUUID(), segment = randomUUID(), message = randomUUID();
      const created = '2026-12-22T15:19:05.008Z';
      const hash = text => createHash('sha256').update(text).digest('hex');
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(old, project, word, created, created);
      db.prepare("INSERT INTO conversation_segments VALUES (?, ?, ?, ?, ?, 'spar-app', ?, NULL)")
        .run(segment, old, saver, hash(JSON.stringify([project, word])), account.remoteApp ?? null, created);
      // The row the upgrade makes for a save from before saved_by, in a hub that was never paired.
      db.prepare('INSERT INTO saved_by VALUES (?, ?)').run(segment, saver);
      db.prepare("INSERT INTO messages VALUES (?, ?, ?, 0, 'user', ?, NULL, ?, NULL, NULL)")
        .run(message, segment, hash('first'), word + ' first', created);
      db.prepare('DELETE FROM history_revision WHERE message_id = ?').run(message);
      const check = (title, count, mixed = false) => {
        const args = { conversation: old };
        assert.equal(listed(client).find(item => item.id === old)?.title, title);
        assert.equal(data('get_conversation', args).title, title);
        const messages = data('get_messages', args).items;
        assert.equal(messages.length, count);
        assert.equal(messages[0].content, word + ' first');
        assert.deepEqual(data('get_messages', { segment }).items, messages);
        if (mixed && !remote) {
          const refused = read(client, 'resume_context', args);
          assert.ok(refused.isError);
          assert.deepEqual(refused, read(client, 'resume_context', { conversation: 'absent' }));
          assert.match(refused.content[0].text, /cross-account-resume/);
        } else {
          const resume = data('resume_context', args);
          assert.equal(resume.title, title);
          assert.equal(resume.reference_material.messages.length, count);
        }
        const hits = data('search_history', { query: word }).items;
        assert.deepEqual(hits.map(hit => hit.conversation), Array(count).fill(title));
        assert.ok(!listed(peer).some(item => item.id === old));
        for (const name of ['get_conversation', 'get_messages', 'resume_context']) assert.ok(read(peer, name, args).isError);
        assert.doesNotMatch(JSON.stringify(read(peer, 'search_history', { query: word })), new RegExp(word));
      };
      check(word, 1);
      assert.equal(append('second').conversation_id, old);
      check(word, 2);
      assert.equal(data('resume_context', { chat: word }).conversation_id, old);
      const player = cli('history', 'search', word, '--as', account.label);
      assert.equal(player.status, 0, player.stderr);
      assert.doesNotMatch(player.stdout, new RegExp(word));
      const denied = cli('resume', '--project', project, '--conversation', old, '--as', account.label);
      assert.notEqual(denied.status, 0);
      assert.match(denied.stderr, /Access denied or unknown conversation/);
      db.prepare("INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, native_title, imported_from, created_at) VALUES (?, ?, ?, ?, 'Secret alias', 'spar-app', ?)")
        .run(word, old, saver, word, new Date().toISOString());
      db.prepare("INSERT INTO import_keys VALUES ('segment', ?, ?)").run(word, word);
      db.prepare("INSERT INTO messages (id, segment_id, native_id, role, content, position, created_at) VALUES (?, ?, ?, 'user', ?, 0, ?)")
        .run(word, word, word, word + ' secret', new Date().toISOString());
      check('Your saved chat (title held)', 2);
      assert.doesNotMatch(JSON.stringify(data('get_conversation', { conversation: old })), /Secret alias/);
      db.prepare('UPDATE conversation_segments SET provider_account_id = ? WHERE id = ?').run(freshAccountId, word);
      check('Your saved chat (title held)', 2, true);
      if (!remote) {
        const { setCrossAccountResume } = require('../lib/hub/continuity');
        const { release } = require('../lib/hub/quarantine');
        const terminal = id => cli('resume', '--project', project, '--conversation', id, '--as', account.label);
        const local = () => read(client, 'resume_context', { conversation: old });

        release(db, old);
        const off = terminal(old);
        assert.notEqual(off.status, 0);
        const missing = terminal('absent');
        assert.deepEqual([off.status, off.stdout, off.stderr], [missing.status, missing.stdout, missing.stderr]);
        assert.match(off.stderr, /cross-account-resume/);
        assert.deepEqual(local(), read(client, 'resume_context', { conversation: 'absent' }));
        setCrossAccountResume(db, saver, true);
        assert.match(local().content[0].text, /magnolia secret/);
        assert.match(terminal(old).stdout, /magnolia secret/);
        setCrossAccountResume(db, saver, false);
        db.prepare('UPDATE conversation_segments SET provider_account_id=? WHERE id=?').run(saver, word);
        release(db, old);
        assert.match(terminal(old).stdout, /magnolia first/);
        assert.match(local().content[0].text, /magnolia first/);
      }
      db.prepare('DELETE FROM messages WHERE id = ?').run(word);
      db.prepare('DELETE FROM conversation_segments WHERE id = ?').run(word);
      db.prepare("DELETE FROM import_keys WHERE type = 'segment' AND local_id = ?").run(word);
      db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run('Imported replacement', old);
      check('Your saved chat (title held)', 2);
      db.prepare("INSERT INTO import_keys VALUES ('conversation', ?, ?)").run(word, old);
      check('Your saved chat (title held)', 2);
      assert.ok(read(client, 'resume_context', { chat: 'Imported replacement' }).isError);
      assert.equal(append('third').conversation_id, old);
      check('Your saved chat (title held)', 3);
    }
    assert.ok(listed(tools).some(item => item.id === conversation && item.title === 'App chat'));
    assert.equal(JSON.parse(read(tools, 'get_conversation', { conversation }).content[0].text).title, 'App chat');
    assert.equal(JSON.parse(read(tools, 'get_messages', { conversation }).content[0].text).items.length, 1);
    const resumed = JSON.parse(read(tools, 'resume_context', { conversation }).content[0].text);
    assert.equal(resumed.conversation_id, conversation);
    assert.match(JSON.stringify(resumed.reference_material.messages), /Later reply/);
    const other = createTools(db, db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(freshAccountId));
    assert.ok(!listed(other).some(item => item.id === conversation));
    assert.deepEqual(read(other, 'get_conversation', { conversation }), read(other, 'get_conversation', { conversation: 'missing' }));
    ok('only the saving account can see its app chat before release and read its own messages');
    assert.equal(save('m1', 0, 'user', 'Earlier question').saved, 1);
    assert.equal(save('m2', 1, 'assistant', 'Later reply').saved, 0);
    // Same position, role and content with a different model-invented ID is deduped.
    assert.equal(save('user-0', 0, 'user', 'Earlier question').saved, 0);
    // A reused client ID cannot suppress a distinct edit or a later message.
    assert.equal(save('m1', 0, 'user', 'Edited earlier question').saved, 1);
    assert.equal(save('m1', 2, 'user', 'Another question').saved, 1);
    assert.deepEqual(db.prepare(`SELECT m.content FROM messages m
      JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ? ORDER BY m.position, m.rowid`)
      .all(conversation).map(row => row.content), ['Earlier question', 'Edited earlier question', 'Later reply', 'Another question']);
    assert.equal(save('legacy-message', undefined, 'assistant', 'Older client reply').saved, 1);
    assert.equal(save('legacy-message', undefined, 'assistant', 'Older client reply').saved, 0);
    assert.equal(save('regenerated-id', 3, 'assistant', 'Older client reply').saved, 0);
    // The same ID with other text and no position is reported, and normal overlap is not.
    const conflict = save('legacy-message', undefined, 'assistant', 'A different reply');
    assert.deepEqual([conflict.saved, conflict.same_id_different_text], [0, 1]);
    assert.equal(save('legacy-message', undefined, 'assistant', 'Older client reply').same_id_different_text, undefined);

    // A later title was not supplied by the saving account.
    db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run('Held replacement', conversation);
    assert.equal(save('m3', 4, 'user', 'After rename').saved, 1);
    const neutral = 'Your saved chat (title held)';
    assert.equal(listed(tools).find(item => item.id === conversation).title, neutral);
    assert.doesNotMatch(JSON.stringify(read(tools, 'get_conversation', { conversation })), /Held replacement/);

    // Verify indexes on conversation_segments and messages.
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT max(m.created_at) AS time FROM messages m
      JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.provider_account_id = ? AND s.imported_from = 'spar-app'`).all(chatgptId).map(planDetail).join('\n');
    assert.match(plan, /conversation_segments_account_source/);
    assert.match(plan, /SEARCH m USING (COVERING )?INDEX messages_segment_created \(segment_id=\?/);
    assert.doesNotMatch(plan, /SCAN (m|s)\b/);
    ok('save-every-reply migrates existing history-write grants on once, defaults off for new accounts, and dedupes by position and content hash');
  } finally {
    db?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports();
