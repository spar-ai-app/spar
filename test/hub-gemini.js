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
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    PATH: process.env.PATH, FAKE_STATE: process.env.FAKE_STATE, FAKE_AGY_QUOTA: process.env.FAKE_AGY_QUOTA };
  const later = hours => new Date(Date.now() + hours * 3600000).toISOString();
  try {
    // Part 1: usage.
    const { geminiUsage, createUsage, observation, GEMINI_USAGE_TTL, GEMINI_USAGE_RETRY } = require('../lib/usage');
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
    assert.equal(geminiUsage('Gemini Models\tWeekly Limit Remaining\t66.7%\t2026-12-12T22:19:35Z\n').windows[0].used, 33.3);
    ok('Gemini usage parser reads Gemini rows, ignores epoch-zero rows and treats garbage or empty output as unknown');

    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    // A fixed clock before the fixture's five-hour reset, so the test does not expire.
    const start = Date.parse('2026-12-06T06:00:00Z');
    let clock = start, reads = 0;
    const read = async () => { reads++; return { type: 'agy_usage', text: good.replace('69%', '5%') }; };
    process.env.HOME = process.env.USERPROFILE = home;
    process.env.PATH = fakes + path.delimiter + saved.PATH;
    process.env.FAKE_STATE = state;
    const signIn = async accountId => {
      process.env.FAKE_AGY_QUOTA = JSON.stringify(accountId ? { accountId, plan: 'Pro' } : { models: [] });
      assert.equal(await require('../lib/agents').AGENTS.gemini.signedIn(false, state), true);
    };
    const store = createUsage({ home, now: () => clock });
    return Promise.resolve().then(async () => {
      await signIn('blue-lake');
      assert.equal((await store.refresh('gemini', read)).windows[1].used, 95);
      clock += GEMINI_USAGE_TTL - 1;
      await store.refresh('gemini', read);
      await createUsage({ home, now: () => clock }).refresh('gemini', read);
      assert.equal(reads, 1, 'refreshed again within 5 minutes');
      clock += 1;
      await store.refresh('gemini', read);
      assert.equal(reads, 2);
      clock += GEMINI_USAGE_TTL;
      const goodCheck = store.entry('gemini').checkedAt;
      await store.refresh('gemini', async () => { reads++; throw new Error('agy broke'); });
      assert.equal(reads, 3);
      assert.equal(store.entry('gemini').checkedAt, goodCheck, 'a failed read was recorded');
      await store.refresh('gemini', read);
      assert.equal(reads, 3, 'a failed read is retried at once in the same process');
      clock += GEMINI_USAGE_RETRY;
      await store.refresh('gemini', read);
      assert.equal(reads, 4, 'a failed read was not retried after 30 s');
      clock += GEMINI_USAGE_TTL;
      await store.refresh('gemini', async () => { reads++; return null; });
      await createUsage({ home, now: () => clock }).refresh('gemini', read);
      assert.equal(reads, 6, 'another process did not retry after a failed read');
      // A usage file written by an older spar after a failed read: checkedAt and no usage.
      const stale = path.join(root, 'stale-home');
      fs.mkdirSync(path.join(stale, '.spar'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(stale, '.spar', 'usage.json'), JSON.stringify({ gemini: { checkedAt: clock } }), { mode: 0o600 });
      assert.equal((await createUsage({ home: stale, now: () => clock }).refresh('gemini', read)).windows[1].used, 95);
      assert.equal(reads, 7, 'a checkedAt without usage blocked the read');
      assert.match(store.notice('gemini'), /^gemini usage: five_hour 95% used/);
      assert.deepEqual(store.rank(['gemini', 'codex']), ['codex', 'gemini']);
      assert.match(store.describe('gemini'), /read 0 min ago, Pro/);
      assert.doesNotMatch(fs.readFileSync(path.join(home, '.spar', 'usage.json'), 'utf8'), /blue-lake/);
      clock += 11 * 3600000;
      assert.match(store.describe('gemini'), /read 11 h ago, Pro, may be out of date/);
      assert.deepEqual(store.rank(['gemini', 'codex']), ['gemini', 'codex']);
      clock -= 11 * 3600000;
      await signIn('green-pine');
      assert.deepEqual(store.rank(['gemini', 'codex']), ['gemini', 'codex']);
      await signIn();
      assert.deepEqual(store.rank(['gemini', 'codex']), ['gemini', 'codex']);
      ok('Gemini usage affects ranking only for the verified account that reported it');
      // Another process that looks right after the reading is saved must not read again.
      {
        const shared = path.join(root, 'shared-home'), file = path.join(shared, '.spar', 'usage.json');
        const process = () => createUsage({ home: shared, now: () => clock });
        let own = 0, second;
        const count = async () => { own++; return { type: 'agy_usage', text: good }; };
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          rename(from, to);
          if (to === file) second ??= new Promise(resolve => resolve(process().refresh('gemini', count)));
        };
        try { await process().refresh('gemini', count); await second; } finally { fs.renameSync = rename; }
        assert.ok(second);
        assert.equal(own, 1, 'the reading and its check time are saved together');
      }
      const memory = createUsage({ home: path.join(root, 'memory-home'), memoryOnly: true, now: () => clock });
      await memory.refresh('gemini', read);
      await memory.refresh('gemini', read);
      assert.equal(reads, 8);
      ok('Gemini usage is read at most once every 5 minutes after a good read, a failed read is not saved and is retried after 30 s');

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

      const usageLog = path.join(state, 'agy-usage.log');
      const usageRuns = () => fs.readFileSync(usageLog, 'utf8').split('\n').length - 1;
      const reset = () => {
        fs.rmSync(path.join(home, '.spar'), { recursive: true, force: true });
        fs.rmSync(usageLog, { force: true });
        fs.rmSync(path.join(state, 'agy-usage-fails'), { force: true });
      };
      const savedFile = () => JSON.parse(fs.readFileSync(path.join(home, '.spar', 'usage.json'), 'utf8')).gemini;
      // The live failure: agy usage failing once right after the sign-in check.
      reset();
      usageEnv.FAKE_AGY_USAGE_FAILS = '1';
      listed = list();
      assert.equal(listed.status, 0, listed.stderr);
      assert.match(listed.stderr, /gemini \|.* usage weekly 13% used/);
      assert.equal(usageRuns(), 2);
      assert.ok(savedFile().latest && savedFile().checkedAt);
      // agy usage failing every time: nothing saved, and the next players list tries again.
      reset();
      usageEnv.FAKE_AGY_USAGE_FAILS = '99';
      listed = list();
      assert.match(listed.stderr, /gemini \|.* usage unknown/);
      assert.equal(fs.existsSync(path.join(home, '.spar', 'usage.json')) ? savedFile() : undefined, undefined,
        'a failed usage read wrote checkedAt');
      list();
      assert.equal(usageRuns(), 4, 'the next players list did not retry agy usage');
      delete usageEnv.FAKE_AGY_USAGE_FAILS;
      // Signed out: no agy usage at all.
      reset();
      fs.writeFileSync(usageLog, '');
      usageEnv.FAKE_SIGNED_OUT = 'agy';
      listed = list();
      assert.match(listed.stderr, /gemini \|.* signed out \| connector runs: [^|]+ \| usage unknown/);
      assert.equal(usageRuns(), 0, 'agy usage ran for a signed-out agy');
      delete usageEnv.FAKE_SIGNED_OUT;
      ok('players list retries a failed agy usage read, never saves a failed read, and skips usage when signed out');

      // Part 2: capture.
      const { openHub, addAccount, grant } = require('../lib/hub/store');
      const { captureGemini } = require('../lib/hub/capture');
      const { joinUpdates } = require('../lib/hub/acp-gemini');
      const text = (sessionUpdate, value) => ({ sessionUpdate, content: { type: 'text', text: value } });
      assert.deepEqual(joinUpdates([text('user_message_chunk', 'a'), text('user_message_chunk', 'b'),
        text('agent_thought_chunk', 'hidden'), text('agent_message_chunk', 'c'), { sessionUpdate: 'tool_call', title: 'read' },
        { sessionUpdate: 'tool_call_update', content: [] }, text('agent_message_chunk', 'd'), text('user_message_chunk', 'e')]),
      [{ role: 'user', text: 'ab' }, { role: 'assistant', text: 'c\n\nd' }, { role: 'user', text: 'e' }]);

      const image = { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: '' } };
      assert.deepEqual(joinUpdates([text('agent_message_chunk', 'a'), image, text('agent_message_chunk', 'b')]),
        [{ role: 'assistant', text: 'a\n\nb' }]);
      assert.deepEqual(joinUpdates([text('agent_message_chunk', 'a'), { ...image, sessionUpdate: 'user_message_chunk' },
        text('agent_message_chunk', 'b')]), [{ role: 'assistant', text: 'a\n\nb' }]);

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
        result = captureGemini(db, account, { callMs: 10000, overallMs: 30000 });
        assert.equal(result.status, 'failed', 'a load timeout with no session loaded is a failure');
        assert.ok(result.problems.some(problem => problem.code === 'timeout' && problem.session === 'gemini-session-2' &&
          problem.message === 'session/load timed out after 10000 ms.'), JSON.stringify(result));
        fs.rmSync(acpLog);
        result = captureGemini(db, account, { callMs: 30000, overallMs: 10000 });
        assert.ok(result.problems.some(problem => problem.code === 'timeout' &&
          problem.message === 'agy acp did not finish within 10000 ms.'), JSON.stringify(result));
        assert.deepEqual(calls().map(call => call.method), ['initialize', 'session/list', 'session/load']);
        delete process.env.FAKE_ACP_HANG;
        assert.equal(messages().length, 6);
        ok('Gemini capture stops at the per-call and overall timeouts and never sends session/prompt');

        // agy ignoring SIGTERM and hanging in session/load is still gone when capture returns.
        const pidFile = path.join(state, 'agy-acp.pid');
        const gone = async pid => {
          for (let i = 0; i < 40; i++) {
            try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; }
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          return false;
        };
        process.env.FAKE_ACP_HANG = 'load';
        process.env.FAKE_ACP_IGNORE_TERM = '1';
        fs.rmSync(pidFile, { force: true });
        fs.rmSync(acpLog, { force: true });
        // The limit counts for every request, also the first one, which waits for the start of agy.
        // One try only, so that no started program is forgotten.
        result = captureGemini(db, account, { callMs: 15000, overallMs: 60000 });
        assert.equal(result.status, 'failed');
        assert.ok(calls().some(call => call.method === 'session/load'), 'agy never reached session/load');
        const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0;
        assert.ok(pid > 0, 'agy did not write its pid file');
        assert.ok(await gone(pid), 'a hung agy acp outlived the capture');
        // SIGTERM to the helper (what capture-gemini.js sends at its backstop timeout) kills agy too.
        fs.rmSync(pidFile, { force: true });
        fs.rmSync(acpLog, { force: true });
        const { spawn } = require('node:child_process');
        const { cliLaunch, geminiEnv } = require('../lib/run');
        const helper = spawn(process.execPath, [path.join(__dirname, '..', 'lib', 'hub', 'acp-gemini.js')],
          { env: geminiEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
        const helperExit = new Promise(resolve => helper.on('close', resolve));
        helper.stdin.end(JSON.stringify({ launch: cliLaunch('agy'), known: {}, callMs: 60000, overallMs: 60000 }));
        const hasSessionLoad = () => fs.existsSync(acpLog) && fs.readFileSync(acpLog, 'utf8').includes('"session/load"');
        for (const end = Date.now() + 30000; !hasSessionLoad() && Date.now() < end;) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.ok(hasSessionLoad(), 'helper never reached session/load');
        helper.kill('SIGTERM');
        await helperExit;
        assert.ok(await gone(Number(fs.readFileSync(pidFile, 'utf8'))), 'agy acp outlived a SIGTERMed helper');
        delete process.env.FAKE_ACP_HANG;
        delete process.env.FAKE_ACP_IGNORE_TERM;
        ok('a hung agy acp that ignores SIGTERM is killed when capture ends or its helper gets SIGTERM');

        // Agent-to-client requests are refused, and a looping nextCursor stops.
        write([{ sessionId: 'gemini-session-3', cwd: state, updatedAt: '2026-12-06T11:00:00Z', updates: [
          text('user_message_chunk', 'Third'), text('agent_message_chunk', 'Reply three')] }]);
        process.env.FAKE_ACP_REQUEST = '1';
        process.env.FAKE_ACP_CURSOR_LOOP = '1';
        fs.rmSync(acpLog);
        result = captureGemini(db, account, { callMs: 3000 });
        assert.equal(result.status, 'completed', JSON.stringify(result));
        assert.equal(result.counts.message, 2);
        const log = fs.readFileSync(acpLog, 'utf8').trim().split('\n').map(JSON.parse);
        assert.deepEqual(log.find(entry => entry.reply === 'agent-1').error, { code: -32601, message: 'Not supported.' });
        assert.equal(log.filter(entry => entry.method === 'session/list').length, 2);
        delete process.env.FAKE_ACP_REQUEST;
        delete process.env.FAKE_ACP_CURSOR_LOOP;
        write([{ sessionId: '..', cwd: state, updatedAt: '2026-12-06T11:00:00Z', updates: [text('user_message_chunk', 'x')] }]);
        result = captureGemini(db, account, {});
        assert.ok(result.problems.some(problem => problem.code === 'invalid_session'), JSON.stringify(result));
        ok('Gemini capture refuses agent requests, stops a looping cursor and rejects . and .. session names');

        // A second hub with sync on, for mid-turn updates, --exclude, --map with grants and tombstones.
        const sync = require('../lib/hub/sync');
        const { addProject } = require('../lib/hub/store');
        const { deleteConversation } = require('../lib/hub/owner');
        const other = openHub(path.join(root, 'hub-2'));
        try {
          const keys = new Map();
          const shared = path.join(root, 'shared');
          fs.mkdirSync(shared);
          sync.init(other, shared, { keystore: { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) }, recovery: true });
          const mapped = path.join(root, 'mapped');
          fs.mkdirSync(mapped);
          const project = addProject(other, 'Orchard');
          const scoped = { id: addAccount(other, 'gemini', 'gemini-scoped'), provider: 'gemini', label: 'gemini-scoped' };
          grant(other, scoped.id, project);
          const rows = () => other.prepare(`SELECT m.content, m.native_id, s.native_id AS session, c.project_id FROM messages m
            JOIN conversation_segments s ON s.id = m.segment_id JOIN conversations c ON c.id = s.conversation_id
            ORDER BY s.native_id, m.position`).all().map(row => ({ ...row }));
          const midTurn = [text('user_message_chunk', 'Find it'), text('agent_message_chunk', 'Looking'),
            { sessionUpdate: 'tool_call', title: 'search' }];
          write([
            { sessionId: 'mid-turn', cwd: mapped, updatedAt: '2026-12-06T12:00:00Z', updates: midTurn },
            { sessionId: 'unmapped', cwd: state, updatedAt: '2026-12-06T12:00:00Z', updates: [text('user_message_chunk', 'No grant')] },
            { sessionId: 'secret-chat', cwd: mapped, updatedAt: '2026-12-06T12:00:00Z', updates: [text('user_message_chunk', 'Private')] }]);
          assert.throws(() => captureGemini(other, scoped, { 'config-dir': state }), /--config-dir does not apply/);
          fs.rmSync(acpLog);
          result = captureGemini(other, scoped, { map: [`${mapped}=Orchard`], exclude: ['secret-*'] });
          assert.equal(result.status, 'partial', JSON.stringify(result));
          assert.ok(result.problems.some(problem => problem.path === 'gemini:unmapped' && /global grant/.test(problem.message)));
          assert.deepEqual(calls().filter(call => call.method === 'session/load').map(call => call.params.sessionId), ['mid-turn', 'unmapped']);
          assert.deepEqual(rows(), [
            { content: 'Find it', native_id: 'mid-turn:0', session: 'mid-turn', project_id: project },
            { content: 'Looking', native_id: 'mid-turn:1', session: 'mid-turn', project_id: project }]);
          ok('Gemini capture honours --exclude before session/load, --map with project grants, and rejects --config-dir');

          write([{ sessionId: 'mid-turn', cwd: mapped, updatedAt: '2026-12-06T12:05:00Z', updates: [...midTurn,
            { sessionUpdate: 'tool_call_update', status: 'completed' }, text('agent_message_chunk', 'Found it'),
            text('user_message_chunk', 'Thanks'), text('agent_message_chunk', 'Welcome')] }]);
          result = captureGemini(other, scoped, {});
          assert.equal(result.status, 'completed', JSON.stringify(result));
          assert.deepEqual(rows().map(row => [row.native_id, row.content]), [['mid-turn:0', 'Find it'],
            ['mid-turn:1~1', 'Looking\n\nFound it'], ['mid-turn:2', 'Thanks'], ['mid-turn:3', 'Welcome']]);
          const searchable = other.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'Found'").get().n;
          assert.equal(searchable, 1);
          other.exec("DELETE FROM capture_state WHERE path LIKE 'gemini:%'");
          assert.equal(captureGemini(other, scoped, {}).counts.message, 0, 'a replayed grown message was stored twice');
          assert.equal(rows().length, 4);
          ok('a Gemini turn captured mid-tool-call is completed by the next capture, as one message version');

          other.prepare("DELETE FROM messages WHERE native_id = 'mid-turn:2'").run();
          other.prepare("DELETE FROM messages WHERE native_id = 'mid-turn:1~1'").run();
          write([{ sessionId: 'mid-turn', cwd: mapped, updatedAt: '2026-12-06T12:10:00Z', updates: [...midTurn,
            text('agent_message_chunk', 'Found it'), text('user_message_chunk', 'Thanks'), text('agent_message_chunk', 'Welcome')] },
          { sessionId: 'second', cwd: mapped, updatedAt: '2026-12-06T12:10:00Z', updates: [text('user_message_chunk', 'Gone soon')] }]);
          other.exec("DELETE FROM capture_state WHERE path LIKE 'gemini:%'");
          captureGemini(other, scoped, {});
          assert.deepEqual(rows().map(row => row.native_id), ['mid-turn:0', 'mid-turn:3', 'second:0']);
          deleteConversation(other, other.prepare("SELECT conversation_id FROM conversation_segments WHERE native_id = 'second'").get().conversation_id);
          other.exec("DELETE FROM capture_state WHERE path LIKE 'gemini:%'");
          captureGemini(other, scoped, {});
          assert.deepEqual(rows().map(row => row.native_id), ['mid-turn:0', 'mid-turn:3']);
          ok('Gemini capture does not bring back deleted messages, versions or conversations');
        } finally {
          other.close();
        }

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
      for (const key of ['FAKE_ACP_SESSIONS', 'FAKE_ACP_HANG', 'FAKE_ACP_OLD', 'FAKE_SIGNED_OUT', 'FAKE_ACP_IGNORE_TERM',
        'FAKE_ACP_REQUEST', 'FAKE_ACP_CURSOR_LOOP']) delete process.env[key];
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
