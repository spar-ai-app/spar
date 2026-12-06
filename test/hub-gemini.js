'use strict';

// Gemini (agy) usage and Gemini CLI chat capture through the fake `agy usage` and `agy acp`.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

module.exports = function testGemini(ok) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-gemini-')));
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  const fakes = path.join(__dirname, 'fakes', 'bin');
  const saved = { PATH: process.env.PATH, FAKE_STATE: process.env.FAKE_STATE };
  const later = hours => new Date(Date.now() + hours * 3600000).toISOString();
  try {
    // Part 1: usage.
    const { geminiUsage, createUsage, observation, GEMINI_USAGE_TTL } = require('../lib/usage');
    const good = ['Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-12T22:19:35Z',
      'Gemini Models\tFive Hour Limit Remaining\t69%\t2026-12-06T08:19:35Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z'].join('\n') + '\n';
    assert.deepEqual(geminiUsage(good, 5), { observedAt: 5, windows: [
      { name: 'weekly', used: 13, reset: Date.parse('2026-12-12T22:19:35Z') / 1000 },
      { name: 'five_hour', used: 31, reset: Date.parse('2026-12-06T08:19:35Z') / 1000 }] });
    assert.equal(geminiUsage('Gemini Models\tWeekly Limit Remaining\t50%\t1970-01-01T00:00:00Z\n'), undefined);
    for (const garbage of ['', '\n', 'not usage', '{"models":[]}', 'Gemini Models\tWeekly\tlots\tsoon', null])
      assert.equal(geminiUsage(garbage), undefined, String(garbage));
    assert.equal(observation('gemini', { type: 'agy_usage', text: 'garbage' }), undefined);
    ok('Gemini usage parser reads Gemini rows, ignores epoch-zero rows and treats garbage or empty output as unknown');

    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    let clock = Date.now(), reads = 0;
    const read = async () => { reads++; return { type: 'agy_usage', text: good.replace('69%', '5%') }; };
    const store = createUsage({ home, now: () => clock });
    return Promise.resolve().then(async () => {
      assert.equal((await store.refresh('gemini', read)).windows[1].used, 95);
      clock += GEMINI_USAGE_TTL - 1;
      await store.refresh('gemini', read);
      await createUsage({ home, now: () => clock }).refresh('gemini', read);
      assert.equal(reads, 1, 'refreshed again within 5 minutes');
      clock += 1;
      await store.refresh('gemini', read);
      assert.equal(reads, 2);
      clock += GEMINI_USAGE_TTL;
      await store.refresh('gemini', async () => { reads++; throw new Error('agy broke'); });
      assert.equal(reads, 3);
      await store.refresh('gemini', read);
      assert.equal(reads, 3, 'a failed read still waits 5 minutes');
      clock = Date.now();
      assert.match(store.notice('gemini'), /^gemini usage: five_hour 95% used/);
      assert.deepEqual(store.rank(['gemini', 'codex']), ['codex', 'gemini']);
      const memory = createUsage({ home: path.join(root, 'memory-home'), memoryOnly: true, now: () => clock });
      await memory.refresh('gemini', read);
      await memory.refresh('gemini', read);
      assert.equal(reads, 4);
      ok('Gemini usage is read at most once every 5 minutes, and ranking and the 90% notice use it');

      const usageEnv = { ...process.env, HOME: home, USERPROFILE: home, FAKE_STATE: state, NO_COLOR: '1',
        PATH: fakes + path.delimiter + process.env.PATH };
      fs.rmSync(path.join(home, '.spar'), { recursive: true, force: true });
      const list = () => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'spar.js'), 'players', 'list'],
        { env: usageEnv, cwd: state, encoding: 'utf8', timeout: 20000 });
      let listed = list();
      assert.equal(listed.status, 0, listed.stderr);
      assert.match(listed.stderr, /gemini \| gemini \| .* \| usage weekly 13% used, resets .+, five_hour 31% used, resets /);
      listed = list();
      assert.match(listed.stderr, /gemini \|.* usage weekly 13% used/);
      assert.equal(fs.readFileSync(path.join(state, 'agy-usage.log'), 'utf8'), 'usage\n', 'agy usage ran twice within 5 minutes');
      ok('players list reads usage from the fake agy usage once and reuses it');

      // Part 2: capture.
      process.env.PATH = fakes + path.delimiter + saved.PATH;
      process.env.FAKE_STATE = state;
      const { openHub, addAccount, grant } = require('../lib/hub/store');
      const { captureGemini } = require('../lib/hub/capture');
      const { joinUpdates } = require('../lib/hub/acp-gemini');
      const text = (sessionUpdate, value) => ({ sessionUpdate, content: { type: 'text', text: value } });
      assert.deepEqual(joinUpdates([text('user_message_chunk', 'a'), text('user_message_chunk', 'b'),
        text('agent_thought_chunk', 'hidden'), text('agent_message_chunk', 'c'), { sessionUpdate: 'tool_call', title: 'read' },
        { sessionUpdate: 'tool_call_update', content: [] }, text('agent_message_chunk', 'd'), text('user_message_chunk', 'e')]),
      [{ role: 'user', text: 'ab' }, { role: 'assistant', text: 'c\n\nd' }, { role: 'user', text: 'e' }]);

      const db = openHub(path.join(root, 'hub'));
      const acpLog = path.join(state, 'agy-acp.log');
      const calls = () => fs.existsSync(acpLog) ? fs.readFileSync(acpLog, 'utf8').trim().split('\n').map(JSON.parse) : [];
      const sessionsFile = path.join(root, 'sessions.json');
      const write = sessions => fs.writeFileSync(sessionsFile, JSON.stringify(sessions));
      const messages = () => db.prepare(`SELECT m.role, m.content, s.native_id FROM messages m
        JOIN conversation_segments s ON s.id = m.segment_id ORDER BY s.native_id, m.position`).all().map(row => ({ ...row }));
      try {
        const account = { id: addAccount(db, 'gemini', 'gemini-demo'), provider: 'gemini', label: 'gemini-demo' };
        grant(db, account.id, null);
        let result = captureGemini(db, account, {});
        assert.equal(result.status, 'completed', JSON.stringify(result));
        assert.equal(result.counts.message, 2);
        assert.deepEqual(messages(), [
          { role: 'user', content: 'Hello Gemini', native_id: 'gemini-session-1' },
          { role: 'assistant', content: 'Hi there', native_id: 'gemini-session-1' }]);
        assert.ok(!JSON.stringify(db.prepare('SELECT * FROM messages').all()).includes('private thought'));
        assert.deepEqual(calls().map(call => call.method), ['initialize', 'session/list', 'session/load']);
        assert.deepEqual(calls()[2].params, { sessionId: 'gemini-session-1', cwd: state, mcpServers: [] });
        ok('Gemini capture joins replayed chunks into user and assistant messages and skips thoughts');

        fs.rmSync(acpLog);
        assert.equal(captureGemini(db, account, {}).counts.message, 0);
        assert.deepEqual(calls().map(call => call.method), ['initialize', 'session/list']);
        ok('a second Gemini capture loads nothing and adds nothing');

        const secret = 'token=' + 'q7'.repeat(16);
        write([
          { sessionId: 'gemini-session-1', cwd: state, title: 'Fixture chat', updatedAt: '2026-12-06T09:00:00Z', updates: [
            text('user_message_chunk', 'Hello Gemini'), text('agent_message_chunk', 'Hi there'),
            text('user_message_chunk', `Second question ${secret}`), { sessionUpdate: 'tool_call', title: 'search' },
            text('agent_message_chunk', 'Second answer')] },
          { sessionId: 'gemini-session-2', cwd: state, title: 'Other', updatedAt: '2026-12-06T07:00:00Z', updates: [
            text('user_message_chunk', 'New chat'), text('agent_message_chunk', 'New reply')] }]);
        process.env.FAKE_ACP_SESSIONS = sessionsFile;
        fs.rmSync(acpLog);
        result = captureGemini(db, account, {});
        assert.equal(result.counts.message, 4, JSON.stringify(result));
        assert.deepEqual(calls().filter(call => call.method === 'session/list').map(call => call.params), [{}, { cursor: '1' }]);
        assert.deepEqual(messages().map(row => row.content), ['Hello Gemini', 'Hi there',
          'Second question token=[redacted]', 'Second answer', 'New chat', 'New reply']);
        assert.equal(captureGemini(db, account, {}).counts.message, 0);
        ok('an updated Gemini session adds only its new messages, new sessions follow nextCursor pages, and text is redacted');

        const methods = new Set(calls().map(call => call.method));
        for (const method of methods) assert.ok(['initialize', 'session/list', 'session/load'].includes(method), method);
        assert.ok(!fs.readFileSync(acpLog, 'utf8').includes('session/prompt'));

        write([{ sessionId: 'gemini-session-2', cwd: state, updatedAt: '2026-12-06T10:00:00Z', updates: [] }]);
        process.env.FAKE_ACP_HANG = 'load';
        const startedAt = Date.now();
        result = captureGemini(db, account, { callMs: 300, overallMs: 5000 });
        assert.ok(Date.now() - startedAt < 4000, 'the per-call timeout did not end the capture');
        assert.notEqual(result.status, 'completed');
        assert.ok(result.problems.some(problem => problem.code === 'timeout'), JSON.stringify(result));
        result = captureGemini(db, account, { callMs: 5000, overallMs: 600 });
        assert.ok(result.problems.some(problem => problem.code === 'timeout'), JSON.stringify(result));
        delete process.env.FAKE_ACP_HANG;
        assert.equal(messages().length, 6);
        ok('Gemini capture stops at the per-call and overall timeouts and never sends session/prompt');

        process.env.FAKE_ACP_OLD = '1';
        assert.match(captureGemini(db, account, {}).reason, /too old/);
        delete process.env.FAKE_ACP_OLD;
        process.env.FAKE_SIGNED_OUT = 'agy';
        assert.match(captureGemini(db, account, {}).reason, /signed out/);
        delete process.env.FAKE_SIGNED_OUT;
        process.env.PATH = path.dirname(process.execPath);
        result = captureGemini(db, account, {});
        assert.equal(result.status, 'skipped');
        assert.match(result.reason, /not installed/);
        assert.throws(() => captureGemini(db, { ...account, provider: 'codex' }, {}), /gemini account/);
        ok('Gemini capture skips with a reason when agy is missing, signed out or too old');
      } finally {
        db.close();
      }
    }).finally(() => {
      for (const key of ['FAKE_ACP_SESSIONS', 'FAKE_ACP_HANG', 'FAKE_ACP_OLD', 'FAKE_SIGNED_OUT']) delete process.env[key];
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(root, { recursive: true, force: true });
    });
  } catch (error) {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
};

if (require.main === module) module.exports(console.log).catch(error => { console.error(error); process.exitCode = 1; });
