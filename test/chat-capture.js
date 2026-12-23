'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { addAccount, openHub } = require('../lib/hub/store');
const { runHub } = require('../lib/hub/cli');
const { runOwner } = require('../lib/hub/run-owner');
const { instructions, initialize, historyScope, saveEveryReply, chatsProject, chatsId } = require('../lib/hub/runs');
const { createTools } = require('../lib/hub/mcp-tools');
const { callTool } = require('../lib/hub/mcp');

module.exports = function testChatCapture(ok = console.log) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-chat-capture-'));
  const vars = { HOME: root, USERPROFILE: root, SPAR_HUB_DIR: path.join(root, 'hub') };
  const previous = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  Object.assign(process.env, vars);
  let db;
  try {
    const sqliteArgs = process.execArgv.filter(arg => arg === '--experimental-sqlite');
    const cli = (...args) => spawnSync(process.execPath, [...sqliteArgs, path.join(__dirname, '../bin/spar.js'), ...args], {
      env: process.env, encoding: 'utf8'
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
    assert.equal(save('m2', 1, 'assistant', 'Later reply').saved, 1);
    assert.equal(save('m1', 0, 'user', 'Earlier question').saved, 1);
    assert.equal(save('m2', 1, 'assistant', 'Later reply').saved, 0);
    // Same position, role and content with a different model-invented ID is deduped.
    assert.equal(save('user-0', 0, 'user', 'Earlier question').saved, 0);
    // A reused client ID cannot suppress a distinct edit or a later message.
    assert.equal(save('m1', 0, 'user', 'Edited earlier question').saved, 1);
    assert.equal(save('m1', 2, 'user', 'Another question').saved, 1);
    assert.deepEqual(db.prepare(`SELECT m.content FROM messages m
      JOIN conversation_segments s ON s.id = m.segment_id WHERE s.imported_from = 'spar-app' ORDER BY m.position, m.rowid`)
      .all().map(row => row.content), ['Earlier question', 'Edited earlier question', 'Later reply', 'Another question']);
    assert.equal(save('legacy-message', undefined, 'assistant', 'Older client reply').saved, 1);
    assert.equal(save('legacy-message', undefined, 'assistant', 'Older client reply').saved, 0);
    assert.equal(save('regenerated-id', 3, 'assistant', 'Older client reply').saved, 0);
    // The same ID with other text and no position is reported, and normal overlap is not.
    const conflict = save('legacy-message', undefined, 'assistant', 'A different reply');
    assert.deepEqual([conflict.saved, conflict.same_id_different_text], [0, 1]);
    assert.equal(save('legacy-message', undefined, 'assistant', 'Older client reply').same_id_different_text, undefined);

    // Verify indexes on conversation_segments and messages.
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT max(m.created_at) AS time FROM messages m
      JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.provider_account_id = ? AND s.imported_from = 'spar-app'`).all(chatgptId).map(row => row.detail).join('\n');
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
