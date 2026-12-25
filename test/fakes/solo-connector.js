'use strict';

// Solo connector runs with the real player adapters, on the desktop and the phone or web (remote) tools.
// The CLIs are the stand-in programs in test/fakes/bin, the Claude API is an injected fetch and the local
// servers run in this process. Runs in its own process and home folder. Prints one line per passed check.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-solo-connector-'));
Object.assign(process.env, { HOME: root, USERPROFILE: root, FAKE_STATE: root, SPAR_HUB_DIR: path.join(root, 'hub'),
  CLAUDE_CONFIG_DIR: path.join(root, '.claude'), CODEX_HOME: path.join(root, '.codex'), SPAR_MANAGED_PATHS: '',
  SPAR_TEST_DISABLE_API_KEYCHAIN: '1', SPAR_TEST_DISABLE_AUTO_PROBE: '1',
  PATH: path.join(__dirname, 'bin') + path.delimiter + process.env.PATH });
for (const name of ['SPAR_CONNECTOR_OPENROUTER_API_KEY', 'SPAR_TEST_ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'FAKE_LIVE']) delete process.env[name];
// Windows requires a native executable. Run the same stand-in script with node.exe.
if (process.platform === 'win32') {
  const run = require('../../lib/run');
  const { runCli } = run;
  run.runCli = (bin, args, options) => bin === 'codex' && options?.nativeWindows
    ? runCli(bin, [path.join(__dirname, 'codex-cli.js'), ...args], { ...options, launch: { command: process.execPath, prefix: [] } })
    : runCli(bin, args, options);
}
require('./connector-notification');
require('./windows-dpapi');
if (process.platform !== 'win32') require('../../lib/api-key-store').newRef = () => 'file';

// before: called once when the run itself asks for its usage store, after the start and before its turn.
// refusal: the status and body the Claude API answers with instead of a reply.
const hook = {};
const silentWas = require('../../lib/hub/run-leases').timings.silent;
const usage = require('../../lib/usage');
const { createUsage } = usage;
usage.createUsage = (...args) => {
  const { before } = hook;
  delete hook.before;
  before?.();
  const meters = createUsage(...args);
  const stoppedNow = Object.getOwnPropertyDescriptor(meters, 'stopped');
  Object.defineProperty(meters, 'stopped', { configurable: true, enumerable: true, get: () => hook.stopped ?? stoppedNow.get() });
  return meters;
};

const keys = require('../../lib/api-keys');
const { configure } = require('../../lib/anthropic-budget');
const { recipes } = require('../../lib/connector-recipes');
const { openHub, addAccount, addProject } = require('../../lib/hub/store');
const { addRunTools, runScope } = require('../../lib/hub/runs');
const { callTool } = require('../../lib/hub/mcp');
const { timings } = require('../../lib/hub/run-leases');
const { matchDetails } = require('../../lib/hub/matches');
const fixture = require('./local-openai-server');

const paid = 'anthropic:claude-haiku-5-5@cedar';
const router = 'openrouter:fixture/pond';
const secret = 'fixture-solo-pond-key';
const init = { type: 'system', subtype: 'init', session_id: 'sess-solo', tools: [], mcp_servers: [] };
const says = text => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const thread = { type: 'thread.started', thread_id: 'thread-solo' };
const wrote = text => ({ type: 'item.completed', item: { type: 'agent_message', text } });
const stopped = error => ({ type: 'turn.failed', error });
const block = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const broke = result => ({ type: 'result', subtype: 'success', is_error: true, result });
const live = (events, code = 0, wait = 0) => { process.env.FAKE_LIVE = JSON.stringify({ events, code, wait }); };
let sent = 0;
global.fetch = async () => {
  sent++;
  if (hook.refusal) return new Response(hook.refusal.body, { status: hook.refusal.status });
  return new Response([
    { type: 'message_start', message: { usage: { input_tokens: 9 } } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half' } },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
};

const servers = [];
async function listen(options) {
  const { server } = fixture(options);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function addCedar() {
  keys.add('anthropic', 'cedar', 'fixture-solo-cedar-key');
  configure(['--cap', '5', '--until', new Date(Date.now() + 7_200_000).toISOString()], () => {}, keys.budgetPaths('anthropic', 'cedar'));
}
const removeCedar = () => keys.edit('remove', 'anthropic', 'cedar', undefined, keys.removalTarget('anthropic', 'cedar'));

(async () => {
  fs.mkdirSync(path.join(root, '.spar'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, '.spar', 'lockdown-probes.json'), JSON.stringify(['claude', 'codex'].map(provider => ({
    provider, platform: process.platform, recipe: recipes[provider].id, version: `fake-${provider} 1.0`, passed: true }))), { mode: 0o600 });
  fs.mkdirSync(process.env.CODEX_HOME, { mode: 0o700 });
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), '{"token":"synthetic"}', { mode: 0o600 });
  const db = openHub(process.env.SPAR_HUB_DIR);
  try {
    const account = addAccount(db, 'local', 'Solo caller');
    const project = addProject(db, 'Lake project');
    const surfaces = [false, true].map(remote => {
      const tools = new Map();
      addRunTools(db, { id: account }, tools, { stops: new Set(), remote });
      return [remote ? 'phone and web' : 'desktop', tools];
    });
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run(router, 'fixture', 2);
    for (const limit of [['loop', '1000'], ['burst', '1000']]) require('../../lib/hub/run-guards').configure(db, limit);
    const options = { secret: secret + '-pond' };
    const add = (alias, url, name) => keys.add('local', alias, secret + '-' + alias,
      { url, model: alias, displayName: name, contextTokens: 8192, auto: false });
    add('pond', await listen(options), 'Pond');
    add('gate', await listen({ secret: 'fixture-solo-other-key' }), 'Gate');

    for (const [surface, tools] of surfaces) {
      const call = async (name, args) => {
        const result = await callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked');
        const text = result.content[0].text;
        return result.isError ? { error: text, ...result.structuredContent } : JSON.parse(text);
      };
      const plan = (player, args = { solo: true }) =>
        call('plan_run', { project, task: 'Name a boat', players: [player], web: false, recall: false, ...args });
      const run = async (player, args) => {
        const preview = await plan(player, args);
        assert.ok(preview.plan_id, player + ': ' + JSON.stringify(preview));
        const started = await call('start_run', { plan_id: preview.plan_id, wait_seconds: 0 });
        assert.ok(started.run_id, player + ': ' + JSON.stringify(started));
        for (let tries = 0; tries < 600; tries++) {
          const status = await call('get_run', { run_id: preview.plan_id });
          if (status.status !== 'running') {
            const record = matchDetails(db, db.prepare('SELECT * FROM matches WHERE id = ?').get(preview.plan_id), -1, 0, false);
            const result = await call('get_run_result', { run_id: preview.plan_id });
            return { status, result, record, attempts: record.turns.flatMap(turn => turn.attempts) };
          }
          await delay(20);
        }
        return assert.fail('the run did not end');
      };
      const cut = ({ status, result, attempts }, text) => {
        assert.deepEqual([status.status, status.cause, result.cause], ['error', 'cut_off', 'cut_off'], JSON.stringify(status));
        assert.equal(result.reply, text, JSON.stringify(result));
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].reply, text);
      };

      // The same output is a whole answer without solo. Only a player that was told solo reports it as cut off.
      const players = [['claude', [init, says('Half')]], ['codex', [thread, wrote('Half'), stopped({ message: 'Stopped' })]]];
      for (const [player, events] of players) {
        live(events);
        cut(await run(player), 'Half');
        const pair = await run(player, { turns: 1 });
        assert.equal(pair.status.status, 'completed', player + ': ' + JSON.stringify(pair.status));
        assert.equal(pair.result.reply, 'Half');
      }
      // Text without the end mark of its turn is not a whole answer, with any exit code. Codex ends with
      // turn.completed. A message it was still writing counts as text too.
      const writing = { type: 'item.updated', item: { type: 'agent_message', text: 'Half' } };
      for (const code of [0, 1]) {
        for (const event of [wrote('Half'), writing]) {
          live([thread, event], code);
          cut(await run('codex'), 'Half');
        }
        live([init, says('Half')], code);
        cut(await run('claude'), 'Half');
      }
      // Claude can write a text block without streaming it. The text of an error result is never an answer.
      const use = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'look', name: 'WebSearch', input: {} }] } };
      live([init, block('Half'), block('Overloaded'), broke('Overloaded')], 1);
      cut(await run('claude'), 'Half');
      live([{ ...init, tools: ['WebSearch'] }, block('Half'), use], 1);
      cut(await run('claude', { solo: true, web: true }), 'Half');
      live([init, block('Overloaded'), broke('Overloaded')], 1);
      const errored = await run('claude');
      assert.deepEqual([errored.status.status, errored.attempts[0].reply], ['error', undefined], JSON.stringify(errored.status));
      // Claude can stream the text of the error too. It is cut from the end of what was streamed.
      live([init, says('Half'), says('Overloaded'), broke('Overloaded')], 1);
      cut(await run('claude'), 'Half');
      live([init, says('Overloaded'), broke('Overloaded')], 1);
      const streamed = await run('claude');
      assert.deepEqual([streamed.status.status, streamed.attempts[0].reply], ['error', undefined], JSON.stringify(streamed.status));
      // The silence watchdog stops Codex while it writes a newer message. That message is saved, not the finished one.
      const { silent } = timings;
      timings.silent = 1500;
      try {
        live([thread, wrote('Old'), writing], 0, 60_000);
        const quiet = await run('codex');
        assert.deepEqual([quiet.status.status, quiet.status.error_code, quiet.attempts[0].reply], ['error', 'no_output_timeout', 'Half'],
          JSON.stringify(quiet.status));
      } finally { timings.silent = silent; }
      live([thread, wrote('Half'), { type: 'turn.completed' }]);
      const whole = await run('codex');
      assert.deepEqual([whole.status.status, whole.status.cause, whole.result.reply], ['completed', undefined, 'Half'], JSON.stringify(whole.status));
      // The exit code of Codex does not matter once its turn failed. The search and lockdown checks come first.
      const web = { solo: true, web: true };
      const searched = { type: 'item.completed', item: { id: 'web-1', type: 'web_search', action: { type: 'search', query: 'boats' } } };
      const command = { type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution', command: 'ls' } };
      for (const code of [0, 1]) {
        const failed = [wrote('Half'), stopped({ message: 'Stopped' })];
        live([thread, ...failed], code);
        cut(await run('codex'), 'Half');
        live([thread, searched, ...failed], code);
        cut(await run('codex', web), 'Half');
        for (const [events, args, reason] of [[[thread, ...failed], web, 'codex_search_missing'],
          [[thread, command, ...failed], undefined, 'tool_lockdown']]) {
          live(events, code);
          const dropped = await run('codex', args);
          assert.deepEqual([dropped.status.status, dropped.status.error_code, dropped.status.cause], ['error', reason, 'other'],
            code + ': ' + JSON.stringify(dropped.status));
          assert.ok(dropped.attempts.every(attempt => attempt.reply === undefined), reason + ' keeps no text');
        }
      }
      addCedar();
      sent = 0;
      cut(await run(paid), 'Half');
      assert.equal(sent, 1, 'a solo answer that was cut off is not continued');
      // A key the provider refuses is a key problem. An account without credit is still a budget problem.
      for (const [status, body, cause, words] of [[401, '', 'sign_in', /has no usable API key/], [403, '', 'sign_in', /has no usable API key/],
        [400, 'Your credit balance is too low', 'limit', /budget is unavailable/]]) {
        hook.refusal = { status, body };
        const denied = await run(paid);
        delete hook.refusal;
        assert.deepEqual([denied.status.status, denied.status.error_code, denied.status.cause], ['error', 'api_budget_unavailable', cause],
          status + ': ' + JSON.stringify(denied.status));
        const notice = denied.status.notices.find(line => line.includes(`(HTTP ${status})`));
        assert.match(notice ?? '', words, JSON.stringify(denied.status.notices));
        if (cause === 'sign_in') assert.doesNotMatch(notice, /budget is unavailable/);
      }
      console.log(`${surface}: solo reaches the Claude, Codex and Claude API players, and an answer without its end is cut_off`);

      for (const [error, code, cause] of [[{ code: 'usage_limit', message: 'Stopped' }, 0, 'limit'], [{ code: 'usage_limit', message: 'Stopped' }, 1, 'limit'],
        [{ message: 'usage limit' }, 1, 'other']]) {
        live([thread, stopped(error)], code);
        const limited = await run('codex');
        assert.deepEqual([limited.status.status, limited.status.cause], ['error', cause], JSON.stringify(limited.status));
        assert.equal(limited.attempts.length, 1, 'a player at its limit is not asked again');
        assert.equal(limited.attempts[0].reply, undefined);
      }
      // Text before the limit is kept, and the cause is still the limit.
      for (const code of [0, 1]) {
        live([thread, wrote('Half'), stopped({ code: 'usage_limit', message: 'Stopped' })], code);
        const limited = await run('codex');
        assert.deepEqual([limited.status.status, limited.status.cause, limited.result.cause, limited.result.reply, limited.attempts[0].reply],
          ['error', 'limit', 'limit', 'Half', 'Half'], code + ': ' + JSON.stringify(limited.status));
        assert.equal(limited.attempts.length, 1);
      }
      console.log(`${surface}: Codex at its usage limit is a limit, from the code of the error only`);

      // Stopping a solo turn keeps the newest text, for a cancel and for the stop switch.
      const stopFile = path.join(root, '.spar', 'STOP');
      const stops = [['cancel_run', id => call('cancel_run', { run_id: id }), 'cancelled'],
        ['spar stop', () => fs.writeFileSync(stopFile, JSON.stringify({ when: new Date().toISOString(), reason: 'test' }), { mode: 0o600 }), 'stopped']];
      for (const [player, events] of [['claude', [init, says('Half')]], ['codex', [thread, wrote('Half')]]]) {
        for (const [how, stop, state] of stops) {
          fs.rmSync(path.join(root, 'live-pid'), { force: true });
          live(events, 0, 60_000);
          const preview = await plan(player);
          assert.ok((await call('start_run', { plan_id: preview.plan_id, wait_seconds: 0 })).run_id);
          for (let tries = 0; tries < 500 && !fs.existsSync(path.join(root, 'live-pid')); tries++) await delay(20);
          await delay(700);
          await stop(preview.plan_id);
          let status;
          for (let tries = 0; tries < 600; tries++) {
            status = await call('get_run', { run_id: preview.plan_id });
            if (status.status !== 'running') break;
            await delay(20);
          }
          const result = await call('get_run_result', { run_id: preview.plan_id });
          fs.rmSync(stopFile, { force: true });
          assert.deepEqual([status.status, result.reply], [state, 'Half'], player + ' ' + how + ': ' + JSON.stringify(result));
        }
      }
      console.log(`${surface}: a stopped solo turn keeps the newest text`);

      // A known limit or paid stop is the cause, whatever else ends the turn. The player here is a stand-in that
      // ends exactly as named.
      const { AGENTS } = require('../../lib/agents');
      const real = AGENTS.codex.play;
      const atAbort = fields => ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort',
        () => reject(Object.assign(new Error('Stopped'), { partialText: 'Half' }, fields))));
      try {
        timings.silent = 300;
        // After a watchdog stop, a known limit is the cause, so the error code is not the watchdog's.
        for (const [fields, errorCode] of [[{ usageLimit: true }, 'player_failed'], [{ runFailure: 'usage_limit' }, 'usage_limit'],
          [{ overage: true }, 'paid_overage']]) {
          AGENTS.codex.play = atAbort(fields);
          const quiet = await run('codex');
          assert.deepEqual([quiet.status.status, quiet.status.cause, quiet.status.error_code, quiet.result.reply], ['error', 'limit', errorCode, 'Half'],
            JSON.stringify(fields) + ' ' + JSON.stringify(quiet.status));
        }
        timings.silent = silentWas;
        for (const fields of [{ runFailure: 'usage_limit' }, { code: 'weekly_cap_reported', runFailure: 'weekly_cap' }]) {
          AGENTS.codex.play = async () => { throw Object.assign(new Error('Stopped'), { partialText: 'Half' }, fields); };
          const limited = await run('codex');
          assert.deepEqual([limited.status.cause, limited.result.reply], ['limit', 'Half'], JSON.stringify(limited.status));
        }
        AGENTS.codex.play = async () => { hook.stopped = 'The paid amount is used up.'; throw Object.assign(new Error('Stopped'), { partialText: 'Half' }); };
        const paidOut = await run('codex');
        delete hook.stopped;
        assert.deepEqual([paidOut.status.error_code, paidOut.status.cause, paidOut.result.reply], ['paid_overage', 'limit', 'Half'],
          JSON.stringify(paidOut.status));
        const notice = 'This turn moved onto paid extra usage.';
        AGENTS.codex.play = async () => ({ text: 'Half', cutShort: true, paidStop: notice });
        const overpaid = await run('codex');
        assert.deepEqual([overpaid.status.cause, overpaid.result.reply], ['limit', 'Half'], JSON.stringify(overpaid.status));
        const { warnings } = overpaid.record;
        assert.equal(warnings.filter(line => line === notice).length, 1, 'the paid stop is named once: ' + JSON.stringify(warnings));
        assert.equal(new Set(warnings).size, warnings.length, 'no warning twice: ' + JSON.stringify(warnings));
        // Without solo, the deadline warning reads as a sentence.
        const short = new Map();
        addRunTools(db, { id: account }, short, { stops: new Set(), turnDeadlineMs: 1000 });
        AGENTS.codex.play = atAbort({});
        const call2 = async (name, args) => JSON.parse((await callTool(short, { name: 'spar_' + name, arguments: args }, 'masked')).content[0].text);
        const preview = await plan('codex', { turns: 1 });
        await call2('start_run', { plan_id: preview.plan_id, wait_seconds: 0 });
        let ended;
        for (let tries = 0; tries < 300; tries++) {
          ended = await call2('get_run_result', { run_id: preview.plan_id });
          if (ended.status !== 'running') break;
          await delay(20);
        }
        assert.ok(ended.warnings?.includes('codex reached the 1s deadline; its partial reply was kept.'), JSON.stringify(ended.warnings));
      } finally { AGENTS.codex.play = real; timings.silent = silentWas; delete hook.stopped; }
      console.log(`${surface}: a known limit or paid stop is the cause, also after the watchdog or without a flag on the error`);

      // A limit the player had reported is still the cause when the deadline stops the turn afterwards.
      const reject = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } };
      const deadlined = new Map();
      addRunTools(db, { id: account }, deadlined, { stops: new Set(), remote: false, turnDeadlineMs: 3000 });
      const call3 = async (name, args) => JSON.parse((await callTool(deadlined, { name: 'spar_' + name, arguments: args }, 'masked')).content[0].text);
      for (const [player, events] of [['claude', [init, reject, says('Half')]],
        ['codex', [thread, wrote('Half'), stopped({ code: 'usage_limit', message: 'Stopped' })]]]) {
        live(events, 0, 60_000);
        const preview = await plan(player);
        await call3('start_run', { plan_id: preview.plan_id, wait_seconds: 0 });
        let ended;
        for (let tries = 0; tries < 600; tries++) {
          ended = await call3('get_run_result', { run_id: preview.plan_id });
          if (ended.status !== 'running') break;
          await delay(20);
        }
        assert.deepEqual([ended.cause, ended.reply?.startsWith('Half')], ['limit', true], player + ': ' + JSON.stringify(ended));
      }
      console.log(`${surface}: a limit seen before the deadline is still the cause`);

      // Alone, an error result that exits 0 is a failure, not the answer. Its text is in the warnings.
      for (const [events, cause] of [[[], 'other'], [[reject], 'limit']]) {
        live([init, ...events, { type: 'result', subtype: 'success', is_error: true, result: 'Declined spruce' }], 0);
        const declined = await run('claude');
        assert.deepEqual([declined.status.status, declined.status.cause, declined.result.reply || ''], ['error', cause, ''],
          JSON.stringify(declined.status) + JSON.stringify(declined.result));
        assert.ok(declined.record.warnings.some(line => line.includes('Declined spruce')), JSON.stringify(declined.record.warnings));
      }
      // A key that lies across the length limit of the warning is replaced before the cut.
      live([init, { type: 'result', subtype: 'success', is_error: true, result: 'z'.repeat(482) + ' sk-ant-api03-' + 'Qr7'.repeat(30) }], 0);
      const keyed = await run('claude');
      assert.ok(keyed.record.warnings.some(line => line.includes('zzz')), JSON.stringify(keyed.record.warnings));
      assert.ok(!keyed.record.warnings.join('\n').includes('sk-ant'), JSON.stringify(keyed.record.warnings));
      console.log(`${surface}: an error result is never the solo answer`);

      live([init, broke('Prompt is too long')], 1);
      const long = await run('claude');
      assert.ok(long.record.warnings.some(line => line.includes('The player reported an error: Prompt is too long')),
        JSON.stringify(long.record.warnings));
      assert.doesNotMatch(JSON.stringify([long.status, long.result, long.record]), /sign-in on this computer/);
      console.log(`${surface}: a too long prompt is not recorded as a sign-in problem`);

      // A limit that the model check finds is a limit too, and the time it ends is shown.
      for (const player of ['claude:finch-full', 'claude:finch-rate', 'codex:finch-rate']) {
        const { status, result, attempts } = await run(player);
        assert.deepEqual([status.status, status.error_code, status.cause, result.cause], ['error', 'usage_limit', 'limit', 'limit'],
          player + ': ' + JSON.stringify(status));
        assert.ok(status.notices.some(line => /resets in 5[456] min/.test(line)), player + ': ' + JSON.stringify(status.notices));
        assert.equal(attempts.length, 0, player + ' gets no question');
        fs.rmSync(path.join(root, '.spar', 'usage.json'), { force: true });
      }
      console.log(`${surface}: a limit found by the model check is a limit and says when it ends`);

      options.length = true;
      for (const args of [undefined, { turns: 1 }]) {
        const long = await run('local:pond', args);
        if (!args) cut(long, 'Blue Lake Supply');
        assert.equal(long.status.status, 'error');
        assert.equal(long.status.error_code, 'local_length');
        assert.equal(long.result.reply, 'Blue Lake Supply');
        assert.ok(long.record.warnings.some(line => /model limit/.test(line)), JSON.stringify(long.record.warnings));
      }
      delete options.length;
      // A stream that breaks keeps the text from before it broke.
      options.delay = 50;
      for (const broken of ['error', 'drop']) {
        options[broken] = true;
        cut(await run('local:pond'), 'Blue');
        delete options[broken];
      }
      delete options.delay;
      assert.equal((await run('local:pond')).status.status, 'completed');
      console.log(`${surface}: the part of a local answer that came before the length limit is saved and shown`);

      const refused = await plan('local:gate');
      assert.equal(refused.cause, 'sign_in', JSON.stringify(refused));
      assert.match(refused.error, /Gate rejected the API key/);
      assert.doesNotMatch(refused.error, /unreachable|asleep/);
      const named = await plan('local:gate', { turns: 1 });
      assert.match(named.error, /Gate rejected the API key/);
      assert.equal(named.cause, undefined);

      // The key goes away between the plan and the start, and then between the start and the turn.
      const planned = await plan(paid);
      assert.ok(planned.plan_id, JSON.stringify(planned));
      removeCedar();
      const missing = await call('start_run', { plan_id: planned.plan_id, wait_seconds: 0 });
      assert.equal(missing.cause, 'sign_in', JSON.stringify(missing));
      assert.match(missing.error, /API key is missing/);
      assert.doesNotMatch(missing.error, /budget/i);
      addCedar();
      const late = await plan(paid);
      const before = sent;
      hook.before = removeCedar;
      const begun = await call('start_run', { plan_id: late.plan_id, wait_seconds: 0 });
      assert.ok(begun.run_id, JSON.stringify(begun));
      let ended;
      for (let tries = 0; tries < 300; tries++) {
        ended = await call('get_run', { run_id: late.plan_id });
        if (ended.status !== 'running') break;
        await delay(20);
      }
      assert.deepEqual([ended.status, ended.cause], ['error', 'sign_in'], JSON.stringify(ended));
      const notice = ended.notices.find(line => /key was removed/.test(line));
      assert.match(notice ?? '', /has no usable API key/, JSON.stringify(ended.notices));
      assert.doesNotMatch(notice, /budget is unavailable/);
      assert.equal(sent, before, 'nothing is sent without the key');
      process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY = 'fixture-solo-router-key';
      const routed = await plan(router);
      assert.ok(routed.plan_id, JSON.stringify(routed));
      delete process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY;
      const unrouted = await call('start_run', { plan_id: routed.plan_id, wait_seconds: 0 });
      assert.equal(unrouted.cause, 'sign_in', JSON.stringify(unrouted));
      assert.match(unrouted.error, /API key is missing/);
      console.log(`${surface}: a refused local key and a removed API key are a sign-in problem, not an unreachable PC or a budget limit`);
    }
  } finally {
    for (const server of servers) server.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
