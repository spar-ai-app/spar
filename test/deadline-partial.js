'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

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

// Deadline for the stand-in CLI cases. The deadline only has to fall after the stand-in has streamed its
// text, and a Windows process start (node behind a .cmd shim) can take longer than 700 ms on a busy
// runner. The stand-in hangs for good once it has streamed, so a longer deadline only adds waiting time.
const cliDeadlineMs = process.platform === 'win32' ? 3000 : 700;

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
        await withEnv({ FAKE_STREAM_THEN_HANG: who === 'gemini' ? 'agy' : who, FAKE_STREAM_PARTIAL: partial }, async () => {
          if (process.platform === 'win32' && who !== 'claude') {
            // On Windows a Codex or Gemini connector turn must start a native .exe: runCli refuses a launch
            // through node or a .cmd shim, because spar cannot prove it stopped everything the turn started.
            // The stand-ins here are .cmd shims, so the turn is refused before the deadline can matter. Check
            // that refusal as the reason; the deadline classification is covered by the next case.
            const { runCli } = require('../lib/run');
            await assert.rejects(runCli(agent.bin, [], { nativeWindows: true }),
              /requires a native executable for connector runs on Windows/, `${who}: expected the native executable refusal`);
            return;
          }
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
      await withEnv({ FAKE_STREAM_THEN_HANG: 'claude', FAKE_STREAM_PARTIAL: 'Unchecked text', FAKE_CONNECTOR_BREACH_FILE: breachFile }, async () => {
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

      // 4. Relay MCP run keeps and marks partial text when a player hits the turn deadline.
      await withEnv({ FAKE_STREAM_THEN_HANG: 'claude', FAKE_STREAM_PARTIAL: 'Partial relay answer' }, async () => {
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
      });
      ok('relay MCP runs keep and mark partial streamed text at the turn deadline');

      // 5. Terminal matches (lib/match.js) keep and mark partial streamed text for CLI and API players.
      for (const [who, agent] of [['claude', AGENTS.claude], ['codex', AGENTS.codex], ['gemini', AGENTS.gemini]]) {
        const partial = `Terminal partial ${who} reply`;
        await withEnv({ FAKE_STREAM_THEN_HANG: who === 'gemini' ? 'agy' : who, FAKE_STREAM_PARTIAL: partial }, async () => {
          const res = await play({
            task: 'Terminal deadline check', left: who, right: who, leftAgent: agent, rightAgent: agent,
            web: true, webExplicit: true, code: false, interactive: false, auto: true, turns: 1,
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
      {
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
          web: false, webExplicit: false, code: false, interactive: false, auto: true, turns: 1,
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
          web: false, webExplicit: false, code: false, interactive: false, auto: true, turns: 1,
          models: {}, efforts: {}, noHistory: true, quiet: true, noAnim: true, cwd: root,
          turnDeadlineMs: 300, clean
        });
        for (const failure of [{}, { partialText: 'Streamed ' + leak }]) {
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
        ok('terminal partial text at the deadline is redacted, and a breach or unverified stream keeps none');
      }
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
