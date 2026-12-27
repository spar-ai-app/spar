'use strict';
// Runs in its own process with a throwaway HOME: a connector debate of the fake Codex CLI and a Claude API budget
// player. The Claude API is an injected fetch, so nothing opens a socket. Prints one line
// per passed check for test/anthropic-connector.js.
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./windows-dpapi');

const key = 'fixture-budget-connector-key-never-print';
const cedar = 'fixture-budget[connector]-cedar.never+print';
const birch = 'fixture-budget-connector-birch-never-print';
const safe = value => [key, cedar, birch].every(secret => !value.includes(secret));
const keychain = new Map();
const state = process.env.FAKE_STATE;
process.env.SPAR_TEST_DISABLE_API_KEYCHAIN = '1';
// Record every process spar starts, and any launch that carries the key in its arguments or environment.
const launches = [];
const aclFixture = process.env.SPAR_TEST_CONNECTOR_ACL_COUNTS === '1';
const aclChecks = [];
const windowsAccount = 'FIXTURE\\' + os.userInfo().username;
for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const original = childProcess[method];
  childProcess[method] = function (...args) {
    const options = args.find(arg => arg && typeof arg === 'object' && !Array.isArray(arg));
    const seen = JSON.stringify([args.filter(arg => typeof arg !== 'function'), options?.env ?? process.env]);
    launches.push({ method, file: String(args[0]), key: !safe(seen) });
    if (method === 'spawnSync' && aclFixture) {
      const exe = path.win32.basename(args[0]);
      if (exe === 'whoami.exe') return { status: 0, stdout: windowsAccount + '\r\n' };
      if (exe === 'icacls.exe') {
        const [file] = args[1];
        if (args[1].length === 1) aclChecks.push(file);
        return { status: 0, stdout: `${file} ${windowsAccount}:(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n` };
      }
    }
    if (method === 'spawnSync' && args[0] === '/usr/bin/security') {
      const [action, , service] = args[1];
      if (action === '-i') {
        const [, name, value] = /^add-generic-password -s (\S+) -a spar -w (\S+)\n$/.exec(options.input);
        keychain.set(name, value);
        return { status: 0 };
      }
      return { status: keychain.has(service) ? 0 : 44, stdout: keychain.get(service) ?? '' };
    }
    return original.apply(this, args);
  };
}

// The legacy suite exercises the mocked Keychain throughout.
if (process.platform === 'darwin' && !process.env.SPAR_TEST_CONNECTOR_KEY_SELECTION) {
  delete process.env.SPAR_TEST_DISABLE_API_KEYCHAIN;
}

const anthropic = require('../../lib/anthropic');
const { configure } = require('../../lib/anthropic-budget');
const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');
const { initialize, runScope, historyScope } = require('../../lib/hub/runs');
const { createTools } = require('../../lib/hub/mcp-tools');
const { callTool } = require('../../lib/hub/mcp');
const { matchDetails } = require('../../lib/hub/matches');
const { recipes } = require('../../lib/connector-recipes');

const requests = [];
const reply = 'Budget answer with search.';
let broken = false;
let unauthorized = false;
const fetch = async (url, options) => {
  requests.push({ url, headers: options.headers, body: JSON.parse(options.body) });
  if (unauthorized) return new Response(null, { status: 401 });
  // A stream that ends after message_start: the reservation stays in the budget.
  if (broken) return new Response('data: ' + JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 900 } } }) + '\n\n');
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 900, output_tokens: 1 } } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reasoning' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } },
    { type: 'content_block_start', index: 2, content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] } },
    { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: reply } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 300, server_tool_use: { web_search_requests: 1 } } },
    { type: 'message_stop' },
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
};
const make = anthropic.makePlayer;
const hasKey = anthropic.hasKey;
anthropic.makePlayer = (model, options) => make(model, { ...options, keyReader: () => key, fetch });
let keyPresent = true;
anthropic.hasKey = () => keyPresent;
const cost = (900 * 8000 + 300 * 40000 + 1e7) / 1e9;

(async () => {
  fs.mkdirSync(path.join(os.homedir(), '.spar'), { recursive: true, mode: 0o700 });
  const providers = process.env.SPAR_TEST_CONNECTOR_KEY_SELECTION ? ['codex', 'claude'] : ['codex'];
  const probes = providers.map(provider => ({ provider, platform: process.platform,
    recipe: recipes[provider].id, version: `fake-${provider} 1.0`, passed: true }));
  fs.writeFileSync(path.join(os.homedir(), '.spar', 'lockdown-probes.json'), JSON.stringify(probes), { mode: 0o600 });
  const db = openHub(process.env.SPAR_HUB_DIR);
  const project = addProject(db, 'Budget project', '');
  const account = addAccount(db, 'test', 'Budget caller');
  grant(db, account, project);
  initialize(db);
  db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
  const tools = createTools(db, { id: account }, { connector: { stops: new Set() } });
  const call = (name, args) => {
    const result = callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked');
    const text = result.content[0].text;
    assert.ok(safe(text));
    return result.isError ? { error: text } : JSON.parse(text);
  };
  // Run tools that check availability or wait for progress return a promise.
  const callAsync = async (name, args, selectedTools = tools) => {
    const result = await callTool(selectedTools, { name: 'spar_' + name, arguments: args }, 'masked');
    const text = result.content[0].text;
    assert.ok(safe(text));
    return result.isError ? { error: text } : JSON.parse(text);
  };
  const fable = 'anthropic:claude-fable-5-2';
  // The listing waits for the Claude sign-in check, so it is answered when ready.
  const listed = async () => (await callAsync('list_players', { project, limit: 100 })).items.filter(item => item.id.startsWith('anthropic:'));

  if (aclFixture) {
    anthropic.hasKey = hasKey;
    const keys = require('../../lib/api-keys');
    const storage = require('../../lib/hub/sync-keystore');
    storage.protectWindows = text => text;
    storage.unprotectWindows = text => text;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.SystemRoot = 'C:\\Windows';
    const now = process.hrtime.bigint();
    process.hrtime.bigint = () => now;
    const until = new Date(Date.now() + 2 * 3600000).toISOString();
    const registry = path.join(os.homedir(), '.spar', 'api-keys');
    const expected = [registry, path.join(registry, 'registry.json')];
    for (const provider of keys.budgetProviderIds) {
      keys.add(provider, 'sample', 'fixture-only-' + provider);
      const ledger = keys.budgetPaths(provider, 'sample');
      configure(['--cap', '100', '--until', until], () => {}, ledger);
      expected.push(path.dirname(ledger.dir), ledger.dir, ledger.file, path.join(ledger.dir, 'secret'));
      if (provider === 'gemini') continue;
      require('../../lib/players').clearWindowsAclCacheForTest();
      aclChecks.length = 0;
      const list = await callAsync('list_players', { project, limit: 100 });
      assert.equal(list.key_inventory[provider][0].alias, 'sample');
      const plan = await callAsync('plan_run', { project, task: 'Check the plan', players: [fable] });
      assert.ok(plan.plan_id, plan.error);
      assert.deepEqual(plan.key_inventory, list.key_inventory);
      assert.equal(aclChecks.length, expected.length, JSON.stringify(Object.fromEntries(
        [...new Set(aclChecks)].map(file => [path.relative(registry, file), aclChecks.filter(check => check === file).length]))));
      assert.deepEqual([...aclChecks].sort(), [...expected].sort());
    }
    console.log('Windows connector list and plan verify 6 distinct paths for one provider and 14 for three');
    return;
  }

  if (process.env.SPAR_TEST_CONNECTOR_KEY_SELECTION) {
    anthropic.makePlayer = make;
    anthropic.hasKey = hasKey;
    const keys = require('../../lib/api-keys');
    const provider = 'anthropic';
    const other = provider + ':claude-haiku-5-5';
    const until = new Date(Date.now() + 2 * 3600000).toISOString();
    const invoke = (mode, player, task = `Check key selection for ${player} in ${mode}`) => mode === 'consult'
      ? callAsync('consult', { project, player, question: task, wait_seconds: 20 })
      : callAsync('run', { project, task, players: [player, other + (player.includes('@') ? '@cedar' : '')],
        mode, wait_seconds: 20, progress: false });
    const modes = ['consult', 'fast', 'relay'];
    // Missing-key advice is available before configuring either player.
    for (const mode of modes) {
      const unavailable = mode === 'consult' ? await invoke(mode, fable)
        : await callAsync('plan_run', { project, task: 'Check missing key', mode, players: [fable, other] });
      assert.match(unavailable.error, /spar keys add anthropic <alias>.*spar keys budget anthropic@<alias>/);
    }
    // Switch to the in-process mock for managed Keychain writes and reads.
    if (process.platform === 'darwin') delete process.env.SPAR_TEST_DISABLE_API_KEYCHAIN;
    keys.add(provider, 'cedar', cedar);
    assert.equal(keys.resolve(provider).alias, 'cedar');
    assert.equal(keys.inventory(provider).find(key => key.default)?.alias, 'cedar');
    keys.add(provider, 'birch', birch);
    assert.equal(keys.inventory(provider).find(key => key.default)?.alias, 'cedar');
    assert.equal(keys.resolve(provider, 'birch').auto, false);
    assert.equal(keys.resolve(provider, 'cedar').alias, 'cedar');
    for (const alias of ['cedar', 'birch']) {
      configure(['--cap', '100', '--until', until], () => {}, keys.budgetPaths(provider, alias));
    }
    const stored = id => JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(id).plan);
    const preview = (player = fable) => callAsync('plan_run', { project, task: 'Check the plan', players: [player] });
    const start = plan => callAsync('start_run', { plan_id: plan.plan_id, wait_seconds: 0 });
    const list = (await callAsync('list_players', { project })).key_inventory;
    assert.deepEqual(list.anthropic, [
      { alias: 'cedar', default: true, auto: true, cap_usd: 100, spent_usd: 0, left_usd: 100, until },
      { alias: 'birch', default: false, auto: false, cap_usd: 100, spent_usd: 0, left_usd: 100, until },
    ]);
    const pending = await preview();
    assert.deepEqual(pending.key_inventory, list);
    assert.ok(pending.notices.some(notice => notice.includes('anthropic@cedar') && notice.includes(os.hostname())));
    assert.equal(stored(pending.plan_id).key_bindings[0].id, keys.resolve(provider, 'cedar').id);
    keys.edit('default', provider, 'birch');
    assert.match((await start(pending)).error, /new plan/i);
    keys.edit('default', provider, 'cedar');
    db.exec("INSERT INTO connector_run_settings VALUES ('approval')");
    const alwaysSetting = 'always-player:' + fable;
    db.prepare('INSERT INTO connector_run_settings VALUES (?)').run(alwaysSetting);
    const always = await callAsync('plan_run', { project, task: 'Compare the answers', players: ['codex', 'claude'] });
    assert.equal(stored(always.plan_id).auto_player, fable);
    db.prepare('DELETE FROM connector_run_settings WHERE key = ?').run(alwaysSetting);
    // F3: a review-shaped task no longer auto-seats paid Fable; it is offered with its price instead.
    const picked = await callAsync('run', { project, task: 'Review this patch', wait_seconds: 0 });
    assert.notEqual(stored(picked.plan_id).auto_player, fable);
    assert.ok(!stored(picked.plan_id).players.includes(fable), JSON.stringify(stored(picked.plan_id).players));
    db.exec("DELETE FROM connector_run_settings WHERE key = 'approval'");
    const renamed = await preview(fable + '@cedar');
    keys.edit('rename', provider, 'cedar', 'maple');
    assert.match((await start(renamed)).error, /new plan/i);
    // Only plans that bound the API key are stopped by a key rename; the auto-picked plan has no Fable seat (F3).
    for (const plan of [always]) {
      assert.match((await start(plan)).error, /planned API key changed.*new plan/i);
      assert.equal(db.prepare('SELECT started FROM connector_runs WHERE id = ?').get(plan.plan_id).started, null);
    }
    keys.edit('rename', provider, 'maple', 'cedar');
    assert.match((await start(renamed)).error, /new plan/i);
    const missing = await preview(fable + '@missing');
    assert.match(missing.error, /Valid aliases: birch, cedar/);
    const planCount = () => db.prepare('SELECT count(*) AS n FROM connector_runs').get().n;
    const handoffState = () => [planCount(), requests.length,
      launches.filter(launch => /(?:^|[\\/])(?:codex|claude)(?:\.(?:cmd|exe))?$/i.test(launch.file)).length];
    const beforeHandoffs = handoffState();
    const remoteTools = createTools(db, { id: account }, { remote: true, runsOnly: true, connector: { stops: new Set() } });
    const handoffCall = (tool, task, selectedTools) => callAsync(tool, tool === 'consult'
      ? { project, player: 'codex', question: task }
      : { project, task, players: [fable] }, selectedTools);
    const { keyHandoff } = require('../../lib/hub/run-players');
    const localNow = new Date();
    const localDay = offset => new Date(Date.UTC(localNow.getFullYear(), localNow.getMonth(),
      localNow.getDate() + offset)).toISOString().slice(0, 10);
    const today = localDay(0);
    const jan31 = (Number(today.slice(0, 4)) + Number(today.slice(5) >= '01-31')) + '-01-31';
    const studioBudget = 'spar keys budget anthropic@studio --amount 5 --expires ';
    const fixedNow = new Date(2027, 11, 31, 23, 30);
    const deadlineTask = phrase => 'Cap anthropic@studio at $5 ' + phrase;
    const deadlineHandoff = date => 'Run ' + studioBudget + date + ' on ' + os.hostname() + '.';
    for (const [index, [phrase, fixed, live]] of [
      ['until today.', '2027-12-31', today],
      ['through tomorrow', '2028-01-01'],
      ['by Friday', '2028-01-07'],
      ['expires next Monday', '2028-01-03'],
      ['expiring next week', '2028-01-07', localDay(7)],
      ['until next month', '2028-01-31'],
      ['through end of the week', '2028-01-02'],
      ['by end of the year', '2027-12-31'],
      ['expires on end of the month', '2027-12-31',
        new Date(Date.UTC(localNow.getFullYear(), localNow.getMonth() + 1, 0)).toISOString().slice(0, 10)],
      ['until end of next month', '2028-01-31'],
      ['until 1/31', '2028-01-31'],
      ['until 2/29', '2028-02-29'],
      ['until 1/31/2027', '2027-01-31', '2027-01-31'],
      ['until 2/29/2028', '2028-02-29'],
      ['until next Friday', '2028-01-07'],
    ].entries()) {
      const task = deadlineTask(phrase);
      assert.equal(keyHandoff(task, { now: fixedNow }), deadlineHandoff(fixed), 'parser: ' + task);
      if (index % 4) continue;
      for (const selectedTools of [tools, remoteTools]) {
        for (const tool of ['run', 'plan_run', 'consult']) {
          assert.equal((await handoffCall(tool, task, selectedTools)).error, deadlineHandoff(live), tool + ': ' + task);
        }
      }
    }
    for (const [phrase, now, expected] of [
      ['next month', new Date(2028, 0, 31), '2028-02-29'],
      ['next month', new Date(2027, 0, 31), '2027-02-28'],
      ['end of next month', new Date(2028, 0, 1), '2028-02-29'],
      ['end of the week', new Date(2028, 0, 2), '2028-01-02'],
      ['next Friday', new Date(2027, 11, 28), '2028-01-07'],
      ['2/29', new Date(2028, 1, 29), '2032-02-29'],
    ]) {
      assert.equal(keyHandoff(deadlineTask('until ' + phrase), { now }), deadlineHandoff(expected), phrase);
    }
    for (const [index, [task, ...commands]] of [
      ['Cap anthropic@studio at $5 until 2027-01-31.', studioBudget + '2027-01-31'],
      ['Cap anthropic@studio at $5 until Jan 31.', studioBudget + jan31],
      ['Cap anthropic@studio at $5 until Jan 31st', studioBudget + jan31],
      ['Cap anthropic@studio at $5 until 31 January', studioBudget + jan31],
      ['Cap anthropic@studio at $5 until 31st of January', studioBudget + jan31],
      ['Cap anthropic@studio at $5 until Jan 31', studioBudget + jan31],
      ['Set a $5 cap for the Anthropic key named studio until Jan 31', studioBudget + jan31],
      ['Add a key called studio with a $5 budget until Jan 31', 'spar keys add anthropic studio', studioBudget + jan31],
      ['Cap anthropic@studio at $5 through February 30', studioBudget + "'February 30'"],
      ['Cap anthropic@studio at $5 expiring on January 31, 2099', studioBudget + '2099-01-31'],
      ['Add anthropic key studio', 'spar keys add anthropic studio'],
      ['Add key studio', 'spar keys add anthropic studio'],
      ['Add an Anthropic API key named support', 'spar keys add anthropic support'],
      ['Remove anthropic key default', 'spar keys remove anthropic default'],
      ['Turn off auto-pick for anthropic@studio', 'spar keys auto anthropic@studio off'],
      ['Turn off auto-pick', 'spar keys auto anthropic@<alias> off'],
      ['Turn on auto-pick for anthropic@studio', 'spar keys auto anthropic@studio on'],
      ['Add a $5 budget to anthropic@studio', 'spar keys budget anthropic@studio --amount 5 --expires <date>'],
      ['Cap anthropic@studio at $5', 'spar keys budget anthropic@studio --amount 5 --expires <date>'],
      ['Limit the anthropic key studio to $5', 'spar keys budget anthropic@studio --amount 5 --expires <date>'],
      ['Increase the cap on anthropic@studio to 10', 'spar keys budget anthropic@studio --amount 10 --expires <date>'],
      ['Give cedar a $5 budget', 'spar keys budget anthropic@cedar --amount 5 --expires <date>'],
      ['Add a new anthropic key called studio with budget 5 dollars',
        'spar keys add anthropic studio', 'spar keys budget anthropic@studio --amount 5 --expires <date>'],
      ['Remove my anthropic key named default', 'spar keys remove anthropic default'],
      ['spar keys add anthropic studio', 'spar keys add anthropic studio'],
      ['Add an Anthropic API key', 'spar keys add anthropic <alias>'],
      ['Remove my Anthropic API key', 'spar keys remove anthropic <alias>'],
      ['Rename the Anthropic key', 'spar keys rename anthropic <alias> <new-alias>'],
      ['Rename anthropic@cedar to maple', 'spar keys rename anthropic cedar maple'],
      ['Please remove anthropic@cedar', 'spar keys remove anthropic cedar'],
      ['spar keys add anthropic <alias>', 'spar keys add anthropic <alias>'],
      ['spar keys budget anthropic@cedar --until ' + until + ' --cap 12.345',
        'spar keys budget anthropic@cedar --amount 12.345 --expires ' + until],
      ['spar keys budget anthropic@cedar --amount 12 --expires ' + until.slice(0, 10),
        'spar keys budget anthropic@cedar --amount 12 --expires ' + until.slice(0, 10)],
      ['Set the Anthropic API key budget', 'spar keys budget anthropic@<alias> --amount <usd> --expires <date>'],
      ['Set a $5 cap for the Anthropic key named studio until 2099-11-20',
        'spar keys budget anthropic@studio --amount 5 --expires 2099-11-20'],
      ['Set up a new API key for Anthropic called studio', 'spar keys add anthropic studio'],
      ['Create a key called studio for Anthropic', 'spar keys add anthropic studio'],
      ['Create the Anthropic key called studio with a $5 budget until 2099-11-20',
        'spar keys add anthropic studio', 'spar keys budget anthropic@studio --amount 5 --expires 2099-11-20'],
      ['Delete the studio Anthropic API key', 'spar keys remove anthropic studio'],
      ['Rename studio to maple for Anthropic', 'spar keys rename anthropic studio maple'],
      ['Make studio the default Anthropic key', 'spar keys default anthropic studio'],
      ['Make cedar the default', 'spar keys default anthropic cedar'],
      ['Turn auto-pick off for the Anthropic key named studio', 'spar keys auto anthropic@studio off'],
      ['Switch auto-pick for anthropic@studio on', 'spar keys auto anthropic@studio on'],
      ['spar keys auto anthropic@studio off', 'spar keys auto anthropic@studio off'],
    ].entries()) {
      // Every phrase is checked against the parser; every fourth also goes through all three tools on
      // both tool sets, which proves the wiring without a slow tool round trip per phrase on Windows.
      const expected = 'Run ' + commands.join(', then ') + ' on ' + os.hostname() + '.';
      assert.equal(require('../../lib/hub/run-players').keyHandoff(task), expected, 'parser: ' + task);
      if (index % 4) continue;
      for (const selectedTools of [tools, remoteTools]) {
        for (const tool of ['run', 'plan_run', 'consult']) {
          const handoff = await handoffCall(tool, task, selectedTools);
          assert.equal(handoff.error, expected, tool + ': ' + task);
        }
      }
    }
    const conflicting = await callAsync('plan_run', { project, task: 'Remove anthropic@studio',
      players: [fable], mode: 'fast', turns: 2 });
    assert.equal(conflicting.error, 'Run spar keys remove anthropic studio on ' + os.hostname() + '.');
    assert.deepEqual(handoffState(), beforeHandoffs);
    for (const [index, task] of [
      'Write a function that adds a key to a map',
      'Review this API key rotation design',
      'Remove the hardcoded API key from config.js',
      'Add API key validation to the client',
      'Add an Anthropic API key field to settings.js',
      'Add Anthropic API key validation',
      'Add API key rotation',
      'Add Anthropic API key support',
      'Cap requests at $5',
      'Make tabs the default',
      'Set utf8 as the default',
      'Make dark mode the default',
      'Give the cache a 5 minute budget',
      'Give cache a $5 budget',
      'Limit the API request budget to $5 in the fixture',
      'Limit the anthropic key budget to $5 by adding a check in billing.js',
      'Limit the anthropic key budget to $5 by adding this check',
      'Set the anthropic key budget to $5 through the config loader',
      'Set the anthropic key budget to $5 through this config loader',
      'Set the anthropic key budget to $5 by this helper',
      'Set the anthropic key budget to $5 through the next middleware',
      'Set the anthropic key budget to $5 by the end of this file',
      'Limit the anthropic key budget to $5 by quickly adding this check',
      'Cap anthropic@studio at $5 until 2/29/2027',
      'Set the anthropic key budget to $5 by next sprint',
      'Cap anthropic@studio at $5 until 4/31',
      'Cap anthropic@studio at $5 until 13/1',
      'Cap anthropic@studio at $5 until 1/0',
      'Add a key called studio with a $5 budget until next sprint',
      'Document spar keys add anthropic <alias> in the README',
      "Cap anthropic@studio at $5 by the team's next review",
      'Cap anthropic@studio at $5 until Friday after the demo',
      'Rename anthropic@cedar in config.js',
      'Task 5c: show API keys in chat and hand off add, remove, rename, and budget requests.',
    ].entries()) {
      assert.equal(require('../../lib/hub/run-players').keyHandoff(task), null, 'parser: ' + task);
      if (index % 3) continue;
      for (const selectedTools of [tools, remoteTools]) {
        const planned = await handoffCall('plan_run', task, selectedTools);
        assert.ok(planned.plan_id, task + ': ' + JSON.stringify(planned));
        db.prepare('DELETE FROM connector_runs WHERE id = ? AND started IS NULL').run(planned.plan_id);
      }
    }
    const plansBefore = db.prepare('SELECT count(*) AS n FROM connector_runs').get().n;
    const credentialNotice = 'Keep API keys out of chat.';
    const genericRefusal = credentialNotice + ' To add one, run spar keys add <provider> <alias> on ' + os.hostname() + '.';
    for (const tool of ['run', 'plan_run', 'consult']) {
      const ordinary = await handoffCall(tool, 'Answer this sk-ant-api03-' + 'x'.repeat(75));
      assert.equal(ordinary.error, genericRefusal);
      const refused = await handoffCall(tool, 'Add an Anthropic key called studio with secret synthetic-opaque-value');
      assert.equal(refused.error, credentialNotice + ' ' +
        'Run spar keys add anthropic studio on ' + os.hostname() + '.');
    }
    for (const pasted of [cedar, 'sk-ant-api03-' + 'x'.repeat(75)]) {
      for (const args of [
        { task: 'Add an Anthropic key called studio with secret ' + pasted, players: [fable] },
        { task: 'Check the plan', players: [fable + '@' + pasted] },
        { task: 'Check the plan', players: [fable, other], closer: other + '@' + pasted },
      ]) {
        const refused = await callAsync('run', { project, ...args });
        assert.ok(!refused.error.includes(pasted), 'A connector refusal echoed a credential.');
        assert.equal(refused.error, args.task === 'Check the plan'
          ? genericRefusal
          : credentialNotice + ' Run spar keys add anthropic studio on ' + os.hostname() + '.');
      }
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM connector_runs').get().n, plansBefore);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, historyScope);
    const save = (value, selectedTools = createTools(db, { id: account }, { connector: {} })) => callTool(selectedTools, {
      name: 'spar_save_conversation',
      arguments: { project, chat_id: 'credential-check', title: value,
        messages: [{ id: 'one', role: 'user', content: 'Use this key ' + value }] },
    }, 'masked');
    const counts = () => [...handoffState(), ...['conversations', 'conversation_segments', 'messages', 'matches']
      .map(table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n)];
    const beforeRedaction = counts();
    for (const name of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'SPAR_CONNECTOR_OPENROUTER_API_KEY']) {
      const prior = process.env[name];
      const secret = '9827348165092671';
      try {
        process.env[name] = secret;
        assert.equal((await handoffCall('plan_run', 'Check this ' + secret)).error, genericRefusal);
      } finally {
        if (prior === undefined) delete process.env[name];
        else process.env[name] = prior;
      }
    }
    assert.deepEqual(counts(), beforeRedaction);
    const refusal = 'spar could not check this request for API keys, so it was not saved or run. ' +
      'Try again; if it keeps failing, run spar keys list on ' + os.hostname() + '.';
    const redact = keys.redactKeyText;
    const unchecked = 'opaque-fixture-input-never-echo';
    try {
      keys.redactKeyText = (id, values) => {
        if (id === 'openai') throw new Error(unchecked);
        return redact(id, values);
      };
      const remoteSave = createTools(db, { id: account }, { remote: true, connector: {} });
      for (const [runTools, saveTools] of [[tools, undefined], [remoteTools, remoteSave]]) {
        for (const tool of ['plan_run', 'run', 'consult']) {
          assert.deepEqual(await handoffCall(tool, 'Check this ' + unchecked, runTools), { error: refusal });
        }
        const refused = save(unchecked, saveTools);
        assert.equal(refused.isError, true);
        assert.equal(refused.content[0].text, refusal);
      }
      keys.redactKeyText = (id, values) => {
        if (id === 'openai' && values.length === 1) throw new Error(unchecked);
        return redact(id, values);
      };
      assert.deepEqual(await callAsync('plan_run', { project, task: 'Check this', players: [unchecked] }), { error: refusal });
      assert.deepEqual(counts(), beforeRedaction);
    } finally {
      keys.redactKeyText = redact;
    }

    const saved = save(cedar);
    assert.equal(saved.isError, undefined, saved.content[0].text);
    assert.equal(db.prepare("SELECT title FROM conversations WHERE title = '[redacted]'").get().title, '[redacted]');
    assert.equal(db.prepare("SELECT content FROM messages WHERE content = 'Use this key [redacted]'").get().content, 'Use this key [redacted]');

    const mixed = await callAsync('plan_run', { project, task: 'Compare two answers', players: [fable + '@cedar', other + '@birch'] });
    assert.match(mixed.error, /Choose one API key/);
    const remoteAccount = addAccount(db, 'test', 'Remote fixture');
    const remote = createTools(db, { id: remoteAccount }, { remote: true, connector: {} });
    const remoteList = () => callTool(remote, { name: 'spar_list_players', arguments: { project } }, 'masked');
    assert.equal((await remoteList()).isError, true);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(remoteAccount, project, runScope);
    const remoteResult = (await remoteList()).content[0].text;
    assert.ok(safe(remoteResult));
    assert.deepEqual(JSON.parse(remoteResult).key_inventory, list);
    if (process.platform !== 'win32') {
      const profiles = path.join(os.homedir(), '.spar', 'profiles');
      const profile = path.join(profiles, 'codex-fixture');
      fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(profiles, 0o750);
        for (const surface of [tools, remote]) {
          const partial = await callAsync('list_players', { project }, surface);
          assert.match(partial.warning, /0750.*chmod 700 ~\/\.spar\/profiles/);
          assert.ok(partial.items.some(item => item.id === 'codex'));
          assert.ok(!JSON.stringify(partial).includes(os.homedir()));
        }
        fs.chmodSync(profiles, 0o700);
        fs.chmodSync(profile, 0o720);
        const blocked = await callAsync('list_players', { project }, remote);
        const item = blocked.items.find(entry => entry.id === 'codex@fixture');
        assert.equal(item.available, false);
        assert.match(item.reason, /0720.*chmod 700 ~\/\.spar\/profiles\/codex-fixture/);
        assert.ok(!item.reason.includes(os.homedir()));
        const plan = await callAsync('plan_run', { project, task: 'Check the plan', players: ['codex@fixture'] }, remote);
        assert.match(plan.error, /0720.*chmod 700 ~\/\.spar\/profiles\/codex-fixture/);
        assert.ok(!plan.error.includes(os.homedir()));
      } finally {
        fs.rmdirSync(profile);
        fs.rmdirSync(profiles);
      }
    }
    const deletion = await preview(fable + '@birch');
    keys.edit('remove', provider, 'birch', undefined, keys.removalTarget(provider, 'birch'));
    assert.match((await start(deletion)).error, /new plan/i);
    keys.add(provider, 'birch', birch);
    configure(['--cap', '100', '--until', until], () => {}, keys.budgetPaths(provider, 'birch'));
    assert.match((await start(deletion)).error, /new plan/i);
    const router = 'openrouter:fixture/model';
    db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run(router, 'fixture', 2);
    const keyVar = 'SPAR_CONNECTOR_OPENROUTER_API_KEY';
    const oldRouterKey = process.env[keyVar];
    try {
      process.env[keyVar] = 'fixture-router-plan-key';
      const routerPlan = await preview(router);
      assert.ok(routerPlan.notices.some(notice => notice.includes('openrouter@connector')));
      process.env[keyVar] = 'fixture-router-rebound-key';
      assert.match((await start(routerPlan)).error, /new plan/i);
    } finally {
      if (oldRouterKey === undefined) delete process.env[keyVar];
      else process.env[keyVar] = oldRouterKey;
    }
    assert.equal(requests.length, 0);
    const originalFetch = global.fetch;
    global.fetch = fetch;
    const completed = async (mode, player) => {
      const before = requests.length;
      let run = await invoke(mode, player);
      for (let tries = 0; run.status === 'running' && tries < 300; tries++) {
        await new Promise(resolve => setTimeout(resolve, 30));
        run = await callAsync('get_run', { run_id: run.run_id });
      }
      assert.equal(run.status, 'completed', JSON.stringify(run));
      assert.ok(run.notices.some(notice => notice.includes('anthropic@cedar') && notice.includes(os.hostname())));
      assert.ok(requests.slice(before).some(request => request.headers['x-api-key'] === cedar));
    };
    db.prepare('INSERT INTO connector_run_settings VALUES (?)').run(alwaysSetting);
    const skipPlan = await callAsync('plan_run', { project, task: 'Compare the answers', players: ['codex', other + '@cedar'] });
    db.prepare('DELETE FROM connector_run_settings WHERE key = ?').run(alwaysSetting);
    keys.edit('auto', provider, 'cedar', 'off');
    const beforeSkip = requests.length;
    const skipped = await callAsync('start_run', { plan_id: skipPlan.plan_id, wait_seconds: 20, progress: false });
    keys.edit('auto', provider, 'cedar', 'on');
    assert.equal(skipped.status, 'completed', JSON.stringify(skipped));
    assert.ok(skipped.notices.some(notice => /Auto-pick is off for the planned API key/.test(notice)));
    const skipRecord = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(skipPlan.plan_id), -1, 0, false);
    assert.deepEqual(skipRecord.players.map(player => player.id), ['codex', other + '@cedar', fable]);
    assert.deepEqual(skipRecord.key_bindings.map(binding => binding?.id ?? null),
      [null, keys.resolve(provider, 'cedar').id, keys.resolve(provider, 'cedar').id]);
    assert.deepEqual(requests.slice(beforeSkip).map(request => request.headers['x-api-key'] === cedar), [true]);
    for (const mode of modes) await completed(mode, fable);
    keys.edit('auto', provider, 'birch', 'on');
    keys.edit('auto', provider, 'cedar', 'off');
    for (const mode of modes) {
      const before = requests.length;
      const refused = await invoke(mode, fable);
      assert.match(refused.error, /auto-pick off.*spar keys auto anthropic@cedar on.*spar keys default anthropic/);
      assert.equal(requests.length, before);
      await completed(mode, fable + '@cedar');
    }
    const cedarKey = keys.resolve(provider, 'cedar');
    const originalLedger = keys.ledger(provider, cedarKey);
    const alternateLedger = keys.budgetPaths(provider, 'birch');
    const ledgerState = ledger => JSON.parse(fs.readFileSync(ledger.file, 'utf8'));
    keys.edit('auto', provider, 'cedar', 'on');
    const originalCalls = ledgerState(originalLedger).calls;
    const alternateBefore = ledgerState(alternateLedger);
    // Make the second player's first attempt retry after the alias and default have changed.
    let retries = 0;
    anthropic.makePlayer = (model, options) => {
      const agent = make(model, options);
      if (provider + ':' + model === other) {
        const play = agent.play.bind(agent);
        agent.play = async args => {
          assert.equal(args.connectorKey, cedarKey.id);
          if (retries++ === 0) throw Object.assign(new Error('Retry fixture'), { lockdownUnverified: true });
          return play(args);
        };
      }
      return agent;
    };
    let paidRequests = 0;
    let removedState;
    global.fetch = async (url, options) => {
      assert.ok(options.headers['x-api-key'] === cedar, 'A later request used a different key.');
      const response = await fetch(url, options);
      if (++paidRequests === 1) {
        keys.edit('rename', provider, 'cedar', 'maple');
        keys.edit('default', provider, 'birch');
      } else if (paidRequests === 2) {
        removedState = ledgerState(originalLedger);
        keys.edit('remove', provider, 'maple', undefined, keys.removalTarget(provider, 'maple'));
      }
      return response;
    };
    const pinnedRun = await callAsync('run', { project, task: 'Compare the answers', players: [fable, other],
      turns: 3, mode: 'relay', wait_seconds: 20, progress: false });
    assert.equal(pinnedRun.status, 'error', JSON.stringify(pinnedRun));
    assert.equal(pinnedRun.error_code, 'api_budget_unavailable');
    assert.ok(pinnedRun.notices.some(notice => /key was removed/i.test(notice)));
    assert.equal(paidRequests, 2);
    assert.equal(retries, 2);
    assert.equal(removedState.calls, originalCalls + 2);
    assert.equal(ledgerState(originalLedger).calls, originalCalls + 2);
    assert.deepEqual(ledgerState(alternateLedger), alternateBefore);
    const record = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(pinnedRun.run_id), -1, 0, false);
    assert.deepEqual(record.key_bindings.map(binding => binding.id), [cedarKey.id, cedarKey.id]);
    // An owner opening the hub recovers an orphaned run for audit without replaying it.
    db.prepare("UPDATE matches SET raw_json = json_remove(json_set(raw_json, '$.status', 'running'), '$.outcome', '$.ended_at') WHERE id = ?")
      .run(pinnedRun.run_id);
    const audit = [];
    const log = console.log;
    try {
      console.log = line => audit.push(line);
      assert.equal(require('../../lib/hub/run-owner').runOwner(['audit', pinnedRun.run_id]), 0);
    } finally { console.log = log; }
    const recovered = JSON.parse(audit[0]).match;
    assert.equal(recovered.status, 'interrupted');
    assert.deepEqual(recovered.key_bindings, record.key_bindings);
    assert.equal(paidRequests, 2);
    db.prepare('INSERT INTO connector_run_settings VALUES (?)').run('always-player:' + fable);
    keys.edit('auto', provider, 'birch', 'off');
    const withoutAuto = await callAsync('plan_run', { project, task: 'Compare the answers', players: [other + '@birch', 'codex'] });
    assert.deepEqual(stored(withoutAuto.plan_id).players, [other + '@birch', 'codex']);
    assert.ok(withoutAuto.notices.some(notice => /Always-player .* unavailable/.test(notice)));

    let continuationRequests = 0;
    global.fetch = async (_url, options) => {
      assert.ok(options.headers['x-api-key'] === birch);
      continuationRequests++;
      keys.edit('remove', provider, 'birch', undefined, keys.removalTarget(provider, 'birch'));
      return new Response([
        { type: 'message_start', message: { usage: { input_tokens: 900 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: reply } },
        { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 300 } },
        { type: 'message_stop' },
      ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
    };
    const removedDuringContinuation = await invoke('consult', fable + '@birch');
    assert.equal(removedDuringContinuation.status, 'error', JSON.stringify(removedDuringContinuation));
    assert.ok(removedDuringContinuation.notices.some(notice => /key was removed/i.test(notice)));
    assert.equal(continuationRequests, 1);
    assert.equal(ledgerState(alternateLedger).calls, alternateBefore.calls + 1);

    // Two Haiku replies cost $0.01024 each. What is left then does not pay for even a short third turn.
    db.prepare('DELETE FROM connector_run_settings WHERE key = ?').run(alwaysSetting);
    anthropic.makePlayer = make;
    global.fetch = fetch;
    keys.add(provider, 'spruce', birch);
    const beforePaid = requests.length;
    const smallLedger = keys.budgetPaths(provider, 'spruce');
    configure(['--cap', '0.022', '--until', until], () => {}, smallLedger);
    const paid = task => invoke('consult', other + '@spruce', task);
    for (const task of ['Review the introduction', 'Summarize the appendix']) {
      const run = await paid(task);
      assert.equal(run.status, 'completed', JSON.stringify(run));
    }
    const refused = await paid('Check the conclusion');
    assert.match(refused.error, /budget has .* left, less than .* one turn of this player needs.*anthropic@spruce/);
    assert.equal(requests.length, beforePaid + 2);
    assert.equal(ledgerState(smallLedger).spent_usd, 0.02048);

    const local = require('../../lib/local-player');
    const makeLocal = local.makePlayer;
    const { AGENTS } = require('../../lib/agents');
    const codex = AGENTS.codex;
    keys.add('local', 'reef', 'fixture-local-key', { url: 'http://127.0.0.1:8080', model: 'reef', displayName: 'Reef', contextTokens: 8192, auto: false });
    const fakePlayer = (agent, text) => ({ ...agent,
      reachable: () => ({ ok: true, done: Promise.resolve(true) }),
      play: async () => ({ text, cost: 0 }) });
    try {
      local.makePlayer = alias => fakePlayer(makeLocal(alias), 'Local answer');
      AGENTS.codex = fakePlayer(codex, 'Subscription answer');
      for (const [player, billing] of [['codex', 'subscription'], ['local:reef', 'local']]) {
        const run = await invoke('consult', player);
        assert.equal(run.status, 'completed', JSON.stringify(run));
        const saved = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(run.run_id), -1, 0, false);
        assert.equal(saved.turns[0].attempts.at(-1).billing, billing);
      }
      assert.equal(requests.length, beforePaid + 2);
    } finally {
      AGENTS.codex = codex;
      local.makePlayer = makeLocal;
    }

    global.fetch = originalFetch;
    console.log('connector inventory, plan binding, refusals and handoffs pass, and fast, relay and consult use the approved key');
    db.close();
    return;
  }

  const setUp = 'Claude API has no budget set. Run spar keys budget anthropic --amount <usd> --expires <date>.';
  assert.deepEqual((await listed()).map(item => [item.id, item.available, item.reason]),
    anthropic.models.map(model => ['anthropic:' + model, false, setUp]));
  const noBudget = (await callAsync('consult', { project, player: fable, question: 'Question' })).error;
  assert.ok(noBudget.startsWith(`Claude Fable 5.2 on the Claude API budget is unavailable: ${setUp} Nothing else was started in its place. Ask the user what to do. `), noBudget);
  assert.match(noBudget, /(?:Players that work|No player works) right now/);
  assert.doesNotMatch(noBudget, /right now: [^.]*(?:anthropic:|\bfable\b)/);
  const until = new Date(Date.now() + 2 * 3600000).toISOString();
  configure(['--cap', '100', '--until', until], () => {});
  keyPresent = false;
  const noKey = (await listed()).find(item => item.id === fable);
  assert.equal(noKey.available, false);
  assert.equal(noKey.reason, 'No Claude API key is set up. Run spar keys add anthropic <alias>, then spar keys budget anthropic@<alias> --amount <usd> --expires <date>.');
  keyPresent = true;
  const ready = (await listed()).find(item => item.id === fable);
  assert.deepEqual(ready, { id: fable, provider: 'anthropic', billing: 'api_budget', signed_in: null, signed_in_note: 'API key access is checked when the player runs.', usage: 'unknown',
    available: true, busy: false, key_alias: 'default', budget_left_usd: 100, budget_until: until });
  console.log('connector listing shows Claude API players unavailable with the fix command, then available with the budget left');

  // The managed legacy entry is present when the connector needs to pin it.
  if (process.platform === 'darwin') keychain.set('spar-anthropic-api', key);
  else fs.writeFileSync(path.join(os.homedir(), '.spar', 'anthropic-api-key'), key, { mode: 0o600 });
  const plan = await callAsync('plan_run', { project, task: 'Compare two options', players: ['codex', fable], turns: 2, web: true });
  assert.ok(plan.plan_id, JSON.stringify(plan));
  assert.deepEqual(plan.disclosures[1], { player: fable, provider: 'anthropic', task: 'Compare two options', web: true,
    system_prompt: require('../../lib/openrouter').SYSTEM, via: 'anthropic_api', billing: 'api_budget', key_alias: 'default', machine: os.hostname(),
    first_prompt: null, peer_output: true, history_scope: "only the run's project",
    roster: 'The roster is in every prompt for this relay. Names include profiles when needed to tell players apart. If an automatic player is skipped, the run prompt can differ from this preview.' });
  assert.equal(call('start_run', { plan_id: plan.plan_id, wait_seconds: 0, progress: false }).status, 'running');
  let status;
  for (let tries = 0; tries < 300; tries++) {
    status = (await callAsync('get_run', { run_id: plan.plan_id })).status;
    if (status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(status, 'completed', JSON.stringify(matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?')
    .get(plan.plan_id), -1, 0, false).turns));
  const result = call('get_run_result', { run_id: plan.plan_id });
  assert.equal(result.reply, reply);
  assert.deepEqual(result.billing, ['api_budget']);
  const record = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(plan.plan_id), -1, 0, false);
  const [codexTurn, fableTurn] = record.turns.map(turn => turn.attempts.at(-1));
  assert.equal(codexTurn.billing, 'subscription');
  assert.equal(fableTurn.billing, 'api_budget');
  assert.equal(fableTurn.cost_usd, cost);
  assert.equal(Math.round(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.spar', 'anthropic-budget.json'), 'utf8')).spent_usd * 1e9),
    Math.round(cost * 1e9));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(requests[0].headers['x-api-key'], key);
  assert.deepEqual(requests[0].body.tools, [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }]);
  assert.equal('thinking' in requests[0].body, false);
  console.log('a connector debate of Codex and Claude Fable completes with api_budget billing and the attempt cost');

  // The fake claude CLI never started, every process that did start was the codex stand-in or a
  // system helper, and no launch carried the key.
  const started = fs.readFileSync(path.join(state, 'args.log'), 'utf8').trim().split('\n').map(line => line.split(' ')[0]);
  assert.deepEqual([...new Set(started)], ['codex']);
  assert.equal(fs.existsSync(path.join(state, 'keys-claude')), false);
  assert.ok(launches.length > 0);
  assert.deepEqual(launches.filter(launch => launch.key), []);
  assert.ok(!launches.some(launch => /(?:^|[\\/])claude(?:\.cmd)?$/.test(launch.file)));
  console.log('the budget run never starts the Claude CLI and no child process sees the key');

  // A failed Claude API budget attempt records the cost it left in the budget: here the full reservation.
  broken = true;
  const budgetFile = path.join(os.homedir(), '.spar', 'anthropic-budget.json');
  const spentBefore = Math.round(JSON.parse(fs.readFileSync(budgetFile, 'utf8')).spent_usd * 1e9);
  const consult = await callAsync('consult', { project, player: fable, question: 'Broken question', wait_seconds: 0 });
  assert.equal(consult.status, 'running', JSON.stringify(consult));
  let failed;
  for (let tries = 0; tries < 300; tries++) {
    failed = await callAsync('get_run', { run_id: consult.run_id });
    if (failed.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(failed.status, 'error', JSON.stringify(failed));
  const failedAttempt = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(consult.run_id), -1, 0, false).turns[0].attempts[0];
  const spentAfter = Math.round(JSON.parse(fs.readFileSync(budgetFile, 'utf8')).spent_usd * 1e9);
  assert.ok(failedAttempt.cost_usd > 0);
  assert.equal(Math.round(failedAttempt.cost_usd * 1e9), spentAfter - spentBefore);
  console.log('a failed Claude API budget attempt records the reservation it left in the budget as its cost');
  unauthorized = true;
  const lostKey = await callAsync('consult', { project, player: fable, question: 'Check the key' });
  assert.equal(lostKey.status, 'error');
  assert.equal(lostKey.error_code, 'api_budget_unavailable');
  assert.equal(lostKey.notices.length, 3);
  assert.match(lostKey.notices[0], /billed to API key anthropic@default/);
  assert.match(lostKey.notices[2], /Players that work right now: /);
  assert.deepEqual([lostKey.notices[1], lostKey.notices[2].split(' Players that work right now: ')[0]], [
    'Recall: on, with approved memory from this project and, where this connection is allowed, matching past chats from this project and approved general memory. To turn it off, ask not to use your memory. To go deeper, ask to dig into your past chats.',
    'Claude Fable 5.2 has no usable API key: Claude API request failed (HTTP 401). Nothing else was started in its place. Ask the user what to do.'
  ]);
  assert.equal(lostKey.result.reply, null);
  console.log('a named Fable consult stops when the Claude API refuses its key at launch');

  const { addFolder, scanFiles } = require('../../lib/hub/files');
  const shared = path.join(state, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'spruce.txt'), '梟'.repeat(200_000));
  addFolder(db, project, shared);
  scanFiles(db, project);
  const spent = JSON.parse(fs.readFileSync(budgetFile, 'utf8')).spent_usd;
  const shortReservation = anthropic.reservationFor(fable.split(':')[1], 8192, false, 4000);
  configure(['--cap', (spent + shortReservation / 1e9).toFixed(9), '--until', until], () => {});
  const beforeLarge = requests.length;
  const large = await callAsync('run', { project, task: 'Review Spruce', players: [fable], files: ['spruce.txt'], wait_seconds: 20, progress: false });
  assert.equal(large.error_code, 'api_budget_unavailable', JSON.stringify(large));
  assert.equal(requests.length, beforeLarge);
  console.log('Claude API budget reserves the full evidence prompt before sending a request');
  // Exercise the real managed player and key store, including legacy migration, through MCP.
  anthropic.makePlayer = make;
  anthropic.hasKey = hasKey;
  const keys = require('../../lib/api-keys');
  const provider = 'anthropic';
  if (process.platform === 'darwin') keychain.set('spar-anthropic-api', key);
  else fs.writeFileSync(path.join(os.homedir(), '.spar', 'anthropic-api-key'), key, { mode: 0o600 });
  const legacyBefore = fs.readFileSync(budgetFile, 'utf8');
  keys.add(provider, 'cedar', cedar);
  keys.add(provider, 'birch', birch);
  keys.edit('default', provider, 'cedar');
  keys.edit('auto', provider, 'cedar', 'on');
  const ledger = alias => keys.ledger(provider, keys.resolve(provider, alias));
  const cedarLedger = ledger('cedar');
  const birchLedger = ledger('birch');
  const cap = paths => configure(['--cap', '20', '--until', until], () => {}, paths);
  const budgetState = paths => JSON.parse(fs.readFileSync(paths.file, 'utf8'));
  const current = async () => (await listed()).find(item => item.id === fable);
  assert.match((await current()).reason, /no budget set.*budget anthropic@cedar/);
  cap(cedarLedger);
  cap(birchLedger);
  fs.writeFileSync(cedarLedger.file, JSON.stringify({ ...budgetState(cedarLedger), until: '2000-01-01T00:00:00.000Z' }));
  assert.match((await current()).reason, /expired.*budget anthropic@cedar/);
  cap(cedarLedger);
  assert.equal((await current()).key_alias, 'cedar');
  assert.equal((await current()).budget_left_usd, 20);
  const missing = await callAsync('consult', { project, player: fable + '@missing', question: 'Unknown pin' });
  assert.match(missing.error, /spar players keys list anthropic/);

  const actualCost = (900 * 8000 + 300 * 40000) / 1e9;
  const charged = [];
  global.fetch = async (url, options) => {
    const first = charged.length === 0;
    const paths = charged.length < 2 ? cedarLedger : birchLedger;
    const secret = charged.length < 2 ? cedar : birch;
    assert.ok(options.headers['x-api-key'] === secret);
    assert.ok(budgetState(paths).spent_usd >= 5.12);
    assert.equal(fs.readFileSync(budgetFile, 'utf8'), legacyBefore);
    charged.push(paths.keyId);
    // Force a continuation after changing the default. Its reservation still belongs to Cedar.
    if (first) {
      keys.edit('rename', provider, 'cedar', 'maple');
      keys.edit('auto', provider, 'birch', 'on');
      keys.edit('default', provider, 'birch');
    }
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 900 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer ' + secret } },
      { type: 'message_delta', delta: { stop_reason: first ? 'max_tokens' : 'end_turn' }, usage: { output_tokens: 300 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  };
  for (const [player, alias] of [[fable, 'cedar'], [fable + '@birch', 'birch']]) {
    const run = await callAsync('consult', { project, player, question: 'Check the selected budget' });
    assert.equal(run.status, 'completed', JSON.stringify(run));
    const result = call('get_run_result', { run_id: run.run_id });
    assert.equal(result.turns[0].key_alias, alias);
    assert.match(result.reply, /\[redacted\]/);
    const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(run.run_id);
    assert.ok(safe(row.raw_json));
    const attempt = matchDetails(db, row, -1, 0, false).turns[0].attempts[0];
    assert.equal(attempt.key_alias, alias);
    assert.equal(attempt.cost_usd, actualCost * (alias === 'cedar' ? 2 : 1));
  }
  keys.edit('rename', provider, 'maple', 'cedar');
  assert.deepEqual(charged, [cedarLedger.keyId, cedarLedger.keyId, birchLedger.keyId]);
  assert.equal(budgetState(cedarLedger).calls, 2);
  assert.equal(budgetState(birchLedger).calls, 1);
  assert.equal(budgetState(cedarLedger).spent_usd, actualCost * 2);
  assert.equal(budgetState(birchLedger).spent_usd, actualCost);
  assert.equal(fs.readFileSync(budgetFile, 'utf8'), legacyBefore);
  for (const paths of [cedarLedger, birchLedger]) assert.ok(safe(fs.readFileSync(paths.log, 'utf8')));
  assert.deepEqual(launches.filter(launch => launch.key), []);
  console.log('connector default and pinned keys pay from their own budgets, continuations stay pinned, and replies and records hide secrets');
  // Run both engines through plan and start with a non-default pin.
  global.fetch = async (_url, options) => {
    assert.equal(options.headers['x-api-key'] === birch, true);
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 10 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Pinned answer ' + birch } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  };
  for (const mode of ['fast', 'relay']) {
    keys.edit('default', provider, 'cedar');
    const pinned = fable + '@birch';
    const planned = await callAsync('plan_run', { project, task: 'Check the pinned key', mode,
      players: [pinned, 'codex'], web: true });
    assert.ok(planned.plan_id, JSON.stringify(planned));
    assert.ok(JSON.stringify(planned).includes(pinned));
    keys.edit('default', provider, 'default');
    const started = await callAsync('start_run', { plan_id: planned.plan_id, wait_seconds: 20, progress: false });
    let report = started;
    for (let tries = 0; report.status === 'running' && tries < 300; tries++) {
      await new Promise(resolve => setTimeout(resolve, 30));
      report = await callAsync('get_run', { run_id: planned.plan_id });
    }
    assert.equal(report.status, 'completed', JSON.stringify(report));
    const row = db.prepare('SELECT id, raw_json FROM matches WHERE id = ?').get(planned.plan_id);
    assert.ok(safe(row.raw_json));
    const attempts = matchDetails(db, row, -1, 0, false).turns.flatMap(turn => turn.attempts);
    const paid = attempts.filter(attempt => attempt.billing === 'api_budget');
    assert.ok(paid.length);
    assert.ok(safe(JSON.stringify(attempts)));
    assert.ok(paid.some(attempt => attempt.key_alias === 'birch' && attempt.reply?.includes('[redacted]')),
      JSON.stringify(paid));
    const { outgoing, snapshotRow } = require('../../lib/hub/sync-data');
    const messages = db.prepare(`SELECT m.id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.conversation_id = ? AND m.content LIKE ?`).all(row.id, '%[redacted]%');
    assert.ok(messages.length);
    for (const message of messages) {
      const snapshot = snapshotRow(db, { entity: 'messages', id: message.id });
      const wire = outgoing(db, snapshot, 'fixture-device');
      assert.ok(wire?.row.content.includes('[redacted]') && safe(JSON.stringify(wire)));
    }
    const audit = [];
    const log = console.log;
    try {
      console.log = line => audit.push(line);
      assert.equal(require('../../lib/hub/run-owner').runOwner(['audit', row.id]), 0);
    } finally { console.log = log; }
    assert.ok(audit.length && audit.every(safe));
  }
  db.close();
})().catch(error => { console.error(error); process.exitCode = 1; });
