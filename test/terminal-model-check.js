'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A terminal model check must start the CLI as a terminal match does, so it never asks for the Windows
// connector process guard (runCli asks for it whenever a launch is guarded). A connector run keeps it.
module.exports = async function testTerminalModelCheck(ok) {
  const run = require('../lib/run');
  const { claudeAccount, createUsage, withAccounts } = require('../lib/usage');
  const file = require.resolve('../lib/connector-recipes');
  const original = require.cache[file];
  const realRunCli = run.runCli;
  const calls = [];
  const replies = {
    agy: { event: 'result', result: { response: 'OK' } },
    codex: { type: 'item.completed', item: { type: 'agent_message', text: 'OK' } }
  };
  let failure;
  run.runCli = async (bin, args, options) => {
    calls.push({ bin, args, options });
    if (args.includes('--help')) return { code: 0, stdout: '  -m, --model <name>\n', stderr: '' };
    const stdout = replies[bin] ? [replies[bin]].flat().map(event => JSON.stringify(event) + '\n').join('') : '';
    if (failure?.stderr) options.onStderr?.(failure.stderr);
    // runCli records each event before the check reads the failure.
    if (stdout) options.usage?.observe?.(options.playerId, replies[bin]);
    if (stdout) options.onData?.(stdout);
    if (failure?.error) throw failure.error;
    return { code: 0, stdout, stderr: '', ...failure };
  };
  // A connector Gemini turn gets a made-up sign-in copy, so it never reads this computer's token.
  const gemini = require('../lib/connector-gemini');
  const realGemini = { ...gemini };
  Object.assign(gemini, {
    geminiScratch: () => fs.mkdtempSync(path.join(os.tmpdir(), 'spar-check-gemini-')),
    geminiConnectorHome: home => ({ env: { HOME: home }, signIn: 'fixture sign-in' }),
    geminiCopyChanged: () => false,
    keepGeminiToken: async () => 'unchanged',
    geminiPrivateDirectory: () => {}
  });
  let recipes;
  try {
    // connector-recipes keeps the runCli it finds when it loads, so load a copy that finds the stand-in.
    delete require.cache[file];
    recipes = require(file);
  } finally {
    Object.assign(gemini, realGemini);
    run.runCli = realRunCli;
    if (original) require.cache[file] = original;
    else delete require.cache[file];
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-terminal-check-'));
  try {
    for (const [id, bin] of [['gemini', 'agy'], ['codex', 'codex']]) {
      calls.length = 0;
      await recipes.checkModel({ id, bin }, 'fixture-model');
      const stream = calls.filter(call => !call.args.includes('--help'));
      assert.equal(stream.length, 1, id + ' check starts one model turn');
      assert.ok(!stream[0].options.guarded, id + ' terminal check must not ask for the connector guard');
      assert.equal(stream[0].options.terminal, true);
      assert.equal(stream[0].options.nativeWindows, false);
      assert.ok(calls.every(call => !call.options.guarded));
    }
    calls.length = 0;
    await recipes.runConnectorStream(recipes.recipes.gemini, [], { cwd: home, env: {}, input: '' });
    assert.equal(calls[0].options.guarded, true, 'connector runs keep the guard');
    assert.equal(calls[0].options.nativeWindows, true);

    // A failed check names the reason in spar's own words and never forwards what the CLI wrote.
    const refused = async (event, stderr = '') => {
      replies.codex = event;
      failure = { code: 1, stderr };
      const error = await recipes.checkModel({ id: 'codex', bin: 'codex' }, 'fixture-model').then(assert.fail, error => error);
      assert.equal(error.modelRefusal, error.message);
      assert.doesNotMatch(error.message, /private-marker/);
      return error.message;
    };
    const reset = Math.floor(Date.now() / 1000) + 55 * 60;
    assert.match(await refused({ type: 'error', message: 'usage limit private-marker', resets_at: reset }),
      /^ChatGPT \(Codex\)'s plan limit is used up, so model fixture-model was not checked\. Limit: window not reported, resets in 5[45] min, at .+\.$/);
    const cached = (name, at) => ({ windows: [{ name, used: 100, reset: at }] });
    // spar cannot verify a Codex account, so a saved Codex window is never named.
    const codexUsage = createUsage({ home });
    codexUsage.observe('codex', { type: 'token_count', rate_limits: {
      primary: { used_percent: 100, window_minutes: 300, resets_at: reset } } });
    replies.codex = undefined;
    failure = { code: 1, stderr: 'usage limit private-marker' };
    await assert.rejects(recipes.checkModel({ id: 'codex', bin: 'codex' }, 'fixture-model', { usage: codexUsage }),
      /Limit: window not reported, reset time not reported/);
    // A rejection with no window replaces the latest reading. The one from before the check still names it.
    await withAccounts(async () => {
      const usage = createUsage({ home });
      claudeAccount('claude@finch', { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', orgId: 'finch-org' });
      usage.observe('claude@finch', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
        unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset } } } });
      replies.claude = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } };
      failure = { code: 1, stderr: '' };
      await assert.rejects(recipes.checkModel({ id: 'claude@finch', bin: 'claude' }, 'fixture-model', { usage, top: home }),
        /Limit: five_hour, resets in 5[45] min/);
    });
    // The newer reading is used first: 90 percent before the check, 100 percent during it. A bare refusal
    // after a full reading takes the one from before.
    const full = (used, name = 'five_hour') => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
      unifiedWindows: { [name]: { utilization: used, resetsAt: reset } } } });
    const signedIn = (folder, run) => withAccounts(async () => {
      const own = path.join(home, folder);
      claudeAccount('claude', { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', orgId: 'finch-org' });
      const usage = createUsage({ home: own });
      const checked = async (event, stderr = '') => {
        replies.claude = event;
        failure = { code: 1, stderr };
        return recipes.checkModel({ id: 'claude', bin: 'claude' }, 'fixture-model', { usage, top: home })
          .then(assert.fail, error => error.message);
      };
      await run(usage, checked, path.join(own, '.spar', 'usage.json'));
    });
    await signedIn('newer', async (usage, checked) => {
      usage.observe('claude', full(0.9));
      assert.match(await checked(full(1), 'usage limit'), /Limit: five_hour, resets in 5[45] min/);
      assert.match(await checked({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }),
        /Limit: five_hour, resets in 5[45] min/);
    });
    // One filter covers the names the CLI reports and the names in the saved file.
    await signedIn('names', async (usage, checked, file) => {
      const unnamed = /Limit: window not reported, resets in 5[45] min/;
      assert.match(await checked({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected',
        unifiedWindows: {
          seven_day: { utilization: 1, resetsAt: reset + 7200 },
          'x private-marker': { utilization: 1, resetsAt: reset, status: 'rejected' }
        } } }), unnamed);
      const rename = name => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('"five_hour"', JSON.stringify(name)));
      for (const name of ['x private-marker', 'five_hour (private-marker min)', 'five_hour (5 min) private-marker']) {
        const live = await checked(full(1, name), 'usage limit');
        assert.match(live, unnamed);
        assert.doesNotMatch(live, /private-marker/);
        usage.observe('claude', full(1));
        rename(name);
        const saved = await checked(undefined, 'usage limit');
        assert.match(saved, unnamed);
        assert.doesNotMatch(saved, /private-marker/);
      }
      usage.observe('claude', full(1));
      rename('Primary_2 (300 min)');
      assert.match(await checked(undefined, 'usage limit'), /Limit: Primary_2 \(300 min\), resets in 5[45] min/);
    });
    // A real Codex turn names a used up limit too.
    replies.codex = { type: 'token_count', rate_limits: { primary: { used_percent: 100, window_minutes: 300, resets_at: reset } } };
    failure = { code: 1, stderr: 'private-marker' };
    await assert.rejects(recipes.recipes.codex.play({ id: 'codex', bin: 'codex', configDir: home },
      { prompt: 'fixture', web: false, usage: createUsage({ home: path.join(home, 'codex-turn') }) }),
    error => /^ChatGPT \(Codex\)'s plan limit is used up\. Limit: primary \(300 min\), resets in 5[45] min, at .+\.$/.test(error.message));
    // A window name the CLI made up is never shown.
    replies.claude = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'x private-marker\n' } };
    failure = { code: 1, stderr: '' };
    await assert.rejects(recipes.checkModel({ id: 'claude', bin: 'claude' }, 'fixture-model'),
      error => /Limit: window not reported/.test(error.message) && !/private-marker/.test(error.message));
    // A wrong type at the top does not hide the used up window inside, or its reset time.
    replies.claude = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'x private-marker',
      unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset } } } };
    await assert.rejects(recipes.checkModel({ id: 'claude', bin: 'claude' }, 'fixture-model'),
      /Limit: five_hour, resets in 5[45] min/);
    // An array must not pick up the reset from another window.
    replies.claude.rate_limit_info.rateLimitType = ['seven_day'];
    replies.claude.rate_limit_info.unifiedWindows.seven_day = { utilization: 0.2, resetsAt: reset + 7200 };
    await assert.rejects(recipes.checkModel({ id: 'claude', bin: 'claude' }, 'fixture-model'),
      /Limit: five_hour, resets in 5[45] min/);
    replies.claude = undefined;
    // A failed Gemini turn with a sign-in text and a clear plan limit names the limit.
    const turn = () => recipes.recipes.gemini.play({ id: 'gemini', bin: 'agy' }, { prompt: 'fixture', web: true });
    for (const code of [1, 0]) {
      replies.agy = code ? undefined : { event: 'result', result: { response: '' } };
      failure = { code, stderr: 'Please sign in\n' };
      await assert.rejects(turn(), /^Error: Gemini sign-in has expired/);
      failure = { code, stderr: 'Please sign in\nresource_exhausted private-marker\n' };
      await assert.rejects(turn(), error => {
        assert.equal(error.message, "Gemini's plan limit is used up. Limit: window not reported, reset time not reported.");
        assert.equal(Boolean(error.lockdownUnverified), code === 0);
        return true;
      });
    }
    // Alone, a connector Gemini answer is whole only when a result reports success. Other text is kept as a part.
    const wrote = { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'Half' } };
    const ended = more => ({ event: 'result', result: { status: 'SUCCESS', response: 'Half', ...more } });
    const alone = () => recipes.recipes.gemini.play({ id: 'gemini', bin: 'agy' }, { prompt: 'fixture', web: true, solo: true });
    for (const [events, code, incomplete, text = 'Half'] of [[[wrote, ended()], 0, undefined], [[wrote], 0, true], [[wrote], 1, true],
      [[wrote, ended({ finished_reason: 'MAX_TOKENS' })], 0, true],
      // A result that names no status reports no success.
      [[wrote, ended({ status: undefined })], 0, true], [[ended({ status: undefined })], 0, true],
      // The newest text of a part that was cut off wins over the pieces collected before it.
      [[wrote, ended({ status: undefined, response: 'Half finished' })], 0, true, 'Half finished']]) {
      replies.agy = events;
      failure = { code, stderr: '' };
      const answer = await alone();
      assert.deepEqual([answer.text, answer.incomplete], [text, incomplete], JSON.stringify(events) + ' ' + code);
    }
    // The time limit stops Codex while it writes a newer message. That message is kept, not the finished one.
    const message = (type, text) => ({ type, item: { type: 'agent_message', text } });
    const stopped = async (events, solo) => {
      replies.codex = [{ type: 'thread.started', thread_id: 'thread-finch' }, ...events];
      failure = { error: Object.assign(new Error('codex timed out'), { timedOut: true }) };
      return recipes.recipes.codex.play({ id: 'codex', bin: 'codex', configDir: home }, { prompt: 'fixture', web: false, solo })
        .then(assert.fail, error => error.partialText);
    };
    for (const solo of [true, false]) {
      assert.equal(await stopped([message('item.completed', 'Old'), message('item.updated', 'Newer')], solo), 'Newer');
      assert.equal(await stopped([message('item.updated', 'Old'), message('item.completed', 'Newer')], solo), 'Newer');
    }
    replies.codex = undefined;
    replies.agy = [wrote];
    failure = { code: 0, stderr: '' };
    await assert.rejects(turn(), /did not return a checked reply/);
    replies.agy = undefined;
    assert.match(await refused(undefined, 'Not logged in private-marker'), /sign-in has expired or is missing.*Run codex login/);
    assert.equal(await refused(undefined, 'Unknown model fixture-model'), 'Unknown model fixture-model');
    // A CLI's own locked database is not spar's hub.
    assert.equal(await refused(undefined, 'database is locked'), 'The CLI could not verify model fixture-model.');
    assert.match(await refused({ type: 'error', error: { code: 'usage_limit_reached', resets_at: reset } }),
      /plan limit is used up.*resets in 55 min/);
    replies.claude = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected',
      unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset } } } };
    failure = { code: 1, stderr: 'private-marker' };
    await assert.rejects(recipes.checkModel({ id: 'claude@finch', bin: 'claude' }, 'fixture-model', { top: home }),
      /claude@finch.*Limit: five_hour, resets in 55 min/);
    assert.match(await refused({ type: 'error', message: 'rate limit', resets_at: reset }), /rate limited.*resets in 55 min/);
    assert.match(await refused({ type: 'error', error: { code: 'sign_in_required' } }), /sign-in has expired/);
    assert.match(await refused({ type: 'token_count', rate_limits: {
      secondary: { used_percent: 100, window_minutes: 10080, resets_at: reset }
    } }), /Limit: secondary \(10080 min\), resets in 55 min/);
    replies.claude = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected',
      unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset, status: 'rejected' },
        seven_day: { utilization: 1, resetsAt: reset + 3600, status: 'allowed' } } } };
    await assert.rejects(recipes.checkModel({ id: 'claude', bin: 'claude' }, 'fixture-model'),
      /Limit: five_hour, resets in 55 min/);
    assert.equal(await refused(undefined, 'private-marker'), 'The CLI could not verify model fixture-model.');
    assert.equal(await refused({ type: 'error', message: 'The model fixture-model does not exist' }, 'usage limit'),
      'The model fixture-model does not exist');

    // The reset this failure reports wins over a saved window. A saved one only adds to it when it matches.
    const limited = async (event, saved, id = 'claude') => {
      replies[id] = event;
      failure = { code: 1, stderr: 'usage limit' };
      // entry() is what an unchecked read would see, verified() only what the signed-in account saved.
      return recipes.checkModel({ id, bin: id }, 'fixture-model', { usage: { entry: () => ({ latest: saved.any }), verified: () => saved.own } })
        .then(assert.fail, error => error.message);
    };
    const live = { type: 'error', message: 'usage limit', resets_at: reset };
    const weekly = cached('seven_day', reset + 5 * 86400);
    assert.match(await limited(live, { any: weekly, own: weekly }), /Limit: window not reported, resets in 5[45] min/);
    const same = cached('five_hour', reset + 60);
    assert.match(await limited(live, { any: same, own: same }), /Limit: five_hour, resets in 5[45] min/);
    assert.match(await limited(undefined, { any: weekly }), /Limit: window not reported, reset time not reported/);
    // A rejected event that names no window still takes the saved one.
    assert.match(await limited({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } },
      { any: same, own: same }), /Limit: five_hour, resets in 5[56] min/);
    // The marked window keeps its own reset.
    assert.match(await limited({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: reset + 7200,
      unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset, status: 'rejected' } } } }, {}),
    /Limit: five_hour, resets in 5[45] min/);
    assert.equal(await refused(undefined, 'context limit reached'), 'The CLI could not verify model fixture-model.');
    replies.claude = undefined;
    failure = { code: 1, stderr: 'Not logged in' };
    await assert.rejects(recipes.checkModel({ id: 'claude@finch', bin: 'claude' }, 'fixture-model', { top: home }),
      /Sign in to claude@finch on this computer/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
  ok('a terminal model check never asks for the connector guard, and connector runs still do');
};
