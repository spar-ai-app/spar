'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'standing-app-gemini-')));
process.env.HOME = process.env.USERPROFILE = home;
delete process.env.SPAR_HUB_DIR;
delete process.env.SPAR_PLAYER;
const state = path.join(home, 'state');
fs.mkdirSync(state);
process.env.FAKE_STATE = state;
process.env.PATH = path.join(__dirname, '..', 'fakes', 'bin') + path.delimiter + process.env.PATH;
const sessionsFile = path.join(home, 'sessions.json');
process.env.FAKE_ACP_SESSIONS = sessionsFile;
const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');
const standing = require('../../lib/hub/standing');
const { captureGemini } = require('../../lib/hub/capture');
const { initialize, historyScope, chatsProject, chatsId } = require('../../lib/hub/runs');
const { createTools } = require('../../lib/hub/mcp-tools');
const { callTool } = require('../../lib/hub/mcp');
const db = openHub(path.join(home, 'hub'));
const hidden = 'q7'.repeat(16);
const secret = 'token=' + hidden;
try {
  function rows() {
    return db.prepare('SELECT m.id, m.content, (SELECT h.trust FROM history_trust h WHERE h.message_id = m.id) AS trust FROM messages m ORDER BY m.rowid').all();
  }
  function released(part) {
    const found = rows().filter((row) => row.content.includes(part));
    assert.strictEqual(found.length, 1, 'exactly one row includes ' + part);
    return found[0].trust === 'released';
  }
  function waiting() {
    return db.prepare('SELECT count(*) AS n FROM history_arrival').get().n;
  }
  const account = { id: addAccount(db, 'gemini', 'gemini-demo'), provider: 'gemini', label: 'gemini-demo' };
  grant(db, account.id, null);
  const text = (sessionUpdate, value) => ({ sessionUpdate, content: { type: 'text', text: value } });
  function write(updatedAt, updates) {
    fs.writeFileSync(sessionsFile, JSON.stringify([{ sessionId: 'gemini-session-1', cwd: state, title: 'Made-up chat', updatedAt, updates }]));
  }
  const oldUpdates = [text('user_message_chunk', 'old question'), text('agent_message_chunk', 'old answer')];
  write('2026-12-06T08:00:00Z', oldUpdates);
  let result = captureGemini(db, account, {});
  assert.strictEqual(result.status, 'completed', 'first Gemini capture completes');
  assert.strictEqual(result.counts.message, 2, 'first Gemini capture stores two messages');
  assert.strictEqual(released('old question'), false, 'old question is not released while capture is off');
  assert.strictEqual(released('old answer'), false, 'old answer is not released while capture is off');
  standing.set(db, 'gemini-cli-capture', true);
  result = captureGemini(db, account, {});
  assert.strictEqual(released('old question'), false, 'old question stays unreleased after capture is enabled');
  assert.strictEqual(released('old answer'), false, 'old answer stays unreleased after capture is enabled');
  assert.strictEqual(waiting(), 0, 'no arrival is waiting after enabling Gemini capture');
  const newUpdates = [...oldUpdates, text('user_message_chunk', 'new question ' + secret), text('agent_message_chunk', 'new answer')];
  write('2026-12-06T09:00:00Z', newUpdates);
  result = captureGemini(db, account, {});
  assert.strictEqual(result.counts.message, 2, 'second Gemini capture stores only the two new messages');
  assert.strictEqual(released('new question'), true, 'new question is released');
  assert.strictEqual(released('new answer'), true, 'new answer is released');
  assert.strictEqual(released('old question'), false, 'old question remains unreleased');
  assert.strictEqual(released('old answer'), false, 'old answer remains unreleased');
  assert.strictEqual(waiting(), 0, 'no arrival is waiting after new Gemini messages');
  assert.ok(rows().every((row) => !row.content.includes(hidden)), 'no stored Gemini content includes the hidden token');
  assert.ok(rows().some((row) => row.content.includes('new question')), 'the new question row is stored');
  const grownUpdates = [...oldUpdates, text('user_message_chunk', 'new question ' + secret), text('agent_message_chunk', 'new answer, now longer')];
  write('2026-12-06T10:00:00Z', grownUpdates);
  captureGemini(db, account, {});
  assert.strictEqual(released('now longer'), true, 'grown answer is released');
  assert.strictEqual(rows().filter((row) => row.content.includes('new answer')).length, 1, 'exactly one row includes new answer after it grows');
  standing.set(db, 'gemini-cli-capture', false);
  write('2026-12-06T11:00:00Z', [...grownUpdates, text('user_message_chunk', 'late question')]);
  captureGemini(db, account, {});
  assert.strictEqual(released('late question'), false, 'late question is not released after capture is disabled');
  assert.strictEqual(released('now longer'), true, 'grown answer stays released after capture is disabled');
  chatsProject(db);
  initialize(db);
  const appId = addAccount(db, 'chatgpt', 'App A');
  db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(appId, chatsId, historyScope);
  const caller = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(appId);
  const tools = createTools(db, caller, { connector: { stops: new Set() } });
  function save(id, position, content) {
    const saveResult = callTool(tools, { name: 'spar_save_conversation', arguments: { project: chatsId, chat_id: 'app-garden', messages: [{ id, role: 'user', content, position }] } });
    assert.ok(!saveResult.isError, JSON.stringify(saveResult));
    return JSON.parse(saveResult.content[0].text);
  }
  save('a1', 0, 'app old');
  assert.strictEqual(released('app old'), false, 'app old is not released while app capture is off');
  standing.set(db, 'app-capture', true);
  assert.strictEqual(released('app old'), false, 'app old stays unreleased after app capture is enabled');
  save('a1', 0, 'app old');
  assert.strictEqual(released('app old'), false, 'resaved app old stays unreleased');
  assert.strictEqual(rows().filter((row) => row.content.includes('app old')).length, 1, 'resaving app old keeps exactly one row');
  save('a2', 1, 'app new ' + secret);
  assert.strictEqual(released('app new'), true, 'app new is released');
  assert.strictEqual(released('app old'), false, 'app old remains unreleased after app new is saved');
  assert.strictEqual(waiting(), 0, 'no arrival is waiting after app new is saved');
  assert.ok(rows().every((row) => !row.content.includes(hidden)), 'no stored app content includes the hidden token');
  standing.set(db, 'app-capture', false);
  save('a3', 2, 'app late');
  assert.strictEqual(released('app late'), false, 'app late is not released after app capture is disabled');
} finally {
  db.close();
  fs.rmSync(home, { recursive: true, force: true });
}
