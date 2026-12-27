'use strict';

// Checks which players spar_run picks when none are named. Run in its own process: the player,
// probe, usage and run-players modules are replaced before lib/hub/runs.js loads them. Approval is on,
// so each call returns its disclosures and no run starts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-pick-'));
Object.assign(process.env, { HOME: root, USERPROFILE: root, SPAR_TEST_DISABLE_API_KEYCHAIN: '1' });
// fableUsed: each Claude account's Fable week, in percent. Full by default, so the older checks see the
// paid player and the plain CLI roster.
const state = { ids: [], noPass: new Set(), signedOut: new Set(), paid: new Set(), budget: false, webBudget: true, checked: [], fableUsed: {} };

const players = require('../../lib/players');
players.listedPlayerIds = players.playerIds = () => state.ids;
players.validPlayer = () => true;
players.player = name => ({
  id: name, ...(state.api === name && { billing: 'api' }), bin: name.split('@')[0] === 'gemini' ? 'agy' : name.split('@')[0],
  signedIn: async (_a, _b, _c, report) => {
    state.checked.push(name);
    report('subscription');
    return !state.signedOut.has(name);
  }
});
require('../../lib/agents').connectorRefusal = (name, web) => {
  if (web && state.offlineOnly === name) return require('../../lib/connector-recipes').recipes.codex.webUnsupported;
  return state.noPass.has(name) ? 'No lockdown pass.' : null;
};
require('../../lib/run').pinCli = () => '/fake/cli';
require('../../lib/usage').createUsage = () => ({
  rank: list => list.filter(id => !state.capped?.includes(id)), refusal: () => undefined, describe: () => 'unknown', overage: id => state.paid.has(id),
  applicable: id => ({ windows: [{ name: 'seven_day_overage_included', used: state.fableUsed[id] ?? 100 }] })
});
const runPlayers = require('../../lib/hub/run-players');
runPlayers.budgetStatus = (id, web) => ((state.budgetWeb ??= []).push(Boolean(web)), state.budget ? { ok: true } : { ok: false, reason: 'No budget.' });
runPlayers.budgetPlayer = id => (state.budget ? { agent: { id, api: true, billing: 'api_budget', keyAuto: !state.autoOff, keyBinding: { provider: 'anthropic', id: 'fixture', alias: 'default' }, precheck: web => web && !state.webBudget ? { ok: false, reason: 'No web budget.' } : runPlayers.budgetStatus() } } : { reason: 'No budget.' });

const { openHub, addAccount, addProject } = require('../../lib/hub/store');
const { addRunTools, runScope } = require('../../lib/hub/runs');
const { callTool } = require('../../lib/hub/mcp');

(async () => {
  const db = openHub(path.join(root, 'hub'));
  try {
    const account = addAccount(db, 'local', 'Picker');
    const project = addProject(db, 'Pick project');
    const tools = new Map();
    addRunTools(db, { id: account }, tools, { stops: new Set() });
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    db.exec("INSERT INTO connector_run_settings VALUES ('approval')");
    const run = async args => {
      db.exec('DELETE FROM connector_runs');
      const result = await callTool(tools, { name: 'spar_run', arguments: { project, task: 'Question', ...args } }, 'masked');
      const text = result.content[0].text;
      if (result.isError) return { error: text };
      const reply = JSON.parse(text);
      assert.equal(reply.status, 'approval_required', text);
      const plan = JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(reply.plan_id).plan);
      // Every plan carries one recall notice; this test checks the player-pick notices.
      assert.equal(reply.notices.filter(line => line.startsWith('Recall: ')).length, 1, text);
      return { players: reply.disclosures.map(item => item.player), web: plan.web, notices: reply.notices.filter(line => !line.startsWith('Recall: ')) };
    };
    const refusal = /^Two available players from different providers are required/;

    state.ids = ['claude', 'codex', 'gemini'];
    const warning = 'Gemini may still search the web even when web is off.';
    state.offlineOnly = 'codex';
    const online = await run({ web: true });
    assert.deepEqual(online.players, ['claude', 'gemini']);
    assert.match(online.notices.join(' '), /Codex 0.179 cannot search the web/);
    assert.match((await run({ web: true, players: ['claude', 'codex'] })).error, /Codex 0.179 cannot search the web/);
    assert.deepEqual((await run({ web: false })).players, ['claude', 'codex']);
    state.offlineOnly = undefined;
    const namedOffline = await run({ players: ['gemini', 'codex'], turns: 2, web: false });
    assert.ok(namedOffline.notices?.includes(warning), JSON.stringify(namedOffline));
    state.budget = true;
    const fable = 'anthropic:claude-fable-5-2';
    const task = 'Review this patch';
    const otherApis = runPlayers.budgetIds().filter(id => id !== fable).map(id => `skipped: ${id}, requires an explicit selection`);
    const gemini = 'skipped: Gemini, roster limit 2';
    const review = await run({ task });
    const paidSkip = `skipped: ${fable}, paid API player; name it to use it (about $5.12 per turn)`;
    assert.deepEqual(review.players, ['claude', 'codex']);
    assert.deepEqual(review.notices, [gemini, paidSkip, ...otherApis]);
    assert.ok(state.checked.includes('claude'));
    state.capped = [...state.ids];
    const capped = await run({});
    assert.match(capped.error, refusal);
    assert.ok(capped.error.includes(paidSkip));
    for (const name of ['Claude', 'ChatGPT', 'Gemini']) assert.ok(capped.error.includes(`skipped: ${name}, usage limit reached`));
    state.capped = [];
    state.api = 'claude';
    const apiBilled = await run({});
    assert.deepEqual(apiBilled.players, ['codex', 'gemini']);
    assert.ok(apiBilled.notices.includes('skipped: Claude, paid API player; name it to use it'));
    state.api = undefined;
    state.autoOff = true;
    assert.deepEqual((await run({ task })).players, ['claude', 'codex']);
    state.autoOff = false;
    const plain = await run({ task: 'Implement pagination' });
    assert.deepEqual(plain.players, ['claude', 'codex']);
    const apiSkips = reason => runPlayers.budgetIds().map(id =>
      `skipped: ${id}, ${id === fable ? reason : 'requires an explicit selection'}`);
    assert.deepEqual(plain.notices, [gemini, ...apiSkips('task did not match Fable')]);
    state.webBudget = false;
    state.budgetWeb = [];
    const webReview = await run({ task, web: true });
    assert.ok(state.budgetWeb.length && state.budgetWeb.every(Boolean), 'every budget check of a web run counts the searches');
    assert.deepEqual(webReview.players, ['claude', 'codex']);
    assert.deepEqual(webReview.notices, [gemini, ...apiSkips('API budget unavailable')]);
    assert.match((await run({ task, web: true, players: [fable, 'codex'] })).error, /No web budget/);
    state.budget = false;
    const noBudget = await run({ task });
    assert.deepEqual(noBudget.players, ['claude', 'codex']);
    assert.deepEqual(noBudget.notices, [gemini]);
    const keys = require('../../lib/api-keys');
    const resolveConfigured = keys.resolveConfigured;
    keys.resolveConfigured = () => ({ id: 'missing-secret', auto: true });
    try {
      const unbound = await run({ task });
      assert.deepEqual(unbound.players, ['claude', 'codex']);
      assert.deepEqual(unbound.notices, ['Fable was skipped because its API key could not be bound.', gemini]);
    } finally {
      keys.resolveConfigured = resolveConfigured;
    }
    console.log('spar_run quotes Fable for a review without seating it and uses CLI players for plain tasks or unavailable budgets');

    state.budget = true;
    // With no subscription room the plain name is refused, with a budget for the paid player too.
    const full100 = (await run({ players: ['FaBlE', 'codex'] })).error;
    assert.match(full100, /^No Claude subscription has room for Fable\. claude: Fable week 100% used/);
    assert.ok(full100.includes(`The paid player ${fable} (Claude API budget) plays only when you name it in full.`), full100);
    const paidNamed = await run({ players: [fable, 'codex'] });
    assert.deepEqual(paidNamed.players, [fable, 'codex']);
    assert.ok(paidNamed.notices.includes(`This run is billed to API key anthropic@default on ${os.hostname()}.`));

    // With room, "fable" is the subscription: the account with more room, and the default one on a tie.
    state.ids = ['claude', 'claude@work', 'codex', 'gemini'];
    state.fableUsed = { claude: 50, 'claude@work': 10 };
    const roomy = await run({ players: ['FaBlE', 'codex'] });
    assert.deepEqual(roomy.players, ['claude@work', 'codex']);
    assert.ok(roomy.notices.includes('fable means claude@work:claude-fable-5-2, on your Claude subscription.'), JSON.stringify(roomy));
    state.fableUsed = { claude: 10, 'claude@work': 10 };
    assert.deepEqual((await run({ players: ['fable', 'codex'] })).players, ['claude', 'codex']);
    // An automatic review takes no subscription Fable: the same seats as without room, and the paid quote.
    state.fableUsed = { claude: 50, 'claude@work': 10 };
    const reviewed = await run({ task });
    assert.deepEqual(reviewed.players, ['claude', 'codex']);
    assert.ok(reviewed.notices.includes(paidSkip), JSON.stringify(reviewed));
    assert.equal(JSON.parse(db.prepare('SELECT plan FROM connector_runs').get().plan).models, undefined);
    // The paid player without budget names the subscription that can play.
    state.budget = false;
    assert.match((await run({ players: [fable, 'codex'] })).error, /name claude@work:claude-fable-5-2 \(or fable\)/);
    state.budget = true;
    state.fableUsed = {};
    state.ids = ['claude', 'codex', 'gemini'];
    db.prepare('INSERT INTO connector_run_settings VALUES (?)').run('always-player:' + fable);
    assert.deepEqual((await run({})).players, [fable, 'codex', 'gemini']);
    const explicit = await run({ players: ['codex', 'gemini'] });
    assert.deepEqual(explicit.players, ['codex', 'gemini', fable]);
    assert.match(explicit.notices[0], /Added always-player/);
    const full = ['claude', 'codex', 'gemini', 'codex@work'];
    const fullPlan = await run({ players: full });
    assert.deepEqual(fullPlan.players, full);
    assert.ok(!fullPlan.notices.some(notice => notice.includes(fable)));
    assert.match((await run({ players: [...full, fable] })).error, /Invalid value/);
    assert.match((await run({ players: [full[0], full[0]] })).error, /distinct players/);
    state.budget = false;
    const skipped = await run({});
    assert.deepEqual(skipped.players, ['claude', 'codex']);
    assert.match(skipped.notices[0], /unavailable/);
    console.log('spar_run picks Fable and two distinct CLI providers when available, and skips an always-player without budget or room');

    db.exec("DELETE FROM connector_run_settings WHERE key GLOB 'always-player:*'");
    // Fable and the Claude CLI are one vendor, so they are never paired.
    state.budget = true;
    state.ids = ['claude', 'claude@second'];
    assert.match((await run({ task })).error, refusal);
    // An OpenRouter API player is never picked unless named, and neither is a second Claude account.
    state.budget = false;
    db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run('openrouter:test/model', 'test-provider', 2);
    assert.match((await run({})).error, refusal);
    db.exec('DELETE FROM connector_api_players');
    console.log('spar_run never pairs two players of one vendor and never picks an API key player on its own');

    // No lockdown pass, signed out, or on paid overage: skipped, and the next provider is used.
    state.ids = ['claude@nopass', 'codex', 'gemini'];
    state.noPass.add('claude@nopass');
    const unavailable = await run({});
    assert.deepEqual(unavailable.players, ['codex', 'gemini']);
    assert.ok(unavailable.notices.includes('skipped: Claude@nopass, unavailable'));
    state.ids = ['claude@out', 'codex', 'gemini'];
    state.signedOut.add('claude@out');
    const signedOut = await run({});
    assert.deepEqual(signedOut.players, ['codex', 'gemini']);
    assert.ok(signedOut.notices.includes('skipped: Claude@out, not signed in'));
    assert.ok(state.checked.includes('claude@out'), 'The signed-out player had its sign-in checked.');
    assert.ok(!state.checked.includes('claude@nopass'), 'A player with no pass is not checked.');
    state.ids = ['claude@paid', 'codex', 'gemini'];
    state.paid.add('claude@paid');
    assert.deepEqual((await run({})).players, ['codex', 'gemini']);
    assert.ok(!state.checked.includes('claude@paid'), 'A player on paid overage is not sign-in checked.');
    console.log('spar_run skips a player with no lockdown pass, a signed-out player and one on paid overage');

    state.ids = ['gemini', 'claude', 'codex'];
    for (const options of [{}, { turns: 2 }]) {
      const offline = await run({ ...options, web: false });
      assert.deepEqual(offline.players, ['gemini', 'claude']);
      assert.ok(offline.notices.includes(warning));
      assert.deepEqual((await run({ ...options, web: true })).players, ['gemini', 'claude']);
    }
    db.exec("INSERT INTO connector_run_settings VALUES ('always-player:gemini')");
    const offline = await run({ players: ['claude', 'codex'], web: false });
    assert.deepEqual(offline.players, ['claude', 'codex', 'gemini']);
    assert.ok(offline.notices.includes(warning));
    db.exec("DELETE FROM connector_run_settings WHERE key GLOB 'always-player:*'");

    // Relay: Gemini can still search with web off.
    state.ids = ['claude', 'gemini'];
    assert.ok((await run({ web: false })).notices.includes(warning));
    assert.ok((await run({ turns: 2, web: false })).notices.includes(warning));
    assert.deepEqual((await run({ turns: 2 })).players, ['claude', 'gemini']);
    assert.equal((await run({ turns: 2 })).web, false);
    console.log('spar_run and plan agree on Gemini in a relay run with web left out');

    // A picked relay keeps the always-player and picks fewer CLI players, so every player gets a turn.
    state.ids = ['claude', 'codex', 'gemini'];
    state.budget = true;
    db.prepare('INSERT INTO connector_run_settings VALUES (?)').run('always-player:' + fable);
    const short = await run({ turns: 2 });
    assert.equal(short.players.length, 2, JSON.stringify(short.players));
    assert.equal(short.players[0], fable);
    assert.ok(short.notices.includes(`Added always-player ${fable}.`), JSON.stringify(short.notices));
    assert.deepEqual((await run({ turns: 3 })).players, [fable, 'codex', 'gemini']);
    console.log('spar_run keeps the always-player in a picked relay and picks fewer CLI players');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
