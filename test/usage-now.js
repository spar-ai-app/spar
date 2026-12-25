'use strict';

// Claude usage is shown as Claude last reported it: the newest reading of each window and account wins.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { signIn } = require('./fixtures/player-usage.json');

module.exports = function testUsageNow(ok) {
  const { claudeAccount, createUsage, withAccounts } = require('../lib/usage');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-usage-now-'));
  const file = path.join(home, '.spar', 'usage.json');
  const hash = org => createHash('sha256').update(org).digest('hex');
  const A = hash(signIn.orgId), B = hash('green-pine');
  const T = Math.floor(Date.now() / 1000) * 1000, R = T / 1000 + 86400, minute = 60000, hour = 3600000;
  const who = (org = signIn.orgId, plan = 'max') => ({ ...signIn, orgId: org, subscriptionType: plan });
  const event = (windows, { reset = R, status = 'allowed', ...info } = {}) => ({ type: 'rate_limit_event', rate_limit_info: {
    status, rateLimitType: Object.keys(windows)[0], resetsAt: reset, ...info,
    unifiedWindows: Object.fromEntries(Object.entries(windows).map(([name, used]) => [name, { utilization: used / 100, resetsAt: reset }])) } });
  const line = (used, time, accountId = A, reset = R) => ({ observedAt: time, read_at: new Date(time).toISOString(), status: 'allowed',
    rateLimitType: 'seven_day', windows: [{ name: 'seven_day', used, reset }], reset, paid: false, blocks: false, account: 'Max', accountId });
  const save = data => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  };
  // The file of the fault: the saved account reading keeps 99% while Claude last reported less.
  const fault = (time, used = 54) => ({ claude: { latest: line(used, time), verified: line(99, time), unverified: null },
    claudeAccounts: { [A]: line(99, time) } });
  const clear = () => fs.rmSync(path.join(home, '.spar'), { recursive: true, force: true });
  const fails = [];
  function scene(label, work) {
    clear();
    try {
      withAccounts(() => {
        for (const id of ['claude', 'claude@lake']) claudeAccount(id, who());
        work((time = T) => createUsage({ home, now: () => time }));
      });
    } catch (error) { fails.push(`${label}: ${error.message.slice(0, 600)}`); }
  }
  const as = (id, org, plan) => claudeAccount(id, who(org, plan));
  const weekly = (store, id = 'claude') => store.applicable(id)?.windows.find(w => w.name === 'seven_day')?.used;

  try {
    scene('1 the saved 99% gives way to the latest 54%', open => {
      save(fault(T - 9 * minute));
      const store = open();
      const { usage } = store.report('claude');
      assert.match(usage, /^seven_day 54% used, resets [^,]+(, [^,]+)?, read 9 min ago, Max$/);
      assert.equal(store.weekly('claude'), undefined);
      assert.equal(store.refusal('claude'), undefined);
      assert.equal(store.hasWeeklyCap(), false);
    });
    scene('1 a live event replaces a saved 99%', open => {
      save({ claude: { latest: line(99, T - hour), verified: line(99, T - hour), unverified: null }, claudeAccounts: { [A]: line(99, T - hour) } });
      const store = open();
      store.observe('claude', event({ seven_day: 54 }), T);
      assert.equal(weekly(store), 54);
      assert.equal(store.weekly('claude'), undefined);
    });
    scene('2 either order, through two profiles', open => {
      const saved = [];
      for (const order of [[0, 1], [1, 0]]) {
        clear();
        const readings = [['claude', 99, T - 20 * minute, R], ['claude@lake', 54, T - 10 * minute, R + 600]];
        for (const [id, used, time, reset] of order.map(i => readings[i])) open().observe(id, event({ seven_day: used }, { reset }), time);
        saved.push(open().applicable('claude').windows);
      }
      assert.deepEqual(saved[0], [{ name: 'seven_day', used: 54, reset: R + 600, at: T - 10 * minute }]);
      assert.deepEqual(saved[1], saved[0]);
    });
    scene('3 a window that a newer event leaves out keeps its own age', open => {
      const store = open();
      store.observe('claude', event({ five_hour: 5, seven_day_overage_included: 82 }), T - 3 * hour);
      store.observe('claude', event({ five_hour: 10 }), T - 9 * minute);
      const { usage } = store.report('claude');
      assert.match(usage, /five_hour 10% used, resets [^,]+(, [^,]+)?, seven_day_overage_included 82% used/);
      assert.match(usage, /seven_day_overage_included 82% used, resets [^,]+(, [^,]+)?, read 3 h ago, may be out of date, read 9 min ago, Max$/);
      const info = require('../lib/plan').usageFor(store, 'claude', undefined, T);
      assert.deepEqual([info.used, info.window], [10, 'five_hour'], 'a stale window does not steer the pick');
      save({ claude: { latest: { ...line(20, T), accountId: undefined }, verified: null,
        unverified: { ...line(20, T), accountId: undefined } } });
      claudeAccount('claude');
      assert.match(open().report('claude').usage, /seven_day 20% used, resets [^,]+(, [^,]+)?, read time unknown, read 0 min ago/);
    });
    scene('4 the same time: the higher value, then the later reset', open => {
      for (const order of [[54, 60], [60, 54]]) {
        clear();
        for (const used of order) open().observe('claude', event({ seven_day: used }), T);
        assert.equal(weekly(open()), 60);
      }
      for (const order of [[R, R + 600], [R + 600, R]]) {
        clear();
        for (const reset of order) open().observe('claude', event({ seven_day: 60 }, { reset }), T);
        assert.equal(open().applicable('claude').windows[0].reset, R + 600);
      }
    });
    scene('5 who may replace an undated window', open => {
      const undated = () => save({ claude: { verified: line(99, T - hour), unverified: null, latest: line(99, T - hour, null) },
        claudeAccounts: { [A]: line(99, T - hour) } });
      undated();
      as('claude@lake', 'green-pine');
      open().observe('claude@lake', event({ seven_day: 10 }), T);
      assert.equal(weekly(open()), 99, 'another account');
      claudeAccount('claude');
      open().observe('claude', event({ seven_day: 10 }), T);
      assert.equal(weekly(open()), 99, 'no account, sign-in unknown');
      as('claude');
      assert.equal(weekly(open()), 99, 'no account');
      as('claude@lake');
      open().observe('claude@lake', event({ seven_day: 54 }), T - 2 * hour);
      assert.equal(weekly(open()), 54, 'the same account, on another profile');
    });
    scene('6 an expired winner brings no older value back', open => {
      const store = open(T);
      store.observe('claude', event({ seven_day: 99 }), T - 20 * minute);
      store.observe('claude', event({ seven_day: 30 }, { reset: T / 1000 + 60 }), T - 10 * minute);
      const later = open(T + 2 * minute);
      assert.equal(weekly(later), undefined);
      later.observe('claude', event({ seven_day: 99 }), T - 15 * minute);
      assert.equal(weekly(later), undefined);
      clear();
      save({ claudeAccounts: { [A]: line(99, T) } });
      assert.equal(weekly(open(T)), 99);
      assert.equal(weekly(open((R + 1) * 1000)), undefined);
    });
    scene('7 beside an earlier spar that shares the file', open => {
      open().observe('claude', event({ seven_day: 54 }), T - 10 * minute);
      const old = reading => {
        const result = spawnSync(process.execPath, [path.join(__dirname, 'fixtures/usage-old-merge.js'), file, A, JSON.stringify(reading)],
          { encoding: 'utf8', timeout: 20000 });
        assert.equal(result.status, 0, result.stderr);
      };
      old(line(99, T - 5 * minute));
      assert.equal(weekly(open()), 54, 'what it writes without a time is undated');
      old({ ...line(90, T - 5 * minute), windows: [{ name: 'five_hour', used: 7, reset: R }], contenders: [{ name: 'seven_day', used: 100, reset: R }] });
      const store = open();
      assert.equal(weekly(store), 54, 'contenders are ignored');
      store.observe('claude', event({ five_hour: 3, seven_day: 40 }), T);
      assert.deepEqual(open().applicable('claude').windows.map(w => w.used), [3, 40]);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).claudeAccounts[A].contenders, undefined);
    });
    scene('8 a window time of the future is removed', open => {
      const ahead = line(99, T);
      ahead.windows[0].at = T + hour;
      save({ claudeAccounts: { [A]: ahead } });
      const store = open();
      assert.match(store.report('claude').usage, /seven_day 99% used, resets [^,]+(, [^,]+)?, read time unknown/);
      store.observe('claude', event({ seven_day: 54 }), T - minute);
      assert.equal(weekly(open(T + 2 * hour)), 54);
    });
    const unnamed = (...windows) => ({ claudeAccounts: { [A]: { ...line(0, T), windows } } });
    const usedNow = store => (store.applicable('claude')?.windows ?? []).map(w => w.used).sort((a, b) => a - b);
    const written = () => fs.readFileSync(file, 'utf8');
    const two = open => {
      open().observe('claude', event({ 'weekly-opus': 95 }), T - 10 * minute);
      open().observe('claude', event({ 'weekly-sonnet': 10 }), T);
    };
    scene('two unknown windows are two windows', open => {
      two(open);
      assert.deepEqual(usedNow(open()), [10, 95]);
      const info = require('../lib/plan').usageFor(open(), 'claude', undefined, T);
      assert.deepEqual([info.used, info.window], [95, null]);
      assert.doesNotMatch(written(), /weekly-/);
      open().observe('claude', event({ 'weekly-opus': 20 }), T);
      assert.deepEqual(usedNow(open()), [10, 20]);
    });
    scene('an expired unknown window leaves the other one', open => {
      open().observe('claude', event({ 'weekly-opus': 99 }, { reset: T / 1000 + 60 }), T);
      open().observe('claude', event({ 'weekly-sonnet': 40 }), T);
      assert.deepEqual(usedNow(open(T + 2 * minute)), [40]);
    });
    scene('two unknown windows with the sign-in unknown', open => {
      claudeAccount('claude');
      two(open);
      assert.deepEqual(usedNow(open()), [10, 95]);
    });
    scene('raw names in an old file', open => {
      save(unnamed({ name: 'weekly-opus', used: 95, reset: R, at: T }, { name: 'weekly-sonnet', used: 10, reset: R, at: T }));
      assert.deepEqual(usedNow(open()), [10, 95]);
    });
    scene('a saved key that is no hash is dropped', open => {
      save(unnamed({ name: null, key: 'x private-marker', used: 50, reset: R, at: T }));
      const store = open();
      assert.doesNotMatch(JSON.stringify([store.report('claude'), store.applicable('claude')]), /private-marker/);
      store.observe('claude', event({ seven_day: 10 }), T);
      assert.doesNotMatch(written(), /private-marker/);
    });
    scene('an old unnamed window that could never expire is dropped', open => {
      const old = { name: null, used: 95, reset: null, at: T };
      save({ ...unnamed(old), claude: { latest: { ...line(0, T), accountId: undefined, windows: [old] } } });
      open().observe('claude', event({ 'weekly-opus': 5 }), T);
      assert.deepEqual(usedNow(open()), [5]);
      assert.doesNotMatch(open().report('claude').usage, /95%/);
      assert.equal(open().notice('claude'), undefined);
      claudeAccount('claude');
      assert.equal(open().notice('claude'), undefined);
      assert.doesNotMatch(written(), /"used": ?95/);
    });
    scene('9 a percentage never clears a block or starts a paid turn', open => {
      const paid = event({ seven_day: 100 }, { status: 'rejected', overageStatus: 'allowed' });
      const used = /plan limit is used up/;
      open().observe('claude', paid, T - 10 * minute);
      as('claude@lake', 'green-pine');
      open().observe('claude@lake', event({ seven_day: 5 }), T);
      // A lower percentage that is not a good reading, and an older good one.
      open().observe('claude', event({ five_hour: 1, seven_day: 30 }, { status: 'rejected' }), T - minute);
      open().observe('claude', event({ seven_day: 20 }), T - 20 * minute);
      const store = open();
      assert.match(store.refusal('claude') ?? '', used);
      assert.equal(store.overage('claude'), true);
      assert.equal(store.paidTurn('claude'), undefined);
      // The repair of an earlier file: its latest reading shows 54%, its block stays.
      const data = fault(T - 9 * minute);
      data.claude.blocks = { seven_day: { reset: R, read_at: new Date(T - 9 * minute).toISOString(), account: 'Max', accountId: A } };
      save(data);
      assert.match(open().refusal('claude') ?? '', used);
      assert.match(open().report('claude').usage, /seven_day 54%/);
      assert.equal(open().paidTurn('claude'), undefined);
      // Once the owner clears the block, the repair does not bring the window back, also under another plan name.
      data.claude.latest.paid = data.claude.latest.blocks = true;
      data['claude@lake'] = { latest: { ...line(98, T - 8 * minute), account: 'Pro' }, verified: null, unverified: null };
      save(data);
      assert.equal(open().clearBlock('claude'), true);
      assert.equal(weekly(open()), undefined);
      assert.equal(open().weekly('claude'), undefined);
      assert.equal(open().refusal('claude'), undefined);
    });
    scene('10 after a plan upgrade the lower value shows', open => {
      as('claude', signIn.orgId, 'pro');
      open().observe('claude', event({ seven_day: 99 }), T - hour);
      assert.ok(open().weekly('claude'));
      as('claude');
      open().observe('claude', event({ seven_day: 30 }), T);
      const store = open();
      const report = store.report('claude');
      assert.match(report.usage, /^seven_day 30% used/);
      assert.equal(report.account, 'Max');
      assert.deepEqual(store.rank(['claude']), ['claude']);
    });
    scene('memory and disk of one account are joined before the weekly stop', () => {
      const store = createUsage({ home, memoryOnly: true, now: () => T });
      store.observe('claude', event({ seven_day: 54 }), T);
      save({ claudeAccounts: { [A]: line(99, T - hour) } });
      assert.equal(store.hasWeeklyCap(), false);
      assert.equal(store.weekly('claude'), undefined);
    });
    scene('an unknown sign-in shows the newest reading of the account', open => {
      open().observe('claude', event({ seven_day: 99 }), T - 20 * minute);
      open().observe('claude@lake', event({ seven_day: 54 }), T - 10 * minute);
      claudeAccount('claude');
      assert.equal(weekly(open()), 54);
    });
    scene('the notice keeps the account week beside a newer reading of no account', open => {
      open().observe('claude', event({ seven_day: 95 }), T - 10 * minute);
      claudeAccount('claude');
      open().observe('claude', event({ five_hour: 20 }), T - minute);
      as('claude');
      assert.match(open().report('claude').usage, /seven_day 95% used/);
      assert.match(open().notice('claude') ?? '', /^claude usage: seven_day 95% used, resets .+, read 10 min ago, Max$/);
      claudeAccount('claude');
      open().observe('claude', event({ five_hour: 92 }), T);
      as('claude');
      assert.match(open().notice('claude') ?? '',
        /^claude usage: seven_day 95% used, resets [^;]+, Max; five_hour 92% used, resets [^;]+, read 0 min ago, account unknown$/);
      claudeAccount('claude');
      assert.equal((open().notice('claude').match(/five_hour 92%/g) ?? []).length, 1, 'no window twice');
    });
    scene('a window that has reset is unknown to the plan and to the ranking alike', open => {
      const { usageFor } = require('../lib/plan');
      as('claude@lake', 'green-pine');
      open().observe('claude', event({ seven_day: 90 }, { reset: T / 1000 + 60 }), T);
      const later = T + 2 * minute, players = ['claude', 'claude@lake'];
      for (const [used, order] of [[20, ['claude@lake', 'claude']], [70, ['claude', 'claude@lake']]]) {
        open(later).observe('claude@lake', event({ seven_day: used }), later);
        const store = open(later);
        assert.equal(usageFor(store, 'claude', undefined, later).used, null);
        assert.equal(usageFor(store, 'claude@lake', undefined, later).used, used);
        assert.deepEqual(store.rank(players), order, `unknown counts as 50%, beside ${used}%`);
      }
    });
    scene('the repair of an earlier file copies no paid or block state into a new account entry', open => {
      save({ claude: { latest: { ...line(54, T), status: 'rejected', paid: true, blocks: true }, verified: null, unverified: null, blocks: {} } });
      open().observe('codex', { type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 1 } } } }, T);
      const entry = JSON.parse(fs.readFileSync(file, 'utf8')).claudeAccounts[A];
      assert.deepEqual(Object.keys(entry).sort(), ['account', 'accountId', 'observedAt', 'read_at', 'windows']);
      assert.equal(entry.windows[0].used, 54);
      assert.equal(open().refusal('claude'), undefined);
    });
    scene('a reading of an API key never feeds a subscription window', open => {
      save({ claude: { latest: { ...line(10, T), apiKey: true }, verified: null, unverified: null },
        claudeAccounts: { [A]: line(99, T - hour) } });
      assert.equal(weekly(open()), 99);
      clear();
      claudeAccount('claude', { ...who(), authMethod: 'api_key' });
      open().observe('claude', event({ seven_day: 10 }), T);
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual([data.claude.latest.apiKey, data.claudeAccounts], [true, undefined]);
    });
    scene('the same subscription read above the cap by another profile refuses with the sign-in unreadable', open => {
      open().observe('claude', event({ seven_day: 76 }), T - 10 * minute);
      open().observe('claude@lake', event({ seven_day: 85 }), T);
      claudeAccount('claude');
      assert.match(open().refusal('claude') ?? '', /Claude is at 85%/);
    });
    scene('three readings of the same time, in every order', open => {
      const readings = [[60, R], [60, R + 600], [54, R + 1200]];
      for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
        clear();
        for (const [used, reset] of order.map(i => readings[i])) open().observe('claude', event({ seven_day: used }, { reset }), T);
        assert.deepEqual(open().applicable('claude').windows, [{ name: 'seven_day', used: 60, reset: R + 600, at: T }], String(order));
      }
    });
    scene('an unrelated save writes no contenders back', open => {
      const old = (used, accountId) => ({ ...line(used, T - hour, accountId), contenders: [{ name: 'seven_day', used: 100, reset: R }] });
      save({ claude: { latest: old(54, A), verified: old(99, A), unverified: old(30, null) },
        'claude@lake': { latest: old(20, B), verified: old(20, B), unverified: null }, claudeAccounts: { [A]: old(99, A), [B]: old(20, B) } });
      open().observe('codex', { type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 1 } } } }, T);
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /contenders/);
    });

    // The same number on every surface, from the file of the fault.
    scene('plan and choice', open => {
      save(fault(T - 9 * minute));
      const store = open();
      const info = require('../lib/plan').usageFor(store, 'claude', undefined, T);
      assert.deepEqual([info.used, info.window, info.blocked], [54, 'seven_day', undefined]);
      store.observe('codex', { type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 60 } } } }, T);
      assert.deepEqual(store.rank(['codex', 'claude']), ['codex', 'claude'], 'an unverified codex counts as 50%');
      save(fault(T - 9 * minute, 40));
      assert.deepEqual(open().rank(['codex', 'claude']), ['claude', 'codex']);
    });
    scene('terminal notice', open => {
      save(fault(T - 9 * minute, 91));
      assert.match(open().notice('claude') ?? '', /^claude usage: seven_day 91% used, resets .+, read 9 min ago, Max$/);
      save(fault(T - 9 * minute));
      assert.equal(open().notice('claude'), undefined);
    });
    const state = path.join(home, 'fixture');
    fs.mkdirSync(state, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, FAKE_STATE: state, NO_COLOR: '1',
      PATH: [path.join(__dirname, 'fakes', 'bin'), process.env.PATH].join(path.delimiter),
      CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex') };
    const node = args => spawnSync(process.execPath, args, { env, cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 60000 });
    for (const args of [['usage'], ['players', 'list']]) {
      scene('spar ' + args.join(' '), () => {
        save(fault(T - 9 * minute));
        const result = node([path.join(__dirname, '../bin/spar.js'), ...args]);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stderr, /claude \| claude \| .+ usage seven_day 54% used, resets .+, read \d+ min ago, Max/);
        assert.doesNotMatch(result.stderr, /99%/);
      });
    }
    if (process.platform !== 'win32') {
      scene('connector player list, local and remote', () => {
        save(fault(T - 9 * minute));
        const result = node(['-e', `
          const path = require('node:path');
          if (!require('./lib/hub/store').sqlite()) process.exit(77);
          const { openHub, addAccount, addProject } = require('./lib/hub/store');
          const { addRunTools, runScope, initialize } = require('./lib/hub/runs');
          const db = openHub(path.join(process.env.HOME, 'connector-hub'));
          initialize(db);
          const account = addAccount(db, 'test', 'Caller');
          const project = addProject(db, 'Fixture', '');
          db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
          (async () => {
            for (const options of [{ local: true }, { remote: true }]) {
              const tools = new Map();
              addRunTools(db, { id: account }, tools, options);
              const list = await tools.get('spar_list_players').run({ project });
              console.log(list.items.find(item => item.id === 'claude').usage);
            }
            process.exit(0);
          })().catch(error => { console.error(error); process.exit(1); });
        `]);
        if (result.status === 77) return;
        assert.equal(result.status, 0, result.stderr);
        const lines = result.stdout.trim().split('\n');
        assert.equal(lines.length, 2);
        for (const usage of lines) assert.match(usage, /^seven_day 54% used, resets .+, read \d+ min ago, /);
      });
    }
    assert.deepEqual(fails, []);
    ok('Claude usage shows the newest reading of each window and account, the same on every surface');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};
