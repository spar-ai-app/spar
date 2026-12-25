'use strict';

// "fable" is the owner's subscription, and an empty history says why.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

module.exports = function testSubscriptionFable(ok) {
  const rules = require('../lib/hub/subscription-fable');
  const window = (name, used, reset = Math.floor(Date.now() / 1000) + 86400) => ({ name, used, reset });
  const usage = windows => ({ applicable: () => ({ windows }) });

  const room = rules.state(usage([window('seven_day_overage_included', 30), window('seven_day', 40)]), 'claude', true);
  assert.deepEqual([room.room, room.used], [true, 30]);
  for (const name of ['seven_day_overage_included', 'seven_day']) {
    assert.equal(rules.state(usage([window(name, 100)]), 'claude', true).room, false, name);
  }
  assert.equal(rules.state(usage([]), 'claude', false).room, false);
  assert.equal(rules.state(usage([]), 'claude', null).room, false);
  const states = [{ id: 'claude@work', used: 10, room: true }, { id: 'claude', used: 10, room: true },
    { id: 'claude@spare', used: 1, room: false }];
  assert.equal(rules.choose(states), 'claude');
  assert.equal(rules.choose([{ ...states[0], used: 5 }, states[1]]), 'claude@work');
  assert.equal(rules.choose(states, ['claude']), 'claude@work');
  const never = { id: 'claude@new', used: null, room: true };
  assert.equal(rules.choose([never, { id: 'claude@work', used: 95, room: true }]), 'claude@work', 'a reading with room beats no reading');
  assert.equal(rules.choose([states[2], never]), 'claude@new', 'an unread account is tried before a refusal');
  assert.equal(rules.choose([never, { ...never, id: 'claude' }]), 'claude');
  const refused = rules.refusal([rules.state(usage([window('seven_day_overage_included', 100)]), 'claude', true)]);
  assert.match(refused, /claude: Fable week 100% used, resets /);
  assert.match(refused, /anthropic:claude-fable-5-2 .*only when you name it in full/);
  const unread = rules.state(usage([]), 'claude', true);
  assert.equal(unread.room, true, 'an unread account may still be tried');
  assert.match(rules.refusal([unread]), /claude: not read yet\. /);
  assert.doesNotMatch(rules.refusal([unread]), /has room,/);
  assert.equal(rules.state(usage([window('seven_day_overage_included', 95)]), 'claude', true).room, true, "Fable's own week has room until 100%");
  for (const name of ['fable', ' Fable ', 'claude fable', 'Claude Fable 5.2', 'fable 5.2', 'fable-5-2', 'claude-fable-5-2', 'claude-fable', 'claude:fable', 'claude: fable']) {
    assert.deepEqual([rules.isName(name), rules.isOpen(name)], [true, true], name);
  }
  assert.deepEqual([rules.isName('Claude@Work:Fable'), rules.isOpen('claude@work:fable'), rules.accountOf('Claude@Work:Fable')], [true, false, 'claude@work']);
  for (const name of ['anthropic:claude-fable-5-2', 'anthropic:claude-fable-5-2@studio', 'claude:claude-fable-5-2', 'claude@work:claude-fable-5-2',
    'fable 5.1', 'claude-fable-5-1', 'fables', 'claude', 'claude opus', '', undefined]) assert.equal(rules.isName(name), false, String(name));
  // Another limit names its own reset. The reset of a week with room is not the one to wait for.
  const fiveHours = "Claude's plan limit is used up until 14:05 (resets in 55 min) and more turns would bill paid extra usage.";
  const stopped = rules.state(usage([window('seven_day_overage_included', 30), window('seven_day', 40)]), 'claude', true, fiveHours);
  assert.ok(rules.refusal([stopped]).includes(`claude: ${fiveHours} The paid player`), rules.refusal([stopped]));
  const out = rules.state(usage([window('seven_day_overage_included', 30)]), 'claude', false);
  assert.match(rules.refusal([out]), /claude: not signed in with a subscription\. The paid player/);
  const short = rules.state(usage([window('five_hour', 100), window('seven_day_overage_included', 30)]), 'claude', true);
  assert.match(rules.refusal([short]), /claude: five-hour limit 100% used, resets /);
  assert.equal(rules.state(usage([window('five_hour', 100, null)]), 'claude', true).room, true, 'with no reset time the reading says nothing about now');
  // An account in another run is taken only when no free one has room. A seated one still comes after it.
  assert.equal(rules.choose(states, [], ['claude']), 'claude@work');
  assert.equal(rules.choose(states, [], ['claude', 'claude@work']), 'claude');
  assert.deepEqual(rules.ranked(states, ['claude'], ['claude@work']), ['claude@work', 'claude']);
  assert.match(rules.instead(states, ['claude']), /name claude@work:claude-fable-5-2 /);
  ok('"fable" takes the free subscription with the most room, and a refusal names the reset that counts and the paid player');

  const { openHub, addAccount, addProject, grant, sqlite } = require('../lib/hub/store');
  if (!sqlite()) return console.log('  Hub checks of "fable" skipped: the hub needs Node 22.13 or later.');
  const { createTools } = require('../lib/hub/mcp-tools');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-unread-'));
  const db = openHub(path.join(root, 'hub'));
  const hubDir = process.env.SPAR_HUB_DIR;
  try {
    const project = addProject(db, 'Heron');
    const phone = addAccount(db, 'remote', 'Phone');
    const tools = () => createTools(db, { id: phone, provider: 'remote' }, { remote: true, connector: { authorize: () => true } });
    const hint = 'this connection may not read any project; the owner can allow it';
    for (const [name, args] of [['spar_search_history', { query: 'heron' }], ['spar_list_runs', {}]]) {
      const reply = tools().get(name).run(args);
      assert.deepEqual([reply.items, reply.hint], [[], hint], name);
      assert.ok(!JSON.stringify(reply).includes('Heron'), name);
    }
    // A grant to save chats is no grant to read them.
    db.prepare("INSERT INTO connector_permissions VALUES (?, ?, 'continuity:history:write')").run(phone, project);
    assert.equal(tools().get('spar_search_history').run({ query: 'heron' }).hint, hint);
    grant(db, phone, project);
    for (const [name, args] of [['spar_search_history', { query: 'heron' }], ['spar_list_runs', {}]]) {
      const reply = tools().get(name).run(args);
      assert.deepEqual([reply.items, reply.hint], [[], undefined], name);
    }
    ok('an empty history says when the connection may read no project, and nothing else');

    // The owner's always-player takes the paid player only by its full name.
    const { runOwner } = require('../lib/hub/run-owner');
    const paid = 'anthropic:claude-fable-5-2';
    const stored = () => db.prepare("SELECT key FROM connector_run_settings WHERE key GLOB 'always-player:*'").all().map(row => row.key);
    process.env.SPAR_HUB_DIR = path.join(root, 'hub');
    runOwner(['always-player', 'codex']);
    for (const name of ['fable', 'FABLE', 'Claude Fable', 'claude-fable-5-2', 'claude@work:fable']) {
      assert.throws(() => runOwner(['always-player', name]), /paid player in full: spar runs always-player anthropic:claude-fable-5-2 \(billed to your Claude API budget\)/, name);
      assert.deepEqual(stored(), ['always-player:codex'], name);
    }
    runOwner(['always-player', paid]);
    assert.deepEqual(stored(), ['always-player:' + paid]);
    ok('spar runs always-player refuses the plain name "fable" and keeps the stored setting');
  } finally {
    if (hubDir === undefined) delete process.env.SPAR_HUB_DIR;
    else process.env.SPAR_HUB_DIR = hubDir;
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};

// The plain name in the terminal. run: the test.js runner, with its stand-in CLIs.
module.exports.terminal = async function testTerminalFable(ok, run) {
  const { spawnSync } = require('child_process');
  const { claudeAccount, createUsage, withAccounts } = require('../lib/usage');
  const { CODE_PLATFORMS } = require('../lib/run');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-fable-terminal-'));
  try {
    const home = path.join(root, 'room'), full = path.join(root, 'full');
    for (const folder of [home, full]) fs.mkdirSync(folder);
    await withAccounts(async () => {
      claudeAccount('claude', { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', orgId: 'blue-lake' });
      createUsage({ home: full }).observe('claude', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
        unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } } });
    });
    const env = { HOME: home, USERPROFILE: home };
    const turns = result => result.log.trim().split('\n');
    const seated = /claude model claude-fable-5-2\./;

    for (const args of [['--left', 'fable', '--right', 'codex'], ['--right', 'fable'], ['--players', 'fable,codex']]) {
      const result = run([...args, '--turns', '2', 'check'], { pass: 2, env });
      assert.equal(result.status, 0, args.join(' ') + result.stderr);
      assert.match(result.stderr, seated);
      assert.match(result.log, /claude-fable-5-2/);
      // The Claude model check comes first, then ChatGPT opens.
      if (args.length === 2 && args[0] === '--right') assert.match(turns(result)[1], /^codex /);
    }
    for (const name of ['Claude Fable', 'fable 5.2', 'claude-fable-5-2', 'claude:fable']) {
      const result = run(['--left', name, '--right', 'codex', '--turns', '1', 'check'], { env });
      assert.equal(result.status, 0, name + result.stderr);
      assert.match(result.stderr, seated, name);
    }
    // Help needs no account, and the words of a plan task are never a player list.
    const help = run(['--left', 'fable', '--help'], { env: { HOME: full, USERPROFILE: full } });
    assert.deepEqual([help.status, help.log, fs.existsSync(path.join(help.state, 'status.log'))], [0, '', false], help.stderr);
    const worded = run(['plan', '--players', 'codex', '--json', 'Write a story, fable'], { history: true,
      env: { HOME: full, USERPROFILE: full, FAKE_REPLY: JSON.stringify([{ title: 'Story', type: 'writing', size: 'small', depends: [] }]) } });
    assert.equal(JSON.parse(worded.stdout || '{}').task, 'Write a story, fable', worded.stderr);
    const solo = run(['--solo', 'fable', 'check'], { env });
    assert.equal(solo.status, 0, solo.stderr);
    assert.match(solo.stderr, seated);

    const reply = JSON.stringify([{ title: 'Review', type: 'review', size: 'medium', depends: [] }]);
    const planEnv = { ...env, FAKE_REPLY: reply };
    const planner = run(['plan', '--planner', 'fable', '--json', 'check'], { history: true, env: planEnv });
    assert.equal(planner.status, 0, planner.stderr);
    assert.match(planner.stderr, seated);
    const preferred = run(['plan', '--players', 'fable,codex', '--prefer', 'review=fable', '--json', 'check'], { history: true, env: planEnv });
    assert.equal(preferred.status, 0, preferred.stderr);
    assert.equal(JSON.parse(preferred.stdout).pieces[0].player, 'claude');
    const unseated = run(['plan', '--prefer', 'review=fable', 'check'], { history: true, env: planEnv });
    assert.equal(unseated.status, 1);
    assert.match(unseated.stderr, /Add fable to --players/);
    assert.equal(unseated.log, '');

    const named = [['--left', 'fable'], ['--right', 'fable'], ['--solo', 'fable'], ['--players', 'fable,codex'],
      ['plan', '--planner', 'fable'], ['plan', '--players', 'fable,codex', '--prefer', 'review=fable']];
    for (const args of named) {
      const result = run([...args, 'check'], { history: args[0] === 'plan', env: { HOME: full, USERPROFILE: full } });
      assert.notEqual(result.status, 0, args.join(' '));
      assert.match(result.stderr, /No Claude subscription has room for Fable\. claude: Fable week 100% used, resets /, args.join(' '));
      assert.equal(result.log, '', args.join(' '));
    }

    const preload = path.join(root, 'refused.cjs');
    fs.writeFileSync(preload, `require(${JSON.stringify(require.resolve('../lib/connector-recipes'))}).checkModel = async () => {` +
      ` const message = 'The CLI could not verify that model.'; throw Object.assign(new Error(message), { modelRefusal: message }); };`);
    const refused = run(['--left', 'fable', '--turns', '2', 'check'], { env: { ...env, NODE_OPTIONS: '--require ' + JSON.stringify(preload) } });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /could not verify that model/);
    assert.equal(refused.log, '', 'no other model played');
    assert.match(refused.stderr, /The paid player anthropic:claude-fable-5-2 .* plays only when you name it in full/);
    ok('the terminal takes "fable" with room, and refuses with no room or a failed model check');

    // Two accounts. claude is used up or never read, claude@second has room or was never read.
    const two = path.join(root, 'two');
    for (const folder of [two, path.join(two, '.spar'), path.join(two, '.spar', 'profiles'), path.join(two, '.spar', 'profiles', 'claude-second')]) {
      require('./private-folder')(folder);
    }
    const main = path.join(two, 'claude-main');
    fs.mkdirSync(main);
    const both = { HOME: two, USERPROFILE: two, CLAUDE_CONFIG_DIR: main, FAKE_CLAUDE_ORG: 'work-lake', FAKE_SECOND_ORG: 'home-lake' };
    const folders = result => fs.readFileSync(path.join(result.state, 'configs.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(([who, kind]) => who === 'claude' && kind === 'play').map(([, , config]) => path.basename(config));
    const forget = () => fs.rmSync(path.join(two, '.spar', 'usage.json'), { force: true });
    const launches = [['--solo', 'fable'], ['--left', 'fable', '--right', 'codex', '--turns', '2']];
    for (const args of launches) {
      forget();
      await withAccounts(async () => {
        claudeAccount('claude', { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', orgId: 'work-lake' });
        createUsage({ home: two }).observe('claude', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
          unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } } });
      });
      const other = run([...args, 'check'], { pass: 2, env: both });
      assert.equal(other.status, 0, args.join(' ') + other.stderr);
      assert.match(other.stderr, /claude@second model claude-fable-5-2\./);
      assert.deepEqual([...new Set(folders(other))], ['claude-second']);
      // Never read: the check of the first account fails, so the second one plays.
      forget();
      const moved = run([...args, 'check'], { history: true, pass: 2, env: { ...both, SPAR_HUB_DIR: path.join(root, 'hub-' + args.length), FAKE_FULL_CHECK: 'claude-main' } });
      assert.equal(moved.status, 0, args.join(' ') + moved.stderr);
      assert.match(moved.stderr, /claude could not play Fable\. claude@second plays it instead, on your Claude subscription\./);
      assert.equal(folders(moved)[0], 'claude-main');
      assert.deepEqual([...new Set(folders(moved).slice(1))], ['claude-second']);
      const { openHubReadOnly, sqlite } = require('../lib/hub/store');
      if (sqlite()) {
        const db = openHubReadOnly(path.join(root, 'hub-' + args.length));
        try {
          const match = JSON.parse(db.prepare('SELECT raw_json FROM matches').get().raw_json);
          assert.deepEqual([match.players[0].id, match.players[0].requested_model], ['claude@second', 'claude-fable-5-2']);
          assert.ok(!db.prepare('SELECT a.label FROM conversation_segments s JOIN provider_accounts a ON a.id = s.provider_account_id').all()
            .some(row => row.label === 'claude'));
        } finally { db.close(); }
      }
    }
    const checkFails = accounts => ({ ...both, FAKE_FULL_CHECK: accounts });
    forget();
    const replanned = run(['plan', '--planner', 'fable', '--json', 'check'], { history: true, env: { ...checkFails('claude-main'),FAKE_REPLY: reply } });
    assert.equal(replanned.status, 0, replanned.stderr);
    assert.equal(JSON.parse(replanned.stdout).planner, 'claude@second');
    for (const [args, accounts, said] of [
      [['--solo', 'claude@second:fable'], 'claude-second', /claude@second cannot play Fable now\. claude@second: .*plan limit is used up/],
      [['--solo', 'fable'], 'claude-main,claude-second', /No Claude subscription can play Fable now\. claude: .*; claude@second: .*anthropic:claude-fable-5-2/],
      [['plan', '--planner', 'fable'], 'claude-main,claude-second', /No Claude subscription can play Fable now\. claude: .*; claude@second: .*anthropic:claude-fable-5-2/],
    ]) {
      forget();
      const none = run([...args, 'check'], { history: args[0] === 'plan', env: checkFails(accounts) });
      assert.notEqual(none.status, 0, args.join(' '));
      assert.match(none.stderr, said, args.join(' '));
      assert.ok(!fs.existsSync(path.join(none.state, 'count')), 'no turn was played');
    }
    ok('the terminal moves "fable" to the next Claude account when one is used up or its check fails, and never leaves a named account');

    // The other seat keeps its own checks when "fable" moves after the model check. Here: what its turns cost.
    const priced = path.join(root, 'priced.cjs');
    fs.writeFileSync(priced, `const openrouter = require(${JSON.stringify(require.resolve('../lib/openrouter'))});
      openrouter.knownModel = async () => true;
      openrouter.preflight = async () => { throw new Error('No price is known for fixture/grove.'); };`);
    for (const seats of [['--left', 'openrouter:fixture/grove', '--right', 'fable'], ['--left', 'fable', '--right', 'openrouter:fixture/grove']]) {
      forget();
      const unpriced = run([...seats, '--turns', '2', 'check'], { env: { ...checkFails('claude-main'), OPENROUTER_API_KEY: 'sk-or-test',
        OPENROUTER_BASE_URL: 'https://127.0.0.1:9', NODE_OPTIONS: '--require ' + JSON.stringify(priced) } });
      assert.match(unpriced.stderr, /claude could not play Fable\. claude@second plays it instead/, seats.join(' '));
      assert.match(unpriced.stderr, /No price is known for fixture\/grove\./, seats.join(' '));
      assert.notEqual(unpriced.status, 0, seats.join(' '));
      assert.deepEqual(folders(unpriced), ['claude-main', 'claude-second'], 'each account is checked once and no turn is played');
    }
    ok('an OpenRouter player keeps its price check when "fable" moves to the next Claude account');

    // The same for every other check after the choice: signed out at a later sign-in check, a limit that
    // another spar met meanwhile, or a profile that is gone.
    const signsOut = (folder, passes) => ({ ...both, FAKE_SIGN_OUT_AFTER: folder + ':' + passes });
    // Each stands in for something that changes right after the account was chosen.
    const hook = (name, text) => {
      const file = path.join(root, name + '.cjs');
      fs.writeFileSync(file, text);
      return { ...both, NODE_OPTIONS: '--require ' + JSON.stringify(file) };
    };
    const limited = hook('limited', `const usage = require(${JSON.stringify(require.resolve('../lib/usage'))}), real = usage.createUsage;
      usage.createUsage = options => { const store = real(options), { limit } = store;
        store.limit = id => id === 'claude' ? { message: 'claude met its limit.', code: 'paid_overage' } : limit(id); return store; };`);
    const removed = hook('removed', `const players = require(${JSON.stringify(require.resolve('../lib/players'))}), { player } = players; let seen = 0;
      players.player = id => { if (id === 'claude' && ++seen === 2) throw new Error('claude is unavailable. Its profile is gone.'); return player(id); };`);
    // The model check is the first reading of the account, and shows a limit.
    const readLate = hook('read-late', `const recipes = require(${JSON.stringify(require.resolve('../lib/connector-recipes'))}), { checkModel } = recipes; let read = false;
      recipes.checkModel = async (agent, ...rest) => { const model = await checkModel(agent, ...rest); read ||= agent.id === 'claude'; return model; };
      const usage = require(${JSON.stringify(require.resolve('../lib/usage'))}), real = usage.createUsage;
      usage.createUsage = options => { const store = real(options), { limit } = store;
        store.limit = id => read && id === 'claude' ? { message: 'claude is at its weekly stop.', code: 'paid_overage' } : limit(id); return store; };`);
    for (const args of launches) {
      for (const [env, checked] of [[signsOut('claude-main', 1), []], [limited, []], [removed, []], [readLate, ['claude-main']]]) {
        forget();
        const next = run([...args, 'check'], { pass: 2, env });
        assert.equal(next.status, 0, args.join(' ') + next.stderr);
        assert.match(next.stderr, /claude could not play Fable\. claude@second plays it instead, on your Claude subscription\./);
        assert.deepEqual([...new Set(folders(next))], [...checked, 'claude-second']);
      }
    }
    for (const args of [['--solo', 'claude@second:fable'], ['plan', '--planner', 'claude@second:fable'], ['plan', '--players', 'claude@second:fable,codex']]) {
      forget();
      const none = run([...args, 'check'], { history: args[0] === 'plan', env: signsOut('claude-second', 1) });
      assert.notEqual(none.status, 0, args.join(' '));
      assert.match(none.stderr, /claude@second cannot play Fable now\. claude@second: .*signed in.*anthropic:claude-fable-5-2/, args.join(' '));
      assert.equal(none.log, '', args.join(' '));
    }
    // spar plan checks its planner as a candidate and once more right before its turn. Whichever fails, the plan
    // starts again with the next account.
    for (const passes of [1, 2]) {
      forget();
      const next = run(['plan', '--planner', 'fable', '--json', 'check'], { history: true, env: { ...signsOut('claude-main', passes), FAKE_REPLY: reply } });
      assert.equal(next.status, 0, passes + next.stderr);
      assert.equal(JSON.parse(next.stdout).planner, 'claude@second', String(passes));
    }
    const directed = path.join(root, 'directed');
    fs.mkdirSync(directed);
    fs.writeFileSync(path.join(directed, 'SPAR.md'), '```spar-players\navoid: claude\n```\n');
    forget();
    const around = run(['plan', '--planner', 'fable', '--json', 'check'], { history: true, cwd: directed, env: { ...both, FAKE_REPLY: reply } });
    assert.equal(around.status, 0, around.stderr);
    assert.equal(JSON.parse(around.stdout).planner, 'claude@second');
    forget();
    const seatNext = run(['plan', '--players', 'fable,codex', '--json', 'check'], { history: true, env: { ...signsOut('claude-main', 1), FAKE_REPLY: reply } });
    assert.equal(seatNext.status, 0, seatNext.stderr);
    assert.deepEqual(JSON.parse(seatNext.stdout).players, ['claude@second', 'codex']);
    ok('every check between choosing and playing moves "fable" to the next Claude account, and refuses a named one');

    if (!CODE_PLATFORMS.includes(process.platform)) return;
    // An organisation's policy in the folder of one account. The home of this test sits outside the temp folders.
    const profiles = [path.join(os.homedir(), '.spar'), path.join(os.homedir(), '.spar', 'profiles')];
    const spare = path.join(profiles[1], 'claude-second'), ruled = path.join(os.homedir(), 'claude-ruled');
    for (const folder of [...profiles, spare]) if (!fs.existsSync(folder)) require('./private-folder')(folder);
    fs.mkdirSync(ruled);
    try {
      fs.writeFileSync(path.join(ruled, 'remote-settings.json'), '{"sandbox":false}');
      const fresh = path.join(root, 'fresh');
      fs.mkdirSync(fresh);
      for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'start']]) {
        assert.equal(spawnSync('git', args, { cwd: fresh }).status, 0, args.join(' '));
      }
      const policy = run(['--code', '--left', 'fable', '--turns', '1', 'Fix the bug'], { cwd: fresh,
        env: { CLAUDE_CONFIG_DIR: ruled, FAKE_CLAUDE_ORG: 'work-lake', FAKE_SECOND_ORG: 'home-lake' } });
      assert.match(policy.stderr, /organisation manages Claude Code/);
      assert.match(policy.stderr, /claude could not play Fable\. claude@second plays it instead/);
      assert.doesNotMatch(policy.stderr, /No Claude subscription can play Fable now/);
    } finally { for (const folder of [spare, ruled]) fs.rmSync(folder, { recursive: true, force: true }); }
    ok('a policy on one Claude account of a code match gives the seat of "fable" to the next one');

    const repo =path.join(root, 'repo'), bin = path.join(repo, 'node_modules', '.bin'), marker = path.join(root, 'planted-ran');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho ran > "${marker}"\nexit 1\n`, { mode: 0o755 });
    const git = args => assert.equal(spawnSync('git', args, { cwd: repo }).status, 0, args.join(' '));
    git(['init', '-q']); git(['add', '-A']); git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start']);
    const PATH = [bin, path.join(__dirname, 'fakes', 'bin'), process.env.PATH].join(path.delimiter);
    const statuses = result => {
      const file = path.join(result.state, 'status.log');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    };
    for (const args of [['--code', '--left', 'fable'], ['plan', '--code', '--planner', 'fable']]) {
      const result = run([...args, 'Fix the bug'], { cwd: repo, history: args[0] === 'plan', env: { PATH } });
      assert.notEqual(result.status, 0, args.join(' '));
      assert.match(result.stderr, /spar won't run it/);
      assert.ok(!fs.existsSync(marker), 'the claude in the repo ran');
      assert.equal(result.log, '');
      assert.equal(statuses(result), '');
    }
    // With no planted program, the sign-in check starts from "/", never in the checkout.
    const clean = run(['--code', '--left', 'fable', '--turns', '1', 'Fix the bug'], { cwd: repo });
    assert.match(statuses(clean), /^claude \/\n/, clean.stderr);
    // Outside a repository nothing is started.
    const outside = run(['--code', '--left', 'fable', 'Fix the bug']);
    assert.notEqual(outside.status, 0);
    assert.match(outside.stderr, /needs a git repository/);
    assert.equal(statuses(outside), '');
    ok('a code match resolves "fable" without running anything a turn can write');

    // The checks of a --code plan after the name is resolved: a codex in the repo is never started.
    const tools = path.join(repo, 'tools'), codexMarker = path.join(root, 'planted-codex-ran');
    fs.mkdirSync(tools);
    fs.writeFileSync(path.join(tools, 'codex'), `#!/bin/sh\necho ran > "${codexMarker}"\nexit 1\n`, { mode: 0o755 });
    const guarded = { PATH: [tools, path.join(__dirname, 'fakes', 'bin'), process.env.PATH].join(path.delimiter),
      FAKE_REPLY: JSON.stringify([{ title: 'Fix it', type: 'code', size: 'small', depends: [] }]) };
    const refusedCodex = /its codex program or config folder is in this repo or a temp folder, so spar won't run it/;
    const planned = run(['plan', '--code', '--players', 'fable,codex', '--json', 'Fix it'], { cwd: repo, history: true, env: guarded });
    assert.equal(planned.status, 0, planned.stderr);
    assert.match(planned.stderr, refusedCodex);
    assert.deepEqual(JSON.parse(planned.stdout).players, ['claude']);
    // The planner's own checks start from "/" too.
    assert.match(statuses(planned), /^(?:claude \/\n){2,}$/);
    const byCodex = run(['plan', '--code', '--planner', 'codex', '--players', 'fable,codex', 'Fix it'], { cwd: repo, history: true, env: guarded });
    assert.equal(byCodex.status, 1, byCodex.stderr);
    assert.match(byCodex.stderr, /codex couldn't plan this task: its codex program/);
    assert.ok(!fs.existsSync(codexMarker), 'the codex in the repo ran');
    ok('a --code plan starts no program from the repo in its checks');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

// node test/subscription-fable.js runs this file alone, with a throwaway home, as the usage part of test.js does.
if (require.main === module) {
  const { spawnSync } = require('node:child_process');
  // The home sits outside the temp folders, where a code match refuses one.
  const home = fs.mkdtempSync(path.join(__dirname, '.home-shard-'));
  const claude = fs.mkdtempSync(path.join(__dirname, '.claude-config-shard-'));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-suite-'));
  for (const name of Object.keys(process.env)) {
    if (name.toUpperCase().startsWith('GIT_') || /^(?:SPAR_|XDG_|CODEX_HOME$|CLAUDE|ANTHROPIC_|OPENAI_|GEMINI_)/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { HOME: home, USERPROFILE: home, TMPDIR: temp, TMP: temp, TEMP: temp, SPAR_TEST_DISABLE_API_KEYCHAIN: '1' });
  const run = (args, { pass = 99, cwd, history = false, env = {} } = {}) => {
    const state = fs.mkdtempSync(path.join(temp, 'sparcli-'));
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'spar.js'), ...(history || args[0] === 'players' ? [] : ['--no-history']), ...args], {
      cwd: cwd || state, encoding: 'utf8', input: '', env: { ...process.env, PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH,
        FAKE_STATE: state, FAKE_PASS_AT: String(pass), FAKE_FAIL: '', NO_COLOR: '1', SPAR_MANAGED_PATHS: '', CLAUDE_CONFIG_DIR: claude, ...env } });
    const log = path.join(state, 'args.log');
    return { ...result, state, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
  };
  const ok = message => console.log(message);
  (async () => {
    const full = (args, options) => {
      const result = run(args, options);
      return { ...result, prompt: i => fs.readFileSync(path.join(result.state, `prompt-${i}.md`), 'utf8') };
    };
    const sound = fn => Promise.resolve().then(fn).catch(error => { console.error('FAILED', error); process.exitCode = 1; });
    await sound(() => {
      const lint = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'lint.js')], { encoding: 'utf8' });
      assert.equal(lint.status, 0, lint.stdout + lint.stderr);
      ok('LINT CLEAN');
    });
    process.env.SPAR_ERROR_LOG = path.join(temp, 'logs', 'mcp-errors.log');
    await sound(() => module.exports(ok));
    await sound(() => module.exports.terminal(ok, run));
    await sound(() => require('./runs')(ok));
    await sound(() => require('./match-history')(full, ok));
    await sound(() => require('./terminal-model-check')(ok));
    await sound(() => require('./player-fit')(ok));
    await sound(() => require('./connector-leases')(ok));
  })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
    for (const folder of [home, claude, temp]) fs.rmSync(folder, { recursive: true, force: true });
  });
}
