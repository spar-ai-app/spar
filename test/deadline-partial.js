'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { Socket } = require('node:net');
const { promisify } = require('node:util');

function hangingSseResponse(chunks, signal) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      const abort = () => {
        try { controller.error(signal?.reason ?? new Error('aborted')); } catch { /* already closed */ }
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    }
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'request-id': 'req-partial' }
  });
}

function writeConnectorPasses(home) {
  const { recipes } = require('../lib/connector-recipes');
  const dir = path.join(home, '.spar');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const versions = { claude: 'fake-claude 1.0', codex: 'fake-codex 1.0', gemini: '1.5.23' };
  const passes = ['claude', 'codex', 'gemini'].map(provider => ({
    provider,
    version: versions[provider],
    platform: process.platform,
    recipe: recipes[provider].id,
    passed: true
  }));
  fs.writeFileSync(path.join(dir, 'lockdown-probes.json'), JSON.stringify(passes), { mode: 0o600 });
  const geminiDir = path.join(dir, 'gemini-home', '.gemini', 'antigravity-cli');
  fs.mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(geminiDir, 'antigravity-oauth-token'), JSON.stringify({
    auth_method: 'oauth',
    id_token_email: 'fixture@example.com',
    token: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expiry: new Date(Date.now() + 3600_000).toISOString() }
  }), { mode: 0o600 });
  const codexDir = path.join(home, '.codex');
  fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(codexDir, 'auth.json'), '{"token":"synthetic"}', { mode: 0o600 });
}

function withEnv(overrides, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

// The deadline the cases ask for. No other timer has this length. cut fires it, nobody waits for it.
const cliDeadlineMs = 1_337_911;
// The program's normal limit of a child process.
const childLimitMs = 1_800_000;
// A real wait, for the one case that blocks the thread until its deadline is due.
const clockDeadlineMs = 10_000;
let cuts = 0;
// Runs one turn whose deadline comes after the made-up player's last line was read, however slow the
// computer is, and checks every deadline the program asked for. Deadlines are known by the text of their
// callback, so a wrong delay is seen too.
async function cut(env, kind, fn) {
  const file = path.join(process.env.FAKE_STATE, 'streamed-' + ++cuts);
  const role = kind === 'child' ? 'child' : 'turn';
  const asked = { turn: [], child: [] };
  const held = new Set();
  // What each pipe delivered. The players write their line to stdout only.
  const received = new Map();
  let fired = 0;
  let late = false;
  const started = performance.now();
  const own = Object.getOwnPropertyDescriptor(Socket.prototype, 'push');
  const realPush = Socket.prototype.push;
  Socket.prototype.push = function (chunk, ...rest) {
    const result = realPush.call(this, chunk, ...rest);
    if (chunk !== null && chunk !== undefined) received.set(this, (received.get(this) ?? '\n') + Buffer.from(chunk).toString('latin1'));
    return result;
  };
  const realTimeout = globalThis.setTimeout;
  const replacement = (callback, ms, ...args) => {
    const text = String(callback);
    const which = text.includes('eadline.abort()') ? 'turn' : text.includes('timedOut: true') ? 'child' : undefined;
    if (!which) return realTimeout(callback, ms, ...args);
    asked[which].push(which === 'turn' && ms <= cliDeadlineMs && ms >= cliDeadlineMs - (performance.now() - started) - 1 ? cliDeadlineMs : ms);
    if (which !== role) return realTimeout(callback, ms, ...args);
    const handle = setInterval(() => {
      let lines = [];
      try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch {}
      const ready = lines.length > 0 && lines.every(line => [...received.values()].some(text => text.includes(Buffer.from('\n' + line + '\n').toString('latin1'))));
      if (ready || performance.now() - started >= 60_000) {
        clearInterval(handle);
        if (performance.now() - started >= 60_000) late = true;
        fired++;
        callback(...args);
      }
    }, 20);
    held.add(handle);
    return handle;
  };
  replacement[promisify.custom] = realTimeout[promisify.custom];
  globalThis.setTimeout = replacement;
  let stuck;
  try {
    let value;
    try {
      value = await withEnv({ ...env, FAKE_STREAMED: file }, () => Promise.race([
        fn(),
        new Promise((_, reject) => { stuck = realTimeout(() => reject(new Error('cut: the turn did not end within 90 s')), 90_000); }),
      ]));
    } catch (error) {
      if (late) throw new Error('cut: no line within 60 s', { cause: error });
      throw error;
    }
    assert.equal(late, false, 'cut: no line within 60 s');
    const expectedTurn = kind === 'fast' ? [cliDeadlineMs, cliDeadlineMs] : kind === 'turn' ? [cliDeadlineMs] : [];
    const expectedChild = kind === 'child' ? [cliDeadlineMs] : [childLimitMs];
    assert.deepEqual(asked.turn, expectedTurn, 'cut: wrong turn delays ' + JSON.stringify(asked.turn));
    assert.deepEqual(asked.child.filter(ms => ms !== 5000 && ms !== 20000), expectedChild, 'cut: wrong child delays ' + JSON.stringify(asked.child));
    assert.equal(fired, 1, 'cut: expected exactly one held timer to fire');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 1, 'cut: expected exactly one streamed line');
    return value;
  } finally {
    clearTimeout(stuck);
    for (const handle of held) clearInterval(handle);
    globalThis.setTimeout = realTimeout;
    if (own) Object.defineProperty(Socket.prototype, 'push', own);
    else delete Socket.prototype.push;
  }
}

// A helper in a session of its own (FAKE_APART) ends with the turn on macOS and Linux.
async function apartGone(file) {
  if (process.platform === 'win32') return;
  const pid = Number(fs.readFileSync(file, 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
  try {
    for (let i = 0; i < 125 && alive(); i++) await delay(40);
    assert.equal(alive(), false, 'a helper in its own session outlived the deadline');
  } finally { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}

module.exports = async function testDeadlinePartial(ok) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-deadline-partial-'));
  const home = path.join(root, 'home');
  const state = path.join(root, 'state');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const fakeBin = path.join(__dirname, 'fakes', 'bin');
  const binPath = fakeBin + path.delimiter + process.env.PATH;

  const { openHub, addAccount, addProject } = require('../lib/hub/store');
  const { addRunTools, initialize, runScope } = require('../lib/hub/runs');
  const { startMatch, saveMatch } = require('../lib/hub/matches');
  const { runFast, FAST } = require('../lib/hub/run-engine');
  const { AGENTS } = require('../lib/agents');
  const { play } = require('../lib/match');
  const anthropic = require('../lib/anthropic');
  const geminiApi = require('../lib/gemini-api');
  const openaiApi = require('../lib/openai-api');
  const openrouter = require('../lib/openrouter');
  const budget = require('../lib/anthropic-budget');
  const { createUsage } = require('../lib/usage');

  let orServer;
  const db = openHub(path.join(root, 'hub'));
  try {
    writeConnectorPasses(home);
    initialize(db);
    const project = addProject(db, 'Deadline project', '');
    const account = addAccount(db, 'test', 'Deadline caller');
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    for (const player of ['openrouter:a/one', 'openrouter:b/two']) {
      db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run(player, 'test-provider', 2);
    }

    await withEnv({
      HOME: home, USERPROFILE: home, PATH: binPath, FAKE_STATE: state,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
      SPAR_TEST_DISABLE_API_KEYCHAIN: '1', SPAR_TEST_DISABLE_AUTO_PROBE: '1'
    }, async () => {
      // 1. Web-on runs get a longer default per-turn deadline than web-off runs, disclosed in every plan surface.
      const tools = new Map();
      addRunTools(db, { id: account }, tools, { stops: new Set() });
      const planRun = args => tools.get('spar_plan_run').run({ project, ...args });

      const fastOff = await planRun({ task: 'Compare maple and birch', players: ['claude', 'codex'], web: false });
      const fastOn = await planRun({ task: 'Compare maple and birch', players: ['claude', 'codex'], web: true });
      assert.deepEqual(fastOff.rounds.map(r => r.deadline_seconds), [100, 70]);
      assert.ok(fastOn.rounds[0].deadline_seconds > fastOff.rounds[0].deadline_seconds,
        `expected web-on opening deadline (${fastOn.rounds[0].deadline_seconds}) > web-off (${fastOff.rounds[0].deadline_seconds})`);
      assert.ok(fastOn.rounds[1].deadline_seconds > fastOff.rounds[1].deadline_seconds,
        `expected web-on closing deadline (${fastOn.rounds[1].deadline_seconds}) > web-off (${fastOff.rounds[1].deadline_seconds})`);
      assert.equal(fastOn.rounds[0].deadline_seconds, FAST.opening.webSeconds);
      assert.equal(fastOn.rounds[1].deadline_seconds, FAST.closing.webSeconds);

      const relayOff = await planRun({ task: 'Compare maple and birch', players: ['claude', 'codex'], mode: 'relay', web: false });
      const relayOn = await planRun({ task: 'Compare maple and birch', players: ['claude', 'codex'], mode: 'relay', web: true });
      assert.equal(typeof relayOff.deadline_seconds, 'number');
      assert.equal(typeof relayOn.deadline_seconds, 'number');
      assert.ok(relayOn.deadline_seconds > relayOff.deadline_seconds,
        `expected web-on relay deadline (${relayOn.deadline_seconds}) > web-off (${relayOff.deadline_seconds})`);

      // Approval-required spar_run preview also discloses the deadline.
      db.prepare("INSERT OR IGNORE INTO connector_run_settings VALUES ('approval')").run();
      try {
        const gatedFast = await tools.get('spar_run').run({ project, task: 'Compare maple and birch', players: ['claude', 'codex'], web: true });
        assert.equal(gatedFast.status, 'approval_required');
        assert.deepEqual(gatedFast.rounds.map(r => r.deadline_seconds), [FAST.opening.webSeconds, FAST.closing.webSeconds]);
      } finally {
        db.exec("DELETE FROM connector_run_settings WHERE key = 'approval'");
      }

      // runFast itself schedules the longer timeout when web is on vs off.
      const scheduled = [];
      const realSetTimeout = global.setTimeout;
      global.setTimeout = (fn, ms, ...rest) => {
        scheduled.push(ms);
        return realSetTimeout(fn, ms, ...rest);
      };
      try {
        for (const webOn of [false, true]) {
          scheduled.length = 0;
          const record = startMatch({ players: ['claude', 'codex'], files: [], models: {}, efforts: {}, web: webOn }, 'Timing check', false);
          record.run_mode = 'fast';
          const agents = ['claude', 'codex'].map(id => ({ id, bin: id, play: async () => ({ text: 'ok' }) }));
          await runFast({
            record, agents, signal: new AbortController().signal, usage: {}, save: () => {},
            prepare: async () => true, web: () => webOn,
            promptFor: (_a, t) => t, recordedPrompt: (_a, p) => p, systemPrompt: () => undefined
          });
          const expectedOpening = (webOn ? FAST.opening.webSeconds : FAST.opening.seconds) * 1000;
          const expectedClosing = (webOn ? FAST.closing.webSeconds : FAST.closing.seconds) * 1000;
          assert.ok(scheduled.includes(expectedOpening), `missing opening deadline ${expectedOpening} for web=${webOn}: ${scheduled}`);
          assert.ok(scheduled.includes(expectedClosing), `missing closing deadline ${expectedClosing} for web=${webOn}: ${scheduled}`);
        }
      } finally {
        global.setTimeout = realSetTimeout;
      }

      // Terminal banner shows the longer deadline when web is on than when web is off.
      const runSpar = args => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'spar.js'), ...args], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, USERPROFILE: home, PATH: binPath, FAKE_STATE: state, NO_COLOR: '1' },
        timeout: 15_000
      });
      const termOff = runSpar(['--no-web', '--no-history', '--no-anim', '--auto', '--turns', '1', 'Compare pines']);
      assert.equal(termOff.status, 0, termOff.stderr);
      const termOn = runSpar(['--web', '--no-history', '--no-anim', '--auto', '--turns', '1', 'Compare pines']);
      assert.equal(termOn.status, 0, termOn.stderr);
      assert.match(termOff.stderr, /30m\/turn/, termOff.stderr);
      assert.match(termOn.stderr, /web on .*40m\/turn/, termOn.stderr);
      ok('web-on runs get longer default per-turn deadlines than web-off runs and disclose them in plans and terminal banners');

      // 2. CLI players (Claude, Codex, Gemini) streaming partial text then hanging past the deadline in fast connector runs.
      const saveAndRead = async ctx => {
        const stamp = new Date().toISOString();
        Object.assign(ctx.record, { connector_project: project, connector_account: account, status: 'finished', ended_at: stamp,
          outcome: { ended_reason: 'limit', completed_turns: ctx.record.turns.filter(t => t.attempts.at(-1)?.reply !== undefined).length } });
        delete ctx.record.writer;
        db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
          .run(ctx.record.id, account, project, '{}', stamp, stamp);
        saveMatch(db, ctx.record);
        return {
          result: tools.get('spar_get_run_result').run({ run_id: ctx.record.id }),
          status: await tools.get('spar_get_run').run({ run_id: ctx.record.id }),
          events: tools.get('spar_get_run_events').run({ run_id: ctx.record.id }),
        };
      };

      for (const [who, agent] of [['claude', AGENTS.claude], ['codex', AGENTS.codex], ['gemini', AGENTS.gemini]]) {
        const partial = `Partial ${who} web answer before stall sk-ant-api03-secretvalue1234567890123456`;
        // A Codex web turn that stalls before any search is refused, so this stand-in searches first.
        const env = { FAKE_STREAM_THEN_HANG: who === 'gemini' ? 'agy' : who, FAKE_STREAM_PARTIAL: partial, FAKE_STREAM_SEARCHED: '1' };
        if (process.platform === 'win32' && who !== 'claude') {
          await withEnv(env, async () => {
            // On Windows a Codex or Gemini connector turn must start a native .exe: runCli refuses a launch
            // through node or a .cmd shim, because spar cannot prove it stopped everything the turn started.
            // The stand-ins here are .cmd shims, so the turn is refused before the deadline can matter. Check
            // that refusal as the reason; the deadline classification is covered by the next case.
            const { runCli } = require('../lib/run');
            await assert.rejects(runCli(agent.bin, [], { nativeWindows: true }),
              /requires a native executable for connector runs on Windows/, `${who}: expected the native executable refusal`);
          });
          continue;
        }
        await cut(env, 'fast', async () => {
          const record = startMatch({ players: [who, 'claude@second'], files: [], models: {}, efforts: {}, web: true }, 'Web question', false);
          record.run_mode = 'fast';
          record.closer = false;
          const peer = { id: 'claude@second', bin: 'claude', play: async () => ({ text: 'Complete peer reply' }) };
          const ctx = {
            record, agents: [agent, peer], signal: new AbortController().signal, usage: createUsage(), save: () => {},
            prepare: async () => true, web: () => true,
            promptFor: (_a, t) => t, recordedPrompt: (_a, p) => p, systemPrompt: () => undefined,
            deadlines: { 1: cliDeadlineMs }
          };
          await runFast(ctx);
          const attempt = record.turns[0].attempts.at(-1);
          assert.equal(attempt.error_code, 'deadline', `${who}: expected error_code deadline`);
          assert.equal(attempt.truncated, 'deadline', `${who}: expected truncated deadline`);
          assert.ok(attempt.reply?.includes(`Partial ${who} web answer before stall`), `${who}: partial text dropped: ${attempt.reply}`);
          assert.ok(!attempt.reply.includes('sk-ant-api03-secretvalue'), `${who}: credential not redacted`);
          assert.match(attempt.reply, /\[Cut off at the \d+s deadline\.\]/, `${who}: missing cutoff marker: ${attempt.reply}`);
          assert.ok(record.warnings?.some(w => w.includes(who) && w.includes('deadline')), `${who}: missing warning`);

          const { result, status, events } = await saveAndRead(ctx);
          const turnOut = result.turns.find(t => t.player === who);
          assert.equal(turnOut?.truncated, 'deadline', `${who}: spar_get_run_result turn missing truncated`);
          assert.ok(turnOut?.reply.includes(`Partial ${who} web answer before stall`), `${who}: spar_get_run_result dropped partial`);
          assert.equal(result.player_replies.find(r => r.player === who)?.truncated, 'deadline');
          assert.equal(status.turns[0].truncated, 'deadline');
          assert.ok(status.turns[0].chars > 0);
          assert.equal(events.items[0].truncated, 'deadline');
        });
      }
      ok('CLI players (Claude, Codex, Gemini) keep and mark partial streamed text at the connector deadline');

      // The deadline flag decides the outcome, never the child's exit status. A deadline kill on Windows
      // (taskkill) ends the child with a non-zero exit code and no signal, so the player fails with an
      // ordinary "stopped with an error (exit 1)" after the abort. That is still a deadline.
      const killedAtDeadline = (partial, exitCode) => ({
        id: 'codex', bin: 'codex',
        play: ({ signal }) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error(`ChatGPT (Codex) stopped with an error (exit ${exitCode}).`),
              { code: exitCode, signal: null, ...(partial && { partialText: partial }) }));
          }, { once: true });
        })
      });
      const failedBeforeDeadline = () => ({
        id: 'codex', bin: 'codex',
        play: async () => { throw Object.assign(new Error('ChatGPT (Codex) stopped with an error (exit 1).'), { code: 1, signal: null }); }
      });
      const runOnePlayer = async (agent, deadlineMs) => {
        const record = startMatch({ players: ['codex', 'claude@second'], files: [], models: {}, efforts: {}, web: true }, 'Exit shape question', false);
        record.run_mode = 'fast';
        record.closer = false;
        const peer = { id: 'claude@second', bin: 'claude', play: async () => ({ text: 'Complete peer reply' }) };
        await runFast({
          record, agents: [agent, peer], signal: new AbortController().signal, usage: createUsage(), save: () => {},
          prepare: async () => true, web: () => true,
          promptFor: (_a, t) => t, recordedPrompt: (_a, p) => p, systemPrompt: () => undefined,
          deadlines: { 1: deadlineMs }
        });
        return { record, attempt: record.turns[0].attempts.at(-1) };
      };
      for (const exitCode of [1, 255, 4294967295]) {
        const kept = await runOnePlayer(killedAtDeadline('Partial text before the kill', exitCode), 300);
        assert.equal(kept.attempt.error_code, 'deadline', `exit ${exitCode} after the deadline: expected error_code deadline`);
        assert.equal(kept.attempt.truncated, 'deadline');
        assert.ok(kept.attempt.reply.includes('Partial text before the kill'), `partial dropped: ${kept.attempt.reply}`);
        assert.match(kept.attempt.reply, /\[Cut off at the \d+s deadline\.\]/);
        const bare = await runOnePlayer(killedAtDeadline(undefined, exitCode), 300);
        assert.equal(bare.attempt.error_code, 'deadline', `exit ${exitCode} without text: expected error_code deadline`);
        assert.equal(bare.attempt.reply, undefined);
        assert.equal(bare.attempt.truncated, undefined);
      }
      const early = await runOnePlayer(failedBeforeDeadline(), 5000);
      assert.equal(early.attempt.error_code, 'player_failed', 'a failure before the deadline stays player_failed');
      assert.equal(early.attempt.truncated, undefined);
      ok('a deadline kill that exits non-zero with no signal (the Windows shape) is still recorded as a deadline');

      // Security check: a Claude CLI player that streams text without startup init (unverified) must NOT keep partial text.
      const breachFile = path.join(state, 'unverified-stream.json');
      fs.writeFileSync(breachFile, JSON.stringify({ drop: 'init' }));
      await cut({ FAKE_STREAM_THEN_HANG: 'claude', FAKE_STREAM_PARTIAL: 'Unchecked text', FAKE_CONNECTOR_BREACH_FILE: breachFile }, 'fast', async () => {
        const record = startMatch({ players: ['claude', 'claude@second'], files: [], models: {}, efforts: {}, web: true }, 'Unverified check', false);
        record.run_mode = 'fast';
        record.closer = false;
        const peer = { id: 'claude@second', bin: 'claude', play: async () => ({ text: 'Peer reply' }) };
        await runFast({
          record, agents: [AGENTS.claude, peer], signal: new AbortController().signal, usage: createUsage(), save: () => {},
          prepare: async () => true, web: () => true,
          promptFor: (_a, t) => t, recordedPrompt: (_a, p) => p, systemPrompt: () => undefined,
          deadlines: { 1: cliDeadlineMs }
        });
        assert.equal(record.turns[0].attempts.at(-1).reply, undefined, 'unverified Claude stream must not keep partial text');
      });
      ok('unverified CLI streams never keep partial text at the deadline');

      // 3. API players (Claude API, Gemini API, OpenAI API, OpenRouter) streaming partial text then hanging past the deadline.
      const apiBudgetDir = path.join(root, 'api-budgets');
      fs.mkdirSync(apiBudgetDir, { recursive: true, mode: 0o700 });
      const makePaths = name => {
        const dir = path.join(apiBudgetDir, name);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const paths = { dir, file: path.join(dir, 'budget.json'), lock: path.join(dir, 'budget.lock'),
          log: path.join(dir, 'spend.log'), provider: name, label: name, command: 'spar keys budget' };
        budget.configure(['--amount', '100', '--expires', new Date(Date.now() + 7 * 86400_000).toISOString()], () => {}, paths);
        return paths;
      };
      if (process.platform !== 'win32') {

      const secretKey = 'sk-ant-api03-fixturekey1234567890abcdef';
      const claudeApiPlayer = anthropic.makePlayer('claude-haiku-5-5', {
        keyReader: () => secretKey,
        paths: makePaths('anthropic'),
        fetch: async (_url, { signal }) => hangingSseResponse([
          'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial Claude API reply ' + secretKey } })}\n\n`
        ], signal)
      });
      const geminiApiPlayer = geminiApi.makePlayer('gemini-2.5-flash-lite', {
        keyReader: () => 'AIzaFixtureKey1234567890',
        paths: makePaths('gemini'),
        fetch: async (_url, { signal }) => hangingSseResponse([
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Partial Gemini API reply' }] } }] })}\n\n`
        ], signal)
      });
      const openaiApiPlayer = openaiApi.makePlayer('gpt-6-luna', {
        keyReader: () => 'sk-proj-fixturekey1234567890',
        paths: makePaths('openai'),
        fetch: async (_url, { signal }) => hangingSseResponse([
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Partial OpenAI API reply' })}\n\n`
        ], signal)
      });

      orServer = http.createServer((req, res) => {
        let body = '';
        req.on('data', d => { body += d; });
        req.on('end', () => {
          if (req.url.endsWith('/models')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ data: [{ id: 'fixture/hang', pricing: { prompt: '0.000001', completion: '0.000002' }, context_length: 8192, top_provider: { max_completion_tokens: 1000 } }] }));
          }
          if (req.url.endsWith('/key')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ data: { limit: 1, limit_remaining: 1, is_management_key: false, include_byok_in_limit: true, limit_reset: null } }));
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial OpenRouter API reply' } }] })}\n\n`);
          // Hang until the client aborts.
        });
      });
      await new Promise(resolve => orServer.listen(0, '127.0.0.1', resolve));
      const orUrl = `http://127.0.0.1:${orServer.address().port}/api/v1`;
      const orPlayer = openrouter.makePlayer('fixture/hang');

      await withEnv({ OPENROUTER_API_KEY: 'sk-or-fixture-key', OPENROUTER_BASE_URL: orUrl }, async () => {
        const cases = [
          ['anthropic:claude-haiku-5-5', claudeApiPlayer, 'Partial Claude API reply', secretKey],
          ['gemini:gemini-2.5-flash-lite', geminiApiPlayer, 'Partial Gemini API reply', 'AIzaFixtureKey1234567890'],
          ['openai:gpt-6-luna', openaiApiPlayer, 'Partial OpenAI API reply', 'sk-proj-fixturekey1234567890'],
          ['openrouter:fixture/hang', orPlayer, 'Partial OpenRouter API reply', 'sk-or-fixture-key'],
        ];
        for (const [id, apiAgent, expected, secret] of cases) {
          const record = startMatch({ players: [id], files: [], models: {}, efforts: {}, web: true }, 'API web question', false);
          record.run_mode = 'fast';
          const ctx = {
            record, agents: [apiAgent], signal: new AbortController().signal, usage: createUsage(), save: () => {},
            prepare: async () => true, web: () => true,
            promptFor: (_a, t) => t, recordedPrompt: (_a, p) => p, systemPrompt: () => undefined,
            deadlines: { 1: 400 }
          };
          await runFast(ctx);
          const attempt = record.turns[0].attempts.at(-1);
          assert.equal(attempt.error_code, 'deadline', `${id}: expected error_code deadline`);
          assert.equal(attempt.truncated, 'deadline', `${id}: expected truncated deadline`);
          assert.ok(attempt.reply?.includes(expected), `${id}: partial text dropped: ${attempt.reply}`);
          assert.ok(!attempt.reply.includes(secret), `${id}: API key leaked in partial text`);
          assert.match(attempt.reply, /\[Cut off at the \d+s deadline\.\]/, `${id}: missing cutoff marker`);
          assert.deepEqual(record.result, { sequence: 1, player: id }, `${id}: partial opening should be the result`);
          const { result } = await saveAndRead(ctx);
          assert.equal(result.truncated, 'deadline', `${id}: spar_get_run_result missing truncated`);
          assert.ok(result.reply?.includes(expected), `${id}: spar_get_run_result missing partial text`);
        }
      });
      ok('API players (Claude, Gemini, OpenAI, OpenRouter) keep, redact and mark partial text at the deadline');
      } else console.log('  API player deadline checks skipped on Windows: spar refuses API budget storage without POSIX file permissions.');

      // 4. Relay MCP run keeps and marks partial text when a player hits the turn deadline.
      const apart = path.join(state, 'apart.pid');
      const withApart = process.platform === 'win32' ? {} : { FAKE_APART: apart };
      await cut({ ...withApart, FAKE_STREAM_THEN_HANG: 'claude', FAKE_STREAM_PARTIAL: 'Partial relay answer' }, 'turn', async () => {
        const relayTools = new Map();
        addRunTools(db, { id: account }, relayTools, { stops: new Set(), turnDeadlineMs: cliDeadlineMs });
        const started = await relayTools.get('spar_consult').run({
          project, player: 'claude', question: 'Relay deadline check', web: true, wait_seconds: 10, progress: false
        });
        let final = started;
        const limit = Date.now() + 10_000;
        while (final.status === 'running' && Date.now() < limit) {
          await delay(100);
          final = await relayTools.get('spar_get_run').run({ run_id: started.run_id });
        }
        assert.equal(final.status, 'completed', `relay run ended as ${final.status} (${final.error_code})`);
        const res = await relayTools.get('spar_get_run_result').run({ run_id: started.run_id });
        assert.equal(res.truncated, 'deadline');
        assert.ok(res.reply?.includes('Partial relay answer'), `relay partial dropped: ${res.reply}`);
        assert.match(res.reply, /\[Cut off at the \d+s deadline\.\]/);
        await apartGone(apart);
      });
      ok('relay MCP runs keep and mark partial streamed text at the turn deadline');

      // 5. Terminal matches (lib/match.js) keep and mark partial streamed text for CLI and API players.
      for (const [who, agent] of [['claude', AGENTS.claude], ['codex', AGENTS.codex], ['gemini', AGENTS.gemini]]) {
        const partial = `Terminal partial ${who} reply`;
        // A web Codex turn that is stopped before any search keeps no text, so this stand-in searches first.
        await cut({ FAKE_STREAM_THEN_HANG: who === 'gemini' ? 'agy' : who, FAKE_STREAM_PARTIAL: partial, FAKE_STREAM_SEARCHED: '1' }, 'turn', async () => {
          const res = await play({
            task: 'Terminal deadline check', left: who, right: who, leftAgent: agent, rightAgent: agent,
            web: true, webExplicit: true, code: false, interactive: false, auto: true, solo: true, turns: 1,
            models: {}, efforts: {}, noHistory: true, quiet: true, noAnim: true, cwd: root,
            turnDeadlineMs: cliDeadlineMs
          });
          assert.equal(res.turns, 1, `${who}: terminal turn should finish with partial text`);
          assert.ok(res.answer.includes(partial), `${who}: terminal answer dropped partial text: ${res.answer}`);
          assert.match(res.answer, /\[Cut off at the \d+s deadline\.\]/, `${who}: terminal missing cutoff marker`);
          assert.equal(res.log[0].truncated, 'deadline');
        });
      }
      // Terminal match with an API player hitting the deadline.
      if (process.platform !== 'win32') {
        const apiAgent = geminiApi.makePlayer('gemini-2.5-flash-lite', {
          keyReader: () => 'AIzaTerminalFixture12345',
          paths: makePaths('gemini-terminal'),
          fetch: async (_url, { signal }) => hangingSseResponse([
            `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Terminal partial API reply' }] } }] })}\n\n`
          ], signal)
        });
        const res = await play({
          task: 'Terminal API deadline check', left: 'gemini:gemini-2.5-flash-lite', right: 'gemini:gemini-2.5-flash-lite',
          leftAgent: apiAgent, rightAgent: apiAgent,
          web: false, webExplicit: false, code: false, interactive: false, auto: true, solo: true, turns: 1,
          models: {}, efforts: {}, noHistory: true, quiet: true, noAnim: true, cwd: root,
          turnDeadlineMs: 400
        });
        assert.equal(res.turns, 1);
        assert.ok(res.answer.includes('Terminal partial API reply'), res.answer);
        assert.match(res.answer, /\[Cut off at the \d+s deadline\.\]/);
        assert.equal(res.log[0].truncated, 'deadline');
      }
      ok('terminal matches keep and mark partial streamed text at the deadline for CLI and API players');

      // Terminal partial text passes through o.clean, and a breach or unverified stream keeps nothing.
      {
        const leak = 'sk-ant-api03-terminalleak1234567890abcd';
        const clean = text => text.split(leak).join('[redacted]');
        const streamer = (name, failure) => ({
          id: 'gemini:' + name, name, color: 'blue', api: true,
          play: ({ onText, signal }) => new Promise((_, reject) => {
            onText('Streamed ' + leak);
            signal.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), failure)), { once: true });
          })
        });
        const terminal = agent => play({
          task: 'Terminal redaction check', left: agent.id, right: agent.id, leftAgent: agent, rightAgent: agent,
          web: false, webExplicit: false, code: false, interactive: false, auto: true, solo: true, turns: 1,
          models: {}, efforts: {}, noHistory: true, quiet: true, noAnim: true, cwd: root,
          turnDeadlineMs: 300, clean
        });
        // Streamed text is the fallback only for a plain timeout or abort, or when the adapter attached it.
        for (const failure of [{ timedOut: true }, { name: 'AbortError' }, { partialText: 'Streamed ' + leak }]) {
          const res = await terminal(streamer('keeper', failure));
          assert.equal(res.turns, 1);
          assert.ok(res.answer.includes('Streamed [redacted]'), res.answer);
          assert.ok(!res.answer.includes(leak) && !JSON.stringify(res.log).includes(leak), 'credential kept in terminal partial text');
          assert.equal(res.log[0].truncated, 'deadline');
        }
        for (const failure of [{ lockdown: true }, { lockdownUnverified: true }]) {
          const res = await terminal(streamer('breacher', { ...failure, partialText: 'Streamed ' + leak }));
          assert.equal(res.turns, 0, 'a breach or unverified stream must not keep partial text');
          assert.ok(!res.answer.includes('Streamed'), res.answer);
        }
        // An error that is not a plain timeout or abort, and carries no partialText, keeps nothing.
        const unmarked = await terminal(streamer('unmarked', {}));
        assert.equal(unmarked.turns, 0, 'an unmarked failure at the deadline kept the streamed text');
        assert.ok(!unmarked.answer.includes('Streamed') && !JSON.stringify(unmarked.log).includes(leak), unmarked.answer);
        ok('terminal partial text at the deadline is redacted, and a breach, an unverified stream or an unmarked failure keeps none');
      }

      // A lockdown refusal or search failure keeps no reply, even when text streamed first and the
      // deadline passed as well. A plain failure at the deadline still keeps its partial text.
      const streamsThenFails = (makeError, waitForDeadline) => ({
        ...AGENTS.codex,
        play: async ({ onText, signal }) => {
          onText('Unchecked streamed reply');
          if (waitForDeadline) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          throw makeError();
        }
      });
      const playWith = async agent => {
        const history = startMatch({ left: 'codex', right: 'codex', files: [], models: {}, efforts: {}, web: true }, 'Refusal check', false);
        const res = await play({
          task: 'Refusal check', left: 'codex', right: 'codex', leftAgent: agent, rightAgent: agent,
          web: true, webExplicit: true, code: false, interactive: false, auto: true, solo: true, turns: 1,
          models: {}, efforts: {}, history, persistHistory: () => {}, quiet: true, noAnim: true, cwd: root,
          turnDeadlineMs: 300
        });
        return { attempt: history.turns[0].attempts[0], res };
      };
      const refusals = [
        ['search failure', () => Object.assign(new Error('Codex reported no web_search items with web on.'), { discardReply: true })],
        ['breach', () => Object.assign(new Error('Codex reported an unlisted tool or item. The reply was discarded.'), { discardReply: true })],
        ['lockdown', () => Object.assign(new Error('Claude Code reported an unlisted tool.'), { lockdown: true })],
      ];
      for (const [name, makeError] of refusals) {
        for (const atDeadline of [false, true]) {
          const { attempt, res } = await playWith(streamsThenFails(makeError, atDeadline));
          assert.match(attempt.error, /Codex reported|Claude Code reported/, `${name}: error recorded`);
          assert.equal(res.answer, '', `${name} (deadline ${atDeadline}): a refused turn returned text`);
          assert.deepEqual(res.log, [], `${name} (deadline ${atDeadline}): a refused turn was logged as a turn`);
          assert.equal(attempt.reply, undefined, `${name} (deadline ${atDeadline}): a refused turn kept a reply`);
          assert.equal(attempt.truncated, undefined, `${name} (deadline ${atDeadline}): a refused turn was marked as a deadline`);
          assert.equal(attempt.provider.reply, undefined);
          assert.equal(attempt.provider.assistant_messages, undefined);
        }
      }
      const { attempt: genuine, res: genuineRes } = await playWith(streamsThenFails(() => Object.assign(new Error('stopped'), { partialText: 'Kept partial text' }), true));
      assert.equal(genuine.truncated, 'deadline');
      assert.ok(genuine.reply.includes('Kept partial text'), genuine.reply);
      assert.ok(genuineRes.answer.includes('Kept partial text'), `the returned text dropped the partial: ${genuineRes.answer}`);
      assert.match(genuineRes.answer, /\[Cut off at the \d+s deadline\.\]/);
      assert.equal(genuineRes.log[0].truncated, 'deadline');
      assert.ok(!genuineRes.answer.includes('Unchecked streamed reply'), 'unchecked streamed text reached the returned answer');
      ok('a terminal lockdown refusal or search failure keeps no reply or partial text, a genuine deadline still does');

      // The streamed text is a fallback only for a plain timeout or abort. Any other error at the deadline, and
      // any adapter that attached no partialText, keeps nothing.
      const unmarkedFailures = [
        ['an unflagged refusal', () => new Error('The adapter refused the reply.')],
        ['an unflagged exit error', () => Object.assign(new Error('ChatGPT (Codex) stopped with an error (exit 1).'), { code: 1, signal: null })],
      ];
      for (const [name, makeError] of unmarkedFailures) {
        const { attempt, res } = await playWith(streamsThenFails(makeError, true));
        assert.ok(attempt.error, `${name}: error recorded`);
        assert.equal(res.answer, '', `${name}: returned text at the deadline`);
        assert.deepEqual(res.log, [], `${name}: was logged as a turn`);
        assert.equal(attempt.reply, undefined, `${name}: kept a reply`);
        assert.equal(attempt.truncated, undefined, `${name}: was marked as a deadline cut`);
      }
      const plainStops = [
        ['a timeout', () => Object.assign(new Error('codex timed out after 30 minutes.'), { timedOut: true })],
        ['an abort', () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })],
      ];
      for (const [name, makeError] of plainStops) {
        const { attempt, res } = await playWith(streamsThenFails(makeError, true));
        assert.equal(attempt.truncated, 'deadline', `${name}: streamed text dropped`);
        assert.ok(attempt.reply.includes('Unchecked streamed reply'), `${name}: ${attempt.reply}`);
        assert.ok(res.answer.includes('Unchecked streamed reply'), `${name}: ${res.answer}`);
      }
      ok('the streamed fallback at a terminal deadline is used only for a plain timeout or abort');

      // A terminal web Codex turn (not a connector turn) runs against the stand-in CLI and is stopped by its
      // own timeout once the stand-in has streamed its text. Without a completed search the turn keeps
      // nothing. With one, the stopped turn keeps the text it streamed. (An abort signal alone does not reach
      // this code: runCli resolves after killing the child, so that path is not what is tested here.)
      const timedOutTerminalTurn = env => cut(env, 'child', async () => {
        try {
          await AGENTS.codex.play({ prompt: 'Compare maple and birch', cwd: root, web: true, usage: createUsage(),
            signal: new AbortController().signal, timeoutMs: cliDeadlineMs });
        } catch (error) { return error; }
        return assert.fail('a timed-out terminal turn must throw');
      });
      const unsearched = await timedOutTerminalTurn({ FAKE_STREAM_THEN_HANG: 'codex', FAKE_STREAM_PARTIAL: 'Unchecked terminal text' });
      assert.equal(unsearched.discardReply, true, `a timeout before any search must be flagged discardReply: ${unsearched.message}`);
      assert.equal(unsearched.partialText, undefined, 'a timeout before any search kept partial text');
      assert.match(unsearched.message, /no web_search items/);
      const searchedFirst = await timedOutTerminalTurn({ FAKE_STREAM_THEN_HANG: 'codex', FAKE_STREAM_PARTIAL: 'Checked terminal text', FAKE_STREAM_SEARCHED: '1' });
      assert.equal(searchedFirst.discardReply, undefined, `a timeout after a search was flagged discardReply: ${searchedFirst.message}`);
      assert.equal(searchedFirst.partialText, 'Checked terminal text');
      ok('a timed-out terminal web Codex turn that never searched is flagged discardReply with no partial text, one that searched keeps its text');

      // The abort path: the turn is stopped by its signal the moment its first text arrives. runCli kills the
      // child and resolves with a non-zero exit, so this reaches the later failure branch, not the catch.
      const abortedTerminalTurn = env => withEnv(env, async () => {
        const stop = new AbortController();
        const streamed = [];
        try {
          await AGENTS.codex.play({ prompt: 'Compare maple and birch', cwd: root, web: true, usage: createUsage(),
            signal: stop.signal, timeoutMs: 60_000, onText: text => { streamed.push(text); stop.abort(new Error('deadline')); } });
        } catch (error) { return { error, streamed }; }
        return assert.fail('an aborted terminal turn must throw');
      });
      const abortedNoSearch = await abortedTerminalTurn({ FAKE_STREAM_THEN_HANG: 'codex', FAKE_STREAM_PARTIAL: 'Unchecked aborted text' });
      assert.ok(abortedNoSearch.streamed.length, 'the stand-in never streamed text, so the abort was not tested');
      assert.equal(abortedNoSearch.error.discardReply, true, `an abort before any search must be flagged discardReply: ${abortedNoSearch.error.message}`);
      assert.equal(abortedNoSearch.error.partialText, undefined, 'an abort before any search kept partial text');
      assert.match(abortedNoSearch.error.message, /no web_search items/);
      const abortedSearched = await abortedTerminalTurn({ FAKE_STREAM_THEN_HANG: 'codex', FAKE_STREAM_PARTIAL: 'Checked aborted text', FAKE_STREAM_SEARCHED: '1' });
      assert.equal(abortedSearched.error.discardReply, undefined, `an abort after a search was flagged discardReply: ${abortedSearched.error.message}`);
      assert.equal(abortedSearched.error.partialText, 'Checked aborted text');

      // The same turn at a terminal match deadline saves no reply and returns no text.
      await cut({ ...withApart, FAKE_STREAM_THEN_HANG: 'codex', FAKE_STREAM_PARTIAL: 'Unchecked saved text' }, 'turn', async () => {
        const history = startMatch({ left: 'codex', right: 'codex', files: [], models: {}, efforts: {}, web: true }, 'Unsearched deadline', false);
        const res = await play({
          task: 'Unsearched deadline', left: 'codex', right: 'codex', leftAgent: AGENTS.codex, rightAgent: AGENTS.codex,
          web: true, webExplicit: true, code: false, interactive: false, auto: true, solo: true, turns: 1,
          models: {}, efforts: {}, history, persistHistory: () => {}, quiet: true, noAnim: true, cwd: root,
          turnDeadlineMs: cliDeadlineMs
        });
        const attempt = history.turns[0].attempts[0];
        assert.match(attempt.error, /no web_search items/, `the refusal was not recorded: ${attempt.error}`);
        assert.equal(attempt.reply, undefined, 'a deadline before any search saved a reply');
        assert.equal(attempt.truncated, undefined);
        assert.equal(res.answer, '', 'a deadline before any search returned text');
        assert.deepEqual(res.log, []);
        assert.ok(!JSON.stringify(history).includes('Unchecked saved text'), 'unchecked text reached the saved record');
        await apartGone(apart);
      });
      ok('an aborted terminal web Codex turn that never searched keeps no text and saves no reply, one that searched keeps its text');

      // Alone, the text of an error result is not the answer when the deadline stops the turn afterwards.
      const says = text => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
      const failure = [says('Overloaded'), { type: 'result', subtype: 'success', is_error: true, result: 'Overloaded' }];
      for (const [events, expected] of [[failure, undefined], [[says('Half'), ...failure], 'Half']]) {
        const live = { events: [{ type: 'system', subtype: 'init', tools: [], mcp_servers: [] }, ...events], wait: 60_000 };
        await cut({ FAKE_LIVE: JSON.stringify(live) }, 'turn', async () => {
          const history = startMatch({ left: 'claude', right: 'claude', files: [], models: {}, efforts: {}, web: false }, 'Error at the deadline', false);
          const answer = require('../lib/solo-stream').soloAnswer();
          const res = await play({
            task: 'Error at the deadline', left: 'claude', right: 'claude', leftAgent: AGENTS.claude, rightAgent: AGENTS.claude,
            web: false, code: false, interactive: false, auto: true, solo: true, turns: 1, answer,
            models: {}, efforts: {}, history, persistHistory: () => {}, quiet: true, noAnim: true, cwd: root,
            turnDeadlineMs: cliDeadlineMs
          });
          assert.equal(history.turns[0].attempts[0].reply, expected, 'the text of an error was saved at the deadline');
          assert.equal(answer.text(), expected ?? '');
          assert.ok(!res.answer.includes('Overloaded'), res.answer);
        });
      }
      ok('a deadline after an error result keeps no text of the error');

      // Alone, the text from before the last tool use is kept when the turn times out, and printed once.
      const look = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'look', name: 'Read', input: {} }] } };
      for (const stream of [false, true]) {
        const live = { events: [{ type: 'system', subtype: 'init', tools: [], mcp_servers: [] }, says('Found the cause'), look], wait: 60_000 };
        await cut({ FAKE_LIVE: JSON.stringify(live) }, 'turn', async () => {
          const history = startMatch({ left: 'claude', right: 'claude', files: [], models: {}, efforts: {}, web: false }, 'Timeout after a tool', false);
          let printed = '';
          const answer = require('../lib/solo-stream').soloAnswer(stream ? text => { printed += text; } : undefined);
          await play({
            task: 'Timeout after a tool', left: 'claude', right: 'claude', leftAgent: AGENTS.claude, rightAgent: AGENTS.claude,
            web: false, code: false, interactive: false, auto: true, solo: true, stream, turns: 1, answer,
            models: {}, efforts: {}, history, persistHistory: () => {}, quiet: true, noAnim: true, cwd: root,
            turnDeadlineMs: cliDeadlineMs
          });
          assert.equal(answer.text(), 'Found the cause');
          if (stream) assert.equal(printed, 'Found the cause');
          assert.equal(history.turns[0].attempts[0].reply, 'Found the cause');
        });
      }
      ok('a deadline after a tool use keeps the text from before it, once');

      // A player's own time limit can end a turn after it reported a plan limit. The error keeps the limit.
      const reject = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } };
      const failed = { type: 'turn.failed', error: { code: 'usage_limit', message: 'Stopped' } };
      for (const [who, events] of [['claude', [{ type: 'system', subtype: 'init', tools: [], mcp_servers: [] }, reject, says('Half')]],
        ['codex', [{ type: 'thread.started', thread_id: 'thread-late' }, failed]]]) {
        await cut({ FAKE_LIVE: JSON.stringify({ events, wait: 60_000 }) }, 'child', async () => {
          const error = await AGENTS[who].play({ prompt: 'Name a boat', cwd: root, web: false, solo: true, timeoutMs: cliDeadlineMs })
            .then(assert.fail, error => error);
          assert.deepEqual([error.timedOut, error.usageLimit], [true, true], who + ': ' + error.message);
        });
      }
      ok('a time limit after a plan limit keeps the plan limit');

      // A Codex breach after streamed text, with the real Codex path against the stand-in CLI. The stand-in
      // searches, streams text, then reports a command the turn must never run (FAKE_STREAM_BREACH).
      const breachEnv = { FAKE_STREAM_THEN_HANG: 'codex', FAKE_STREAM_PARTIAL: 'Unchecked breach text',
        FAKE_STREAM_SEARCHED: '1', FAKE_STREAM_BREACH: 'command_execution' };
      // A gated breach is written by the stand-in only when the test opens the gate, and the test then blocks
      // until the line is in the output pipe. So the breach is already written, and not yet read, when the turn
      // is stopped, and spar reads it after the stop on every platform. Nothing depends on a process that
      // writes after it was killed.
      const breachGate = name => {
        const file = path.join(state, `breach-gate-${name}`);
        fs.rmSync(file, { force: true });
        fs.rmSync(`${file}.written`, { force: true });
        return file;
      };
      const blockSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      // Opens the gate and blocks this thread until the stand-in has written the breach, and until notBefore.
      const releaseBreach = (file, notBefore = 0) => {
        fs.writeFileSync(file, '');
        const limit = Date.now() + 30_000;
        while (!fs.existsSync(`${file}.written`) || Date.now() < notBefore) {
          assert.ok(Date.now() < limit, 'the stand-in never wrote the breach');
          blockSync(5);
        }
      };
      const breachedTurn = (env, stop, beforeStop) => {
        const all = { ...breachEnv, ...env };
        const turn = async () => {
          const streamed = [];
          const signal = stop ? stop.signal : new AbortController().signal;
          try {
            await AGENTS.codex.play({ prompt: 'Compare maple and birch', cwd: root, web: true, usage: createUsage(), signal,
              timeoutMs: stop ? 60_000 : cliDeadlineMs,
              onText: text => { streamed.push(text); beforeStop?.(); stop?.abort(new Error('deadline')); } });
          } catch (error) { return { error, streamed }; }
          return assert.fail('a breached turn must throw');
        };
        return stop ? withEnv(all, turn) : cut(all, 'child', turn);
      };
      const checkBreach = ({ error, streamed }, name) => {
        assert.ok(streamed.length, `${name}: the stand-in never streamed text, so the breach was not tested`);
        assert.match(error.message, /Codex reported .*The reply was discarded\./, `${name}: ${error.message}`);
        assert.equal(error.lockdown, true, `${name}: a breach must be a lockdown error`);
        assert.equal(error.discardReply, true, `${name}: a breach must discard the reply`);
        assert.equal(error.partialText, undefined, `${name}: a breach kept partial text`);
      };
      // The breach is seen, but the output stays open until the turn's own timeout fires.
      checkBreach(await breachedTurn({ FAKE_STREAM_HOLD: '10000' }), 'breach before the timeout');
      // The turn is stopped as soon as text arrives. The breach is already in the pipe by then, so it is read
      // in a later chunk, after the stop.
      const stopGate = breachGate('stop');
      checkBreach(await breachedTurn({ FAKE_STREAM_BREACH_GATE: stopGate }, new AbortController(), () => releaseBreach(stopGate)), 'breach after the stop');

      // The same breach at a terminal match deadline: the first text blocks this thread until the breach is in
      // the pipe and the deadline timer is due, so the timer fires first and the breach is read after it.
      const deadlineGate = breachGate('deadline');
      await withEnv({ ...breachEnv, FAKE_STREAM_BREACH_GATE: deadlineGate }, async () => {
        const history = startMatch({ left: 'codex', right: 'codex', files: [], models: {}, efforts: {}, web: true }, 'Breach at deadline', false);
        let turnStarted = 0, released = false;
        const res = await play({
          task: 'Breach at deadline', left: 'codex', right: 'codex', leftAgent: AGENTS.codex, rightAgent: AGENTS.codex,
          web: true, webExplicit: true, code: false, interactive: false, auto: true, solo: true, turns: 1,
          models: {}, efforts: {}, history, persistHistory: () => {}, quiet: true, noAnim: true, cwd: root,
          turnDeadlineMs: clockDeadlineMs,
          onTurnStart: () => { turnStarted ||= Date.now(); },
          onText: () => {
            if (released) return;
            released = true;
            releaseBreach(deadlineGate, turnStarted + clockDeadlineMs + 50);
          }
        });
        assert.ok(released, 'the stand-in never streamed text, so the breach at the deadline was not tested');
        const attempt = history.turns[0].attempts[0];
        assert.match(attempt.error, /Codex reported .*The reply was discarded\./, `the breach was not recorded: ${attempt.error}`);
        assert.equal(attempt.reply, undefined, 'a breach at the deadline saved a reply');
        assert.equal(attempt.truncated, undefined, 'a breach at the deadline was marked as a deadline cut');
        assert.equal(res.answer, '', 'a breach at the deadline returned text');
        assert.deepEqual(res.log, []);
        assert.equal(res.turns, 0);
        assert.ok(!JSON.stringify(history).includes('Unchecked breach text'), 'breached text reached the saved record');
      });
      ok('a Codex breach with streamed text is a lockdown error that keeps no text, before the timeout, after a stop and at the match deadline');

      // 6. Connector turns (lib/connector-recipes.js). The real Codex recipe runs, and the test stops the turn
      // itself the moment output arrives, so no timer decides the outcome. The same three cases run two ways:
      // against the stand-in CLI where it can start (a connector run refuses a .cmd shim on Windows, by design),
      // and on every platform through a runner stand-in, so the real checker, discard and partial-text logic
      // are checked on Windows too.
      const { recipes } = require('../lib/connector-recipes');
      const stopCodexTurn = async codexRecipe => {
        const stop = new AbortController();
        try {
          await codexRecipe.play(AGENTS.codex, { prompt: 'Compare maple and birch', web: true, usage: createUsage(),
            signal: stop.signal, onOutput: () => stop.abort(new Error('deadline')) });
        } catch (error) { return error; }
        return assert.fail('a stopped connector turn must throw');
      };
      const checkStoppedTurns = (how, { noSearch, breached, searched }) => {
        assert.equal(noSearch.discardReply, true, `${how}: no search at the deadline must be flagged discardReply: ${noSearch.message}`);
        assert.equal(noSearch.partialText, undefined, `${how}: no search at the deadline kept partial text`);
        assert.match(noSearch.message, /no web_search items/, how);
        assert.equal(breached.lockdown, true, `${how}: a breach must be a lockdown error: ${breached.message}`);
        assert.equal(breached.discardReply, true, `${how}: a breach at the deadline must be flagged discardReply`);
        assert.equal(breached.partialText, undefined, `${how}: a breach at the deadline kept partial text`);
        assert.equal(searched.discardReply, undefined, `${how}: a genuine stop was flagged discardReply: ${searched.message}`);
        assert.equal(searched.partialText, 'Checked codex text', how);
      };

      // The real CLI path. On Windows the stand-in is a .cmd shim, so the turn must be refused as section 1
      // does, instead of being run.
      if (process.platform === 'win32') {
        const { runCli } = require('../lib/run');
        await assert.rejects(runCli(AGENTS.codex.bin, [], { nativeWindows: true }),
          /requires a native executable for connector runs on Windows/, 'codex: expected the native executable refusal');
        const refused = await stopCodexTurn(recipes.codex);
        assert.match(refused.message, /requires a native executable for connector runs on Windows/,
          `the connector recipe must refuse the .cmd stand-in on Windows: ${refused.message}`);
        assert.equal(refused.partialText, undefined, 'a refused connector turn kept partial text');
      } else {
        const stoppedCodexTurn = env => withEnv(env, () => stopCodexTurn(recipes.codex));
        checkStoppedTurns('real CLI', {
          noSearch: await stoppedCodexTurn({ FAKE_STREAM_THEN_HANG: 'codex', FAKE_STREAM_PARTIAL: 'Unchecked codex text' }),
          breached: await stoppedCodexTurn({ FAKE_CODEX_ITEM: 'command_execution' }),
          searched: await stoppedCodexTurn({ FAKE_STREAM_THEN_HANG: 'codex', FAKE_STREAM_PARTIAL: 'Checked codex text', FAKE_STREAM_SEARCHED: '1' })
        });
      }

      // The runner stand-in. connector-recipes keeps the runCli it finds when it loads (the seam
      // test/terminal-model-check.js uses), so load a copy that finds this one. It replays the stand-in CLI's
      // event lines in one chunk, like the real output pipe, then keeps the output open until the turn is
      // stopped, as the real CLI does when it hangs.
      const jsonLines = events => events.map(event => JSON.stringify(event)).join('\n') + '\n';
      const search = { id: 'item-search', type: 'web_search', query: 'maple and birch' };
      const searchEvents = [{ type: 'item.started', item: search },
        { type: 'item.completed', item: { ...search, action: { type: 'search' } } }];
      const startEvents = [{ type: 'thread.started', thread_id: 'thread-codex-1' }, { type: 'turn.started' }];
      const partialEvent = text => ({ type: 'item.updated', item: { id: 'item-partial', type: 'agent_message', text } });
      const scenarios = {
        noSearch: { hang: true, lines: jsonLines([...startEvents, partialEvent('Unchecked codex text')]) },
        breached: { hang: false, lines: jsonLines([...startEvents, ...searchEvents,
          { type: 'item.completed', item: { id: 'item-message', type: 'agent_message', text: 'Unchecked breach text' } },
          { type: 'item.completed', item: { type: 'command_execution' } }]) },
        searched: { hang: true, lines: jsonLines([...startEvents, ...searchEvents, partialEvent('Checked codex text')]) }
      };
      const runnerCalls = [];
      let scenario;
      const standInRunCli = (bin, args, options = {}) => new Promise((resolve, reject) => {
        runnerCalls.push({ bin, args, options });
        options.signal?.throwIfAborted();
        const { lines, hang } = scenario;
        options.onOutput?.();
        options.onData?.(lines);
        const finish = code => resolve({ code, stdout: lines, stderr: '' });
        if (!hang) return finish(0);
        const timer = setTimeout(() => reject(new Error('the runner stand-in was never stopped')), 30_000);
        const stopped = () => { clearTimeout(timer); finish(null); };
        if (options.signal?.aborted) stopped();
        else options.signal?.addEventListener('abort', stopped, { once: true });
      });
      const runModule = require('../lib/run');
      const recipesFile = require.resolve('../lib/connector-recipes');
      const loadedRecipes = require.cache[recipesFile];
      const realRunCli = runModule.runCli;
      let injected;
      try {
        runModule.runCli = standInRunCli;
        delete require.cache[recipesFile];
        injected = require(recipesFile);
      } finally {
        runModule.runCli = realRunCli;
        if (loadedRecipes) require.cache[recipesFile] = loadedRecipes;
        else delete require.cache[recipesFile];
      }
      assert.notEqual(injected.recipes, recipes, 'the injected recipes must be a fresh load');
      const injectedTurns = {};
      for (const name of Object.keys(scenarios)) {
        scenario = scenarios[name];
        injectedTurns[name] = await stopCodexTurn(injected.recipes.codex);
      }
      checkStoppedTurns('runner stand-in', injectedTurns);
      assert.equal(runnerCalls.length, 3, 'every connector turn must reach the runner');
      for (const { bin, args, options } of runnerCalls) {
        assert.equal(bin, 'codex');
        assert.ok(args.includes('--json') && args.includes('web_search="live"'), `not the real Codex recipe arguments: ${args}`);
        assert.equal(options.guarded, true, 'a connector turn must run guarded');
        assert.equal(options.nativeWindows, true, 'a connector turn must require a native executable on Windows');
      }
      assert.equal(realRunCli, require('../lib/run').runCli, 'the real runner was not restored');
      ok('a Codex connector turn that failed the search or a lockdown check is flagged discardReply with no partial text at the deadline, a genuine stop keeps its text');

      // The relay and fast handlers get the error a connector turn throws (a stub, no CLI) and must keep
      // nothing from it, even when the error still carries text. A plain deadline error keeps its text.
      const unchecked = 'Unchecked partial text from a refused turn';
      const refusalCases = [
        ['no search', () => Object.assign(new Error('Codex reported no web_search items with web on.'), { discardReply: true, partialText: unchecked }), false],
        ['breach', () => Object.assign(new Error('Codex reported an unlisted tool or item. The reply was discarded.'), { lockdown: true, discardReply: true, partialText: unchecked }), true],
      ];
      const savedJson = id => db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(id)?.raw_json ?? '';
      const stopsAtDeadline = makeError => ({
        id: 'codex', bin: 'codex',
        play: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(makeError()), { once: true }))
      });
      const fastRun = async makeError => {
        const record = startMatch({ players: ['codex', 'claude@second'], files: [], models: {}, efforts: {}, web: true }, 'Fast refusal check', false);
        record.run_mode = 'fast';
        record.closer = false;
        const peer = { id: 'claude@second', bin: 'claude', play: async () => ({ text: 'Complete peer reply' }) };
        let thrown;
        try {
          await runFast({
            record, agents: [stopsAtDeadline(makeError), peer], signal: new AbortController().signal, usage: createUsage(), save: () => {},
            prepare: async () => true, web: () => true,
            promptFor: (_a, t) => t, recordedPrompt: (_a, p) => p, systemPrompt: () => undefined,
            deadlines: { 1: 300 }
          });
        } catch (error) { thrown = error; }
        return { record, thrown, attempt: record.turns[0].attempts.at(-1) };
      };
      for (const [name, makeError, stopsRun] of refusalCases) {
        const { record, thrown, attempt } = await fastRun(makeError);
        assert.equal(Boolean(thrown), stopsRun, `fast ${name}: unexpected run outcome ${thrown?.message}`);
        assert.equal(attempt.reply, undefined, `fast ${name}: a refused turn kept a reply`);
        assert.equal(attempt.truncated, undefined, `fast ${name}: a refused turn was marked as a deadline cut`);
        assert.ok(!(record.warnings ?? []).some(w => w.includes('partial reply was kept')), `fast ${name}: a partial reply was reported as kept`);
        const read = await saveAndRead({ record });
        assert.ok(!JSON.stringify(read).includes(unchecked), `fast ${name}: text reached the run result`);
        assert.ok(!savedJson(record.id).includes(unchecked), `fast ${name}: text reached the saved record`);
      }
      const fastGenuine = await fastRun(() => Object.assign(new Error('stopped'), { partialText: 'Kept fast partial text' }));
      assert.equal(fastGenuine.attempt.truncated, 'deadline');
      assert.ok(fastGenuine.attempt.reply.includes('Kept fast partial text'), fastGenuine.attempt.reply);

      const realCodexPlay = AGENTS.codex.play;
      const relayRun = async makeError => {
        AGENTS.codex.play = stopsAtDeadline(makeError).play;
        try {
          const relayTools = new Map();
          addRunTools(db, { id: account }, relayTools, { stops: new Set(), turnDeadlineMs: 300 });
          const started = await relayTools.get('spar_consult').run({
            project, player: 'codex', question: 'Relay refusal check', web: true, wait_seconds: 10, progress: false
          });
          let final = started;
          const limit = Date.now() + 10_000;
          while (final.status === 'running' && Date.now() < limit) {
            await delay(100);
            final = await relayTools.get('spar_get_run').run({ run_id: started.run_id });
          }
          const result = await relayTools.get('spar_get_run_result').run({ run_id: started.run_id });
          const events = await relayTools.get('spar_get_run_events').run({ run_id: started.run_id });
          return { id: started.run_id, final, result, events };
        } finally { AGENTS.codex.play = realCodexPlay; }
      };
      for (const [name, makeError] of refusalCases) {
        const { id, final, result, events } = await relayRun(makeError);
        assert.notEqual(final.status, 'completed', `relay ${name}: a refused turn completed the run (${final.status})`);
        assert.ok(!JSON.stringify({ final, result, events }).includes(unchecked), `relay ${name}: text reached the run result`);
        assert.ok(!savedJson(id).includes(unchecked), `relay ${name}: text reached the saved record`);
      }
      const relayGenuine = await relayRun(() => Object.assign(new Error('stopped'), { partialText: 'Kept relay partial text' }));
      assert.equal(relayGenuine.final.status, 'completed', `relay genuine deadline ended as ${relayGenuine.final.status}`);
      assert.equal(relayGenuine.result.truncated, 'deadline');
      assert.ok(relayGenuine.result.reply?.includes('Kept relay partial text'), relayGenuine.result.reply);
      ok('relay and fast deadline handlers keep no text for a discardReply error and still keep it for a genuine deadline');
    });
  } finally {
    if (orServer) {
      orServer.closeAllConnections?.();
      await new Promise(resolve => orServer.close(resolve));
    }
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};

if (require.main === module) {
  module.exports(name => console.log('ok:', name)).catch(err => {
    console.error(err);
    process.exit(1);
  });
}
