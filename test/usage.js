'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fixture = require('./fixtures/player-usage.json');

module.exports = function testUsage(ok) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-usage-test-'));
  const file = path.join(home, '.spar', 'usage.json');
  const state = path.join(home, 'fixture');
  fs.mkdirSync(state);
  const env = { ...process.env, HOME: home, USERPROFILE: home, FAKE_STATE: state, NO_COLOR: '1',
    PATH: [path.join(__dirname, 'fakes', 'bin'), process.env.PATH].join(path.delimiter),
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex') };
  const run = (args, extra) => spawnSync(process.execPath, [path.join(__dirname, '../bin/spar.js'), ...args],
    { env: { ...env, ...extra }, cwd: state, encoding: 'utf8', timeout: 20000 });
  const script = (source, extra, args = []) => spawnSync(process.execPath, ['-e', source, '--', ...args],
    { env: { ...env, ...extra }, cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 20000 });
  const match = ['--auto', '--turns', '2', 'private task'];
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const claude = structuredClone(fixture.claude);
  claude.rate_limit_info.resetsAt = claude.rate_limit_info.unifiedWindows.seven_day.resetsAt = reset;
  // Exercise paid overage independently of the subscription cap.
  claude.rate_limit_info.unifiedWindows.seven_day.utilization = 0.79;
  claude.prompt = 'private task';
  const codex = structuredClone(fixture.codex);
  codex.payload.rate_limits.primary.resets_at = codex.payload.rate_limits.secondary.resets_at = reset;
  const message = /Claude's plan limit is used up until .+ and more turns would bill paid extra usage\. Say if you want to allow it\./;

  try {
    const { createUsage, observation, claudeAccount } = require('../lib/usage');
    // A fixed clock, and a computer whose zone (UTC-6) is newer than the table Node has (UTC-7).
    const { clockText, resetText } = require('../lib/reset-time');
    const now = Date.parse('2026-12-23T19:00:00Z'), later = now + 55 * 60000;
    const computer = { now, platform: 'darwin', env: { TZ: 'Etc/GMT+7' },
      run: (bin, args) => (assert.deepEqual([bin, args[0], args[1]], ['/bin/date', '-r', String(later / 1000)]),
        { status: 0, stdout: '2026 12 23 13 55\n' }) };
    assert.equal(resetText(later, computer), 'resets in 55 min, at 23 Dec 13:55');
    const offset = script(`
      const { clockText } = require('./lib/reset-time');
      console.log(clockText(${later}, { now: ${now}, platform: 'win32' }));
    `, { TZ: 'Etc/GMT+7' });
    assert.equal(offset.stdout.trim(), '23 Dec 12:55 (UTC-07:00)', offset.stderr);
    assert.match(clockText(later, { now, platform: 'linux', run: () => ({ status: 1, stdout: '' }) }), /\(UTC[+-]\d\d:\d\d\)$/);
    const balances = script(`
      Date.now = () => ${now};
      const budget = require('./lib/anthropic-budget');
      const until = new Date(${later}).toISOString();
      console.log(budget.balanceText(1, until));
      console.log(budget.balanceText(1, 'never'));
      require('./lib/api-keys').inventory = () => [{ alias: 'finch', left_usd: 1, until }];
      require('./lib/api-key-cli').list('anthropic', console.log);
    `, { TZ: 'UTC' });
    assert.equal(balances.status, 0, balances.stderr);
    assert.equal(balances.stdout.match(/left until 23 Dec 19:55.*expires in 55 min/g)?.length, 2, balances.stdout);
    assert.match(balances.stdout, /left until never$/m);
    // A reading that could not be saved still counts for the weekly stop of this match.
    const { withAccounts } = require('../lib/usage');
    for (const [name, signIn] of [['signed-in', fixture.signIn], ['unknown-sign-in', undefined]]) withAccounts(() => {
      const held = path.join(home, name);
      fs.mkdirSync(path.join(held, '.spar', 'usage.json.lock'), { recursive: true, mode: 0o700 });
      claudeAccount('claude', signIn);
      const full = structuredClone(claude);
      full.rate_limit_info.unifiedWindows.seven_day.utilization = 0.91;
      const usage = createUsage({ home: held });
      assert.throws(() => usage.observe('claude', full), /still held/);
      assert.equal(usage.limit('claude')?.code, 'weekly_cap', name);
    });
    // The same when the file could not even be read for a moment, and an older, emptier reading is in it.
    withAccounts(() => {
      const held = path.join(home, 'unreadable-once');
      claudeAccount('claude', fixture.signIn);
      const usage = createUsage({ home: held });
      const reading = used => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
        unifiedWindows: { seven_day: { utilization: used, resetsAt: reset } } } });
      usage.observe('claude', reading(0.10));
      const original = fs.openSync;
      fs.openSync = (target, ...rest) => {
        if (String(target).endsWith('usage.json')) throw Object.assign(new Error('input/output error'), { code: 'EIO' });
        return original(target, ...rest);
      };
      try { assert.throws(() => usage.observe('claude', reading(0.91))); }
      finally { fs.openSync = original; }
      assert.equal(usage.limit('claude')?.code, 'weekly_cap');
    });
    const week = (utilization, resetsAt = reset) => ({ type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', unifiedWindows: { seven_day: { utilization, resetsAt } } } });
    const finch = { ...fixture.signIn, orgId: 'finch' };
    const holding = (held, write) => {
      const lock = path.join(held, '.spar', 'usage.json.lock');
      fs.mkdirSync(lock, { recursive: true, mode: 0o700 });
      try { assert.throws(write, /still held/); } finally { fs.rmSync(lock, { recursive: true, force: true }); }
    };
    // Another profile's lost reading neither lifts nor causes the stop of a player with an unknown sign-in.
    for (const [name, pondSignIn, pondUsed, lakeSignIn, lakeUsed, code] of [
      ['other-account', fixture.signIn, 0.95, finch, 0.10, 'weekly_cap'],
      ['no-account', undefined, 0.10, undefined, 0.91, undefined],
    ]) withAccounts(() => {
      const held = path.join(home, name);
      const usage = createUsage({ home: held });
      claudeAccount('claude@pond', pondSignIn);
      usage.observe('claude@pond', week(pondUsed));
      claudeAccount('claude@lake', lakeSignIn);
      holding(held, () => usage.observe('claude@lake', week(lakeUsed)));
      claudeAccount('claude@pond');
      assert.equal(usage.limit('claude@pond')?.code, code, name);
    });
    // A lost reading hints at a cap only until its reset, and a newer good reading wins over it.
    for (const [name, signIn] of [['hint-signed-in', fixture.signIn], ['hint-unknown', undefined]]) withAccounts(() => {
      const held = path.join(home, name);
      let clock = Date.now();
      const usage = createUsage({ home: held, now: () => clock });
      claudeAccount('claude', signIn);
      holding(held, () => usage.observe('claude', week(0.91)));
      assert.equal(usage.hasWeeklyCap(), true, name);
      clock += 60000;
      usage.observe('claude', week(0.10));
      assert.equal(usage.hasWeeklyCap(), false, name + ': newer');
      holding(held, () => usage.observe('claude', week(0.91)));
      clock = reset * 1000 + 1000;
      assert.equal(usage.hasWeeklyCap(), false, name + ': reset');
    });
    // A weekly-cap file that is busy for a moment, as on Windows, never turns the owner's lower cap into 80.
    const { weeklyCap, setWeeklyCap } = require('../lib/weekly-cap');
    const capHome = path.join(home, 'busy-cap');
    setWeeklyCap(capHome, 50);
    const readFile = fs.readFileSync;
    let busy = 1;
    fs.readFileSync = (target, ...rest) => {
      if (String(target).endsWith('weekly-cap') && busy-- > 0) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      return readFile(target, ...rest);
    };
    try {
      assert.equal(weeklyCap(capHome), 50);
      busy = Infinity;
      assert.throws(() => weeklyCap(capHome), { code: 'EBUSY' });
    } finally { fs.readFileSync = readFile; }
    try {
      const linkedHome = path.join(home, 'linked-cap');
      fs.mkdirSync(path.join(linkedHome, '.spar'), { recursive: true, mode: 0o700 });
      const link = path.join(linkedHome, '.spar', 'weekly-cap');
      fs.symlinkSync(path.join(linkedHome, '.spar', 'missing-target'), link);
      assert.throws(() => weeklyCap(linkedHome), { code: 'ENOENT', weeklyCap: true });
      fs.unlinkSync(link);
      assert.equal(weeklyCap(linkedHome), 80);
    } catch (error) { if (error.code !== 'EPERM') throw error; }
    // Any other read error stops Claude too, with a plain refusal and no raw error.
    withAccounts(() => {
      claudeAccount('claude', fixture.signIn);
      const usage = createUsage({ home: capHome });
      usage.observe('claude', { type: 'rate_limit_event',
        rate_limit_info: { status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.10, resetsAt: reset } } } });
      for (const code of ['EACCES', 'EIO']) {
        fs.readFileSync = (target, ...rest) => {
          if (String(target).endsWith('weekly-cap')) throw Object.assign(new Error('refused'), { code });
          return readFile(target, ...rest);
        };
        try {
          assert.throws(() => weeklyCap(capHome), { code });
          assert.equal(usage.limit('claude')?.code, 'weekly_cap', code);
          assert.match(usage.refusal('claude'), /cannot read ~\/\.spar\/weekly-cap/);
          assert.match(createUsage({ home: path.join(home, 'never-read') }).refusal('claude'), /cannot read ~\/\.spar\/weekly-cap/, 'no reading yet');
          assert.equal(usage.hasWeeklyCap(), true, code);
          assert.equal(usage.limit('codex'), undefined);
        } finally { fs.readFileSync = readFile; }
      }
    });
    const fixed = createUsage({ home, memoryOnly: true, now: () => now });
    fixed.observe('codex', { type: 'token_count', rate_limits: { primary: { used_percent: 95, window_minutes: 300, resets_at: later / 1000 } } });
    assert.match(fixed.describe('codex'), /95% used, resets in 55 min, at /);
    assert.match(fixed.notice('codex'), /resets in 55 min/);
    ok('a reset shows how long it is until then, and a clock time from the computer or with its UTC offset');

    // Only a current window saved for the signed-in account is handed to a model check.
    require('../lib/usage').withAccounts(() => {
      const usage = createUsage({ home, memoryOnly: true, now: () => now });
      const event = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: later / 1000 } };
      usage.observe('claude', event);
      assert.equal(usage.verified('claude'), undefined);
      claudeAccount('claude', { ...fixture.signIn, orgId: 'finch' });
      usage.observe('claude', event);
      assert.equal(usage.verified('claude').rateLimitType, 'five_hour');
      claudeAccount('claude', { ...fixture.signIn, orgId: 'lake' });
      assert.equal(usage.verified('claude'), undefined);
    });
    // An allowed with no window type keeps the block of a wrong type.
    require('../lib/usage').withAccounts(() => {
      const usage = createUsage({ home: path.join(home, 'wrong-type'), now: () => now });
      claudeAccount('claude', { ...fixture.signIn, orgId: 'finch' });
      const send = info => usage.observe('claude', { type: 'rate_limit_event',
        rate_limit_info: { resetsAt: later / 1000, ...info } });
      send({ status: 'rejected', overageStatus: 'allowed', rateLimitType: 'x private-marker' });
      send({ status: 'allowed' });
      assert.match(usage.refusal('claude') ?? '', message);
      assert.doesNotMatch(usage.refusal('claude') + usage.describe('claude'), /private-marker|\?/);
    });
    // A wrong type of window has no name to show.
    for (const rateLimitType of ['x private-marker', 7]) {
      const read = observation('claude', { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType,
        unifiedWindows: { five_hour: { utilization: 1, resetsAt: later / 1000 } } } });
      assert.equal(read.rateLimitType, null);
      assert.deepEqual(read.windows, [{ name: 'five_hour', used: 100, reset: later / 1000 }]);
    }
    // A made-up window name from the CLI or the saved file is never shown.
    for (const id of ['claude', 'codex']) {
      const named = path.join(home, 'named-' + id);
      const usage = createUsage({ home: named, now: () => now });
      usage.observe(id, id === 'codex'
        ? { type: 'token_count', rate_limits: { primary: { used_percent: 95, window_minutes: 300, resets_at: later / 1000 } } }
        : { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
          unifiedWindows: { 'x private-marker': { utilization: 0.95, resetsAt: later / 1000 } } } });
      assert.match(usage.describe(id), id === 'codex' ? /^primary \(300 min\) 95% used/ : /^window not reported 95% used/);
      const saved = path.join(named, '.spar', 'usage.json');
      assert.doesNotMatch(fs.readFileSync(saved, 'utf8'), /private-marker/);
      fs.writeFileSync(saved, fs.readFileSync(saved, 'utf8').replace(/"name":"[^"]+"/g, '"name":"x private-marker"'));
      assert.match(usage.describe(id), /^window not reported 95% used/);
      assert.match(usage.notice(id), /usage: window not reported 95% used/);
      fs.writeFileSync(saved, fs.readFileSync(saved, 'utf8').replaceAll('"name":"x private-marker",', ''));
      assert.match(usage.notice(id), /usage: window not reported 95% used/);
    }
    const odd = path.join(home, 'odd');
    fs.mkdirSync(path.join(odd, '.spar'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(odd, '.spar', 'usage.json'), JSON.stringify({ claude: { verified: { observedAt: now,
      windows: [{ name: 'seven_day', used: 99, reset: 1e13 }] } } }), { mode: 0o600 });
    assert.match(createUsage({ home: odd, now: () => now }).weekly('claude'), /Reset time unknown\.$/);
    ok('a saved window is used only for its own current account, and an unusable reset reads as unknown');

    const allowed = { type: 'rate_limit_event', rate_limit_info: {
      status: 'allowed', rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 1.05 } }
    } };
    const observed = Date.now();
    {
      const a = { ...fixture.signIn, orgId: 'A' };
      const b = { loggedIn: true, authMethod: 'oauth', accountId: 'B' };
      const email = { ...a, orgId: undefined, email: 'new@example.com' };
      const api = { ...a, authMethod: 'api_key' };
      let time = 1700000000000;
      function step(status, windows, id = 'claude') {
        const result = script(`
          const { createUsage, claudeAccount } = require('./lib/usage');
          const { status, windows, id, time } = JSON.parse(process.argv[1]);
          claudeAccount(id, status);
          const store = createUsage({ now: () => time });
          if (windows) store.observe(id, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
            unifiedWindows: Object.fromEntries(Object.entries(windows).map(([name, used]) =>
              [name, { utilization: used / 100, resetsAt: name === 'seven_day' ? 1700000100 : 1700000050 }])) } });
          const reading = store.applicable(id);
          console.log(JSON.stringify(reading ? Object.fromEntries(reading.windows.map(w => [w.name, w.used])) : null));
        `, {}, [JSON.stringify({ status, windows, id, time: ++time })]);
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
      }
      const same = { ...a, orgId: 'shared' };
      step(same, { seven_day: 85 }, 'claude@a');
      step(same, { seven_day: 20 }, 'claude@b');
      step(same, { five_hour: 10 }, 'claude@a');
      const shared = step(same, undefined, 'claude@b');
      const event = (name, used, resetsAt) => ({ type: 'rate_limit_event', rate_limit_info: {
        status: 'allowed', unifiedWindows: { [name]: { utilization: used / 100, resetsAt } }
      } });
      const local = createUsage({ home, memoryOnly: true, now: () => time });
      local.observe('claude@local', event('five_hour', 10, 1700000050));
      step(same, { seven_day: 85 }, 'claude@local');
      step(b, { five_hour: 10 }, 'claude@late');
      time -= 10;
      step(b, { seven_day: 85 }, 'claude@late');
      assert.deepEqual({
        shared, own: step(undefined, undefined, 'claude@a'),
        other: step(undefined, undefined, 'claude@b'),
        local: local.applicable('claude@local').windows.find(w => w.name === 'seven_day')?.used,
        late: step(undefined, undefined, 'claude@late')
      }, {
        shared: { seven_day: 20, five_hour: 10 },
        own: { seven_day: 85, five_hour: 10 }, other: { seven_day: 85, five_hour: 10 },
        local: 85, late: { seven_day: 85, five_hour: 10 }
      });
      fs.unlinkSync(file);
      ok('Claude keeps profile history, reads disk alongside memory and accepts late partial events');

      const profiles = createUsage({ home, memoryOnly: true, now: () => time });
      claudeAccount('claude@a', same);
      claudeAccount('claude@b', same);
      profiles.observe('claude@a', { type: 'rate_limit_event', rate_limit_info: { isUsingOverage: true } }, time - 1);
      profiles.observe('claude@b', event('five_hour', 10, 1700000050));
      const report = profiles.report('claude@a');
      assert.match(report.usage, /five_hour 10% used.*on paid overage/);
      assert.doesNotMatch(profiles.report('claude@b').usage, /on paid overage/);
      assert.equal(report.read_at, new Date(time - 1).toISOString());
      ok('Claude profiles share quota windows but report their own paid overage and event time');

      function permutations(events) {
        if (!events.length) return [[]];
        return events.flatMap(e => permutations(events.filter(item => item !== e)).map(rest => [e, ...rest]));
      }
      const weekly = (used, offset) => event('seven_day', used, offset == null ? null : 1700000100 + offset);
      const events = [weekly(95, 0), weekly(85, 300), weekly(20, 600), weekly(40), event('five_hour', 10, 1700000050)];
      // The 85% is the newest weekly reading, whichever is saved first.
      const seenAt = item => time - [1, 0, 2, 3, 4][events.indexOf(item)];
      for (const order of permutations(events)) {
        const store = createUsage({ home, memoryOnly: true, now: () => time });
        for (const item of order) store.observe('claude', item, seenAt(item));
        const reading = store.applicable('claude');
        assert.deepEqual(reading.windows, [
          { name: 'five_hour', used: 10, reset: 1700000050, at: seenAt(events[4]) },
          { name: 'seven_day', used: 85, reset: 1700000400, at: seenAt(events[1]) }
        ]);
        store.observe('claude', order[0], seenAt(order[0]));
        assert.deepEqual(store.applicable('claude'), reading);
      }
      const cycle = createUsage({ home, memoryOnly: true, now: () => time });
      cycle.observe('claude', weekly(85, 0));
      assert.match(cycle.weekly('claude'), /85%/);
      time++;
      cycle.observe('claude', weekly(10, 604800));
      assert.equal(cycle.weekly('claude'), undefined);
      assert.equal(cycle.applicable('claude').windows[0].used, 10);
      time++;
      cycle.observe('claude', weekly(20));
      assert.deepEqual(cycle.applicable('claude').windows, [{ name: 'seven_day', used: 20, reset: null, at: time }]);
      ok('Claude window merges are independent of order and duplicates and honor real resets');
      time = 1700000000000;
      const memory = createUsage({ home, memoryOnly: true });
      claudeAccount('claude@unknown', b);
      memory.observe('claude@unknown', { type: 'rate_limit_event', rate_limit_info: { isUsingOverage: true } });
      assert.match(memory.refusal('claude@unknown') ?? '', /plan limit is used up/, 'spar cannot read the plan, so the block counts');
      assert.match(memory.describe('claude@unknown'), /on paid overage/);
      memory.observe('claude@unknown', allowed, Date.now() + 1);
      assert.doesNotMatch(memory.describe('claude@unknown'), /on paid overage/);
      step(api, { seven_day: 99 }, 'claude@api');
      assert.equal(step(undefined, undefined, 'claude@api'), null);
      step(a, { seven_day: 85 });
      const verified = JSON.parse(fs.readFileSync(file)).claude.verified;
      step(undefined, { five_hour: 60 });
      assert.deepEqual(step({}), { seven_day: 85, five_hour: 60 });
      step(email, { seven_day: 40 });
      assert.deepEqual(step({ loggedIn: false }), { seven_day: 85, five_hour: 60 });
      assert.equal(step(api, { seven_day: 99 }), null);
      assert.deepEqual(JSON.parse(fs.readFileSync(file)).claude.verified, verified);
      assert.deepEqual(step(a, { five_hour: 20 }, 'claude@work'), { seven_day: 85, five_hour: 20 });
      assert.deepEqual(step(a), { seven_day: 85, five_hour: 20 });
      assert.deepEqual(step(email), { seven_day: 85, five_hour: 60 });
      assert.equal(step(b), null);
      assert.deepEqual(step(b, { seven_day: 10 }), { seven_day: 10 });
      assert.deepEqual(step(a), { seven_day: 85, five_hour: 20 });
      assert.deepEqual(step(email), { seven_day: 40, five_hour: 60 });
      time = 1700000050000;
      assert.deepEqual(step(undefined), { seven_day: 40 });
      assert.deepEqual(step(a), { seven_day: 85 });
      time = 1700000100000;
      assert.equal(step(undefined), null);
      assert.equal(step(a), null);
      time = 1700000000000;
      fs.writeFileSync(file, fs.readFileSync(path.join(__dirname, 'fixtures/usage-main.json')));
      assert.deepEqual(step(a, undefined, 'claude@other'), { seven_day: 85 });
      assert.deepEqual(step(undefined, undefined, 'claude@work'), { five_hour: 75 });
      assert.equal(step(b, undefined, 'claude@work'), null);
      step(undefined, { five_hour: 60 });
      assert.deepEqual(step(a), { seven_day: 85 });
      fs.unlinkSync(file);
      ok('Claude keeps verified and inconclusive usage separate across processes and upgrades');
    }
    {
      // Two subscriptions on one profile: 'claude' signs in as A, then B, then A again. Whatever order the
      // readings arrive in, each account keeps its own windows, paid state, blocks and read time.
      const { withAccounts, metadata } = require('../lib/usage');
      const at = 1700000000000, end = at / 1000 + 86400;
      const who = org => org && { ...fixture.signIn, orgId: org };
      const reading = (name, used, paid = false) => ({ type: 'rate_limit_event', rate_limit_info: {
        status: paid ? 'rejected' : 'allowed', rateLimitType: name, isUsingOverage: paid, resetsAt: end,
        unifiedWindows: { [name]: { utilization: used / 100, resetsAt: end } } } });
      const fails = [];
      for (const memoryOnly of [false, true]) {
        const as = (org, work) => withAccounts(() => { claudeAccount('claude', who(org)); return work(); });
        const fresh = (options = {}) => {
          fs.rmSync(file, { force: true });
          return createUsage({ home, memoryOnly, now: () => at, ...options });
        };
        const scene = (label, work) => { try { work(); } catch (error) { fails.push(`${memoryOnly ? 'memory' : 'disk'} ${label}: ${error.message}`); } };
        scene('an older reading of A does not replace B', () => {
          const store = fresh();
          as('B', () => store.observe('claude', reading('seven_day', 20), at - 1000));
          as('A', () => store.observe('claude', reading('seven_day', 90), at - 2000));
          assert.deepEqual(as(undefined, () => store.applicable('claude').windows.map(w => w.used)), [20]);
          assert.equal(as(undefined, () => store.weekly('claude')), undefined);
          assert.match(as('A', () => store.weekly('claude')), /90%/);
          assert.equal(as('B', () => store.weekly('claude')), undefined);
          assert.equal(store.hasWeeklyCap(), true, 'the capped account may sign in again');
        });
        scene('a newer reading of A replaces B with all that is known of A', () => {
          const store = fresh();
          as('A', () => store.observe('claude', reading('seven_day', 85), at - 3000));
          as('B', () => store.observe('claude', reading('seven_day', 20), at - 2000));
          assert.equal(store.hasWeeklyCap(), true);
          as('A', () => store.observe('claude', reading('five_hour', 10), at - 1000));
          assert.deepEqual(as(undefined, () => store.applicable('claude').windows.map(w => [w.name, w.used])), [['five_hour', 10], ['seven_day', 85]]);
        });
        scene('paid state, time and rank stay with their account', () => {
          for (const order of [['A', 'B'], ['B', 'A']]) {
            const store = fresh();
            const events = { A: ['five_hour', 100, true, at - 60000], B: ['seven_day', 20, false, at - 120000] };
            for (const org of order) as(org, () => store.observe('claude', reading(...events[org]), events[org][3]));
            const a = as('A', () => store.report('claude')), b = as('B', () => store.report('claude'));
            assert.match(a.usage, /^five_hour 100% used.*on paid overage, read 1 min ago, Max$/);
            assert.match(b.usage, /^seven_day 20% used[^%]*, read 2 min ago, Max$/);
            assert.doesNotMatch(b.usage, /on paid overage/);
            assert.deepEqual([as('A', () => store.overage('claude')), as('B', () => store.overage('claude'))], [true, false]);
            assert.match(as('A', () => store.refusal('claude')) ?? '', /plan limit is used up/, order.join());
            assert.equal(as('B', () => store.refusal('claude')), undefined);
            assert.deepEqual(as('B', () => store.rank(['codex', 'claude'])), ['claude', 'codex']);
            const other = as('C', () => store.report('claude'));
            assert.deepEqual([other.usage, other.read_at], ['unknown', null], 'nothing is known of a third account');
            assert.equal(as('B', () => store.notice('claude')), undefined);
            assert.equal(as('C', () => require('../lib/plan').usageFor(store, 'claude', undefined, at).used), null);
          }
        });
        scene('a good reading of B does not clear the block of A', () => {
          const store = fresh();
          as('A', () => store.observe('claude', reading('seven_day', 70, true), at - 3000));
          as('B', () => store.observe('claude', reading('seven_day', 20), at - 2000));
          assert.match(as('A', () => store.refusal('claude')) ?? '', /plan limit is used up/);
          assert.equal(as('B', () => store.refusal('claude')), undefined);
          as('A', () => store.observe('claude', reading('seven_day', 5), at - 1000));
          assert.equal(as('A', () => store.refusal('claude')), undefined, 'its own good reading does');
        });
        scene('a paid event of B that is saved after a newer event of A still stops B', () => {
          const store = fresh();
          as('A', () => store.observe('claude', reading('seven_day', 20), at - 1000));
          as('B', () => store.observe('claude', reading('five_hour', 100, true), at - 2000));
          assert.match(store.stopped ?? '', /plan limit is used up/);
          assert.match(as('B', () => store.refusal('claude')) ?? '', /plan limit is used up/);
          assert.equal(as('A', () => store.refusal('claude')), undefined);
        });
        scene('a first paid event on one profile counts beside a newer event of the same account on another', () => {
          const store = fresh();
          const both = work => withAccounts(() => { for (const id of ['claude', 'claude@lake']) claudeAccount(id, who('A')); return work(); });
          both(() => store.observe('claude@lake', reading('five_hour', 20), at - 1000));
          both(() => store.observe('claude', reading('five_hour', 100, true), at - 2000));
          assert.match(store.stopped ?? '', /plan limit is used up/);
          assert.match(both(() => store.refusal('claude')) ?? '', /plan limit is used up/);
        });
      }
      const a = 'a'.repeat(64), b = 'b'.repeat(64);
      const line = (accountId, used, observedAt) => ({ observedAt, read_at: new Date(observedAt).toISOString(), status: 'allowed', rateLimitType: 'seven_day',
        windows: [{ name: 'seven_day', used, reset: end }], reset: end, paid: false, blocks: false, account: 'Max', accountId });
      // A file where an earlier spar let the older reading of A win.
      fs.writeFileSync(file, JSON.stringify({ claude: { latest: line(b, 85, at - 1000), verified: line(a, 20, at - 2000), unverified: null,
        blocks: { seven_day: { reset: end, read_at: new Date(at - 1000).toISOString(), account: 'Max', accountId: b } } },
      claudeAccounts: { [a]: line(a, 20, at - 2000), [b]: line(b, 85, at - 1000) } }), { mode: 0o600 });
      const upgraded = createUsage({ home, now: () => at });
      claudeAccount('claude');
      if (!/85%/.test(upgraded.weekly('claude') ?? '')) fails.push('an earlier file keeps the older account');
      fs.unlinkSync(file);
      assert.deepEqual(fails, []);
      assert.equal(metadata(line(a, 1, at), at).account, 'Max');
      ok('two Claude subscriptions on one profile never mix windows, paid state, blocks or read times, in any order');
    }
    {
      const meters = createUsage({ home, now: () => observed });
      const id = 'claude@lake';
      claudeAccount(id, fixture.signIn);
      const old = observed - 11 * 3600000;
      meters.observe(id, claude, old);
      assert.match(meters.describe(id), /read 11 h ago, Max, may be out of date/);
      // The reading is old, but the plan limit it reports is used up until its reset.
      assert.deepEqual(meters.rank([id, 'gemini']), ['gemini']);
      assert.match(meters.refusal(id), /claude@lake's plan limit is used up/);
      assert.equal(meters.overage(id), true);
      assert.match(meters.stopped, /claude@lake's plan limit is used up/);
      const plan = require('../lib/plan');
      assert.equal(plan.usageFor(meters, id, undefined, observed).used, null);
      meters.observe(id, claude, observed - 7200000);
      assert.deepEqual(meters.rank([id, 'gemini']), ['gemini']);
      assert.match(meters.refusal(id), /claude@lake's plan limit is used up/);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'))[id];
      for (const status of [{ ...fixture.signIn, orgId: 'green-pine' }, undefined]) {
        claudeAccount(id, status);
        // Another account is free. Without a readable sign-in it may be the same one.
        assert.deepEqual(meters.rank([id, 'gemini']), status ? [id, 'gemini'] : ['gemini']);
        assert.equal(Boolean(meters.refusal(id)), !status);
        assert.equal(meters.overage(id), !status, 'spar never picks a player that a used-up plan limit may apply to');
        assert.equal(plan.usageFor(meters, id, undefined, observed).used, null);
      }
      claudeAccount(id, fixture.signIn);
      delete saved.latest.account;
      delete saved.latest.read_at;
      fs.writeFileSync(file, JSON.stringify({ [id]: { latest: saved.latest, blocks: { seven_day: { reset } } } }));
      assert.match(meters.describe(id), /account unknown/);
      // This block names no account, so it can be the one that is signed in.
      assert.deepEqual(meters.rank([id, 'gemini']), ['gemini']);
      assert.match(meters.refusal(id) ?? '', /plan limit is used up/);
      fs.unlinkSync(file);
      ok('usage shows age and account and only fresh matching limits affect picks');
    }
    const stale = createUsage({ home, memoryOnly: true });
    stale.observe('claude', allowed, observed);
    stale.observe('claude', claude, observed - 1);
    assert.equal(stale.stopped, undefined);
    assert.equal(observation('claude', allowed).windows[0]?.used, 105);
    ok('older observations cannot stop play and Claude utilization can exceed 100%');

    const warning = structuredClone(claude);
    Object.assign(warning.rate_limit_info, { status: 'rejected', isUsingOverage: false, overageStatus: 'allowed_warning' });
    let clock = observed;
    for (const memoryOnly of [true, false]) {
      const store = createUsage({ home, memoryOnly, now: () => clock });
      const id = memoryOnly ? 'claude@memory' : 'claude@disk';
      claudeAccount(id, fixture.signIn);
      store.observe(id, warning, observed);
      store.observe(id, allowed, observed + 1);
      const reader = memoryOnly ? store : createUsage({ home, now: () => clock });
      assert.match(reader.refusal(id), /more turns would bill paid extra usage/);
      clock = reset * 1000;
      assert.equal(reader.refusal(id), undefined);
      clock = observed;
      store.observe(id, { ...allowed, rate_limit_info: { ...allowed.rate_limit_info, rateLimitType: 'seven_day' } }, observed + 2);
      assert.equal(reader.refusal(id), undefined);
    }
    fs.writeFileSync(file, JSON.stringify({ claude: { latest: { observedAt: observed } } }), { mode: 0o600 });
    assert.equal(createUsage({ home }).notice('claude'), undefined);
    fs.unlinkSync(file);
    ok('Claude blocks survive other windows and clear on reset or same-window recovery');

    let result = script(`
      const assert = require('node:assert/strict');
      const { AGENTS } = require('./lib/agents');
      const left = { ...AGENTS.claude, async play({ usage }) {
        usage.observe('claude', JSON.parse(process.env.FAKE_CLAUDE_USAGE));
        throw new Error('Turn failed after reporting usage');
      } };
      const history = { turns: [], players: [{}, {}] };
      require('./lib/match').play({ task: 'Fixture', leftAgent: left, rightAgent: AGENTS.codex, models: {},
        efforts: {}, noHistory: true, history, persistHistory() {} }).then(() => {
        assert.equal(history.outcome.ended_reason, 'error');
      }).catch(error => { console.error(error); process.exitCode = 1; });
    `, { FAKE_CLAUDE_USAGE: JSON.stringify(claude) });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Turn failed after reporting usage[^\n]*\n[^\n]*more turns would bill paid extra usage/);
    ok('a failed match turn prints its error before the usage warning and keeps the error outcome');

    // It named no account, and these matches do not check the sign-in, so its block would stop the next one.
    fs.rmSync(file);
    {
      const own = fs.mkdtempSync(path.join(__dirname, '.home-usage-'));
      const repo = path.join(home, 'spec-stop');
      fs.mkdirSync(repo);
      const git = (...args) => spawnSync('git', args, { cwd: repo, env: { ...env, GIT_AUTHOR_NAME: 'Blue Lake', GIT_AUTHOR_EMAIL: 'blue@example.invalid',
        GIT_COMMITTER_NAME: 'Blue Lake', GIT_COMMITTER_EMAIL: 'blue@example.invalid' }, encoding: 'utf8' });
      assert.equal(git('init', '-q').status, 0);
      fs.writeFileSync(path.join(repo, 'README.md'), 'Blue Lake Supply\n');
      assert.equal(git('add', '.').status, 0);
      assert.equal(git('commit', '-q', '-m', 'start').status, 0);
      try {
      result = script(`
        const fs = require('node:fs');
        const assert = require('node:assert/strict');
        process.chdir(process.env.FAKE_REPO);
        const { AGENTS } = require('./lib/agents');
        let calls = 0;
        const play = who => async ({ usage }) => {
          calls++;
          fs.appendFileSync('notes.txt', who + ' ' + calls + '\\n');
          // The fourth turn is the third review that still has a BLOCKING finding, and it hits the limit.
          if (calls === 4) usage.observe('claude', JSON.parse(process.env.FAKE_CLAUDE_USAGE));
          return { text: calls === 1 ? '- added notes.txt' : 'BLOCKING: the notes file is wrong\\nVERDICT: REVISE', session: null };
        };
        const left = { ...AGENTS.codex, play: play('left') };
        const right = { ...AGENTS.claude, play: play('right') };
        const history = { turns: [], players: [{}, {}], git: {} };
        require('./lib/match').play({ task: 'Fixture', leftAgent: left, rightAgent: right, models: {}, efforts: {},
          code: true, cwd: process.env.FAKE_REPO, noHistory: true, noAnim: true, history, persistHistory() {} }).then(res => {
          assert.equal(res.ended, 'spec');
        }).catch(error => { console.error(error); process.exitCode = 1; });
      `, { FAKE_CLAUDE_USAGE: JSON.stringify(claude), FAKE_REPO: repo, HOME: own, USERPROFILE: own });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, message);
      ok('a spec stop in the same turn as a usage stop still shows the usage message');
      } finally {
        fs.rmSync(own, { recursive: true, force: true });
      }
    }

    result = script(`
      const assert = require('node:assert/strict');
      require('./lib/codex-telemetry').codexTelemetry = async () => { throw new Error('Telemetry close failed'); };
      const { runCli } = require('./lib/run');
      assert.rejects(runCli('codex', ['--version'], { playerId: 'codex', resume: 'thread-fixture' }),
        { message: 'Telemetry close failed' }).then(() => console.log('rejected'))
        .catch(error => { console.error(error); process.exitCode = 1; });
    `);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'rejected');
    ok('a close-time telemetry rejection settles the CLI turn promise');

    if (process.platform === 'darwin') {
      assert.equal(spawnSync('git', ['init', '-q', state], { env }).status, 0);
      result = script(`
        const os = require('node:os');
        const home = os.homedir();
        process.chdir(process.env.FAKE_STATE);
        // Exercise the usage guard after the separate environment-based config preflight.
        for (const key of ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME']) delete process.env[key];
        os.homedir = () => home;
        process.argv.splice(1, 0, require.resolve('./bin/spar'));
        require('./bin/spar');
      `, {}, ['--no-history', '--code', ...match]);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /spar usage settings are in this repo or a temp folder/);
      assert.equal(fs.existsSync(path.join(state, 'args.log')), false);
      fs.rmSync(path.join(state, '.git'), { recursive: true, force: true });
      ok('code matches refuse usage settings in an agent-writable location');
    }

    {
      // What a used-up plan limit does beyond one profile, one clock and one sign-in check.
      const real = Date.now(), hour = 3600000, end = Math.floor(real / 1000) + 5 * 86400;
      const max = fixture.signIn, team = { ...max, subscriptionType: 'team' }, other = { ...max, orgId: 'green-pine' };
      const noPlan = { loggedIn: true, authMethod: 'claude.ai', orgId: max.orgId };
      const [lake, pond] = ['claude@lake', 'claude@pond'];
      const paid = (at = end) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day',
        isUsingOverage: true, ...(at && { resetsAt: at }) } });
      const good = (windows, name = 'five_hour', until = end) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: name,
        resetsAt: end, unifiedWindows: Object.fromEntries(Object.entries(windows).map(([key, used]) => [key, { utilization: used / 100, resetsAt: until }])) } });
      const spentFile = path.join(home, '.spar', 'overage.json');
      const used = /plan limit is used up/;
      const fails = [];
      const scene = (label, work) => {
        for (const memoryOnly of [false, true]) {
          for (const name of [file, spentFile]) fs.rmSync(name, { force: true });
          claudeAccount(lake, max);
          claudeAccount(pond, max);
          const open = (time = real) => createUsage({ home, memoryOnly, now: () => time });
          try { work(open); } catch (error) { fails.push(`${memoryOnly ? 'memory' : 'disk'} ${label}: ${error.message}`); }
        }
      };
      scene('a live paid event stops the player when the clock is past its reset', open => {
        const time = (end + 60) * 1000;
        const store = open(time);
        store.observe(lake, paid());
        assert.match(store.stopped ?? '', used);
        assert.match(open(time).refusal(lake) ?? '', used);
      });
      scene('past the reset, the next allowed turn still holds its budget', open => {
        const time = (end + 60) * 1000;
        const store = open(time);
        store.allowOverage(lake, true, 1e9);
        store.observe(lake, paid());
        const next = open(time);
        assert.deepEqual(next.paidTurn(lake).args, ['--max-budget-usd', '1.00']);
        assert.match(next.refusal(lake) ?? '', /\$1\.00 set aside/);
      });
      scene('a live paid event stops the player beside a newer reading of another process', open => {
        open(real + 2000).observe(lake, good({ seven_day: 20 }, 'seven_day'));
        const store = open();
        if (!fs.existsSync(file)) store.observe(lake, good({ seven_day: 20 }, 'seven_day'), real + 2000);
        store.observe(lake, paid());
        assert.match(store.stopped ?? '', used);
      });
      scene('a live paid event stops an allowed player whose amount is used, whatever the clock says', open => {
        open().allowOverage(lake, true, 1e7);
        fs.writeFileSync(spentFile, JSON.stringify({ [lake]: { limit: 1e7, spent: 1e7, holds: {} } }), { mode: 0o600 });
        const store = open((end + 60) * 1000);
        store.observe(lake, paid());
        assert.match(store.stopped ?? '', /you allowed is used/);
        assert.match(open((end + 60) * 1000).refusal(lake) ?? '', /you allowed is used/);
      });
      scene('a failed read before merging still checks the allowed amount', open => {
        const store = open(), original = fs.openSync;
        store.allowOverage(lake, true, 1e7);
        fs.writeFileSync(spentFile, JSON.stringify({ [lake]: { limit: 1e7, spent: 1e7, holds: {} } }), { mode: 0o600 });
        fs.openSync = (name, ...args) => {
          if (name !== file) return original(name, ...args);
          fs.openSync = original;
          throw new Error('disk trouble');
        };
        try { assert.throws(() => store.observe(lake, paid()), /disk trouble/); } finally { fs.openSync = original; }
        assert.match(store.stopped ?? '', /you allowed is used/);
      });
      scene('a live paid event stops the player also when it cannot be saved', open => {
        const store = open(), rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (String(to) === file) throw new Error('disk trouble');
          return rename(from, to);
        };
        try { assert.throws(() => store.observe(lake, paid()), /disk trouble/); } finally { fs.renameSync = rename; }
        assert.match(store.stopped ?? '', used);
      });
      scene('an unreadable sign-in does not hide a block', open => {
        const store = open();
        store.observe(lake, paid());
        for (const status of [undefined, { loggedIn: true }, noPlan]) {
          claudeAccount(lake, status);
          assert.match(store.refusal(lake) ?? '', used, JSON.stringify(status));
          assert.equal(store.limit(lake).code, 'paid_overage');
          assert.deepEqual(store.rank([lake, 'codex']), ['codex']);
        }
        for (const status of [other, team, { ...max, authMethod: 'api_key' }]) {
          claudeAccount(lake, status);
          assert.equal(store.refusal(lake), undefined, JSON.stringify(status));
        }
      });
      scene('a block without a reset time that was read by a fast clock counts from now', open => {
        open(real + 5 * hour).observe(lake, paid(null));
        assert.match(open().refusal(lake) ?? '', /reset time unknown/);
        assert.match(open(real + hour).refusal(lake) ?? '', /reset time unknown/);
        assert.equal(open(real + 3 * hour).refusal(lake), undefined, 'and for 2 hours, not again and again');
        open(real + 9 * hour).observe(lake, paid(null));
        const store = open();
        store.observe(lake, good({ seven_day: 5 }, 'seven_day'), real - 5);
        assert.equal(store.refusal(lake), undefined, 'a good reading clears it at once');
        // A file of an earlier spar has the block only in its latest reading.
        const accountId = require('node:crypto').createHash('sha256').update(max.orgId).digest('hex');
        fs.writeFileSync(file, JSON.stringify({ [lake]: { latest: { observedAt: real + 5 * hour, read_at: new Date(real + 5 * hour).toISOString(),
          rateLimitType: 'seven_day', windows: [], reset: null, paid: true, blocks: true, account: 'Max', accountId } } }), { mode: 0o600 });
        assert.match(open().refusal(lake) ?? '', /reset time unknown/);
        assert.equal(open(real + 3 * hour).refusal(lake), undefined);
      });
      scene('two profiles on one subscription share a block', open => {
        open().observe(lake, paid());
        assert.match(open().refusal(pond) ?? '', used);
        assert.deepEqual(open().rank([pond, 'codex']), ['codex']);
        assert.equal(open().hasPaidBlock(pond), true);
        open((end + 60) * 1000).observe(pond, paid());
        open().observe(pond, paid(end - 3600));
        assert.match(open((end - 60) * 1000).refusal(lake) ?? '', used, 'a paid event on one never shortens what the other knows');
        assert.equal(open().hasPaidBlock('codex'), false);
        for (const status of [team, other]) {
          claudeAccount(pond, status);
          assert.equal(open().refusal(pond), undefined, 'another plan or account does not');
          open().observe(pond, good({ seven_day: 5 }, 'seven_day'));
          assert.match(open().refusal(lake) ?? '', used, 'nor does its good reading clear it');
        }
        claudeAccount(pond, max);
        open().allowOverage(pond, true, 1e9);
        const turn = open().paidTurn(pond);
        assert.deepEqual(turn.args, ['--max-budget-usd', '1.00'], 'an allowed player gets its budget from the first turn');
        turn.end({ sent: false });
        open(real + 1000).observe(pond, good({ seven_day: 5 }, 'seven_day'));
        assert.equal(open(real + 1000).refusal(lake), undefined, 'a good reading on one clears it for both');
        assert.deepEqual(open(real + 1000).paidTurn(pond).args, []);
      });
      scene('an early reset seen in any verified reading ends the block', open => {
        open().observe(lake, paid());
        open(real + 1000).observe(lake, good({ five_hour: 10, seven_day: 100 }));
        assert.match(open(real + 1000).refusal(lake) ?? '', used, 'still at 100%');
        open(real + 1000).observe(lake, good({ five_hour: 10 }));
        assert.match(open(real + 1000).refusal(lake) ?? '', used, 'nothing said about that window');
        for (const status of [undefined, team, other]) {
          claudeAccount(lake, status);
          open(real + 2000).observe(lake, good({ five_hour: 10, seven_day: 3 }));
          claudeAccount(lake, max);
          assert.match(open(real + 2000).refusal(lake) ?? '', used, 'the reading of ' + JSON.stringify(status));
        }
        open(real + 3000).observe(lake, good({ five_hour: 10, seven_day: 3 }, 'five_hour', end + 86400));
        assert.equal(open(real + 3000).refusal(lake), undefined);
      });
      for (const name of [file, spentFile]) fs.rmSync(name, { force: true });
      try {
        // The owner can drop a block by hand, for a limit that Claude reset early. Players cannot.
        claudeAccount('claude', max);
        const full = structuredClone(claude);
        full.rate_limit_info.unifiedWindows.seven_day.utilization = 1;
        createUsage({ home }).observe('claude', claude);
        createUsage({ home }).observe(lake, paid());
        claudeAccount(pond, other);
        createUsage({ home }).observe(pond, paid());
        let shown = run(match);
        assert.match(shown.stderr, /If Claude has reset it early, run in a terminal: spar players overage claude clear/);
        createUsage({ home }).observe('claude', full);
        const before = fs.readFileSync(file, 'utf8');
        for (const args of [['clear'], ['on'], ['on', '--amount', '9']]) {
          const refused = run(['players', 'overage', 'claude', ...args], { SPAR_PLAYER: '1' });
          assert.equal(refused.status, 2, refused.stderr);
          assert.match(refused.stderr, /Only the owner can/);
        }
        for (const args of [['clear', 'x'], ['clear', '--amount', '5'], ['clean']]) {
          assert.notEqual(run(['players', 'overage', 'claude', ...args]).status, 0);
        }
        assert.equal(fs.readFileSync(file, 'utf8'), before);
        assert.equal(fs.existsSync(spentFile), false);
        shown = run(['players', 'overage', 'claude', 'clear']);
        assert.equal(shown.status, 0, shown.stderr);
        assert.match(shown.stderr + shown.stdout, /Dropped the used-up plan limit of claude\. The next turn starts even if.*may bill paid extra usage/);
        const after = createUsage({ home });
        assert.equal(after.refusal(lake), undefined, 'the same subscription on another profile is free too');
        assert.equal(after.overage('claude'), false);
        assert.match(after.refusal(pond) ?? '', used, 'another subscription keeps its block');
        assert.doesNotMatch(run(['usage']).stderr, /claude[^@\n]*on paid overage/);
        shown = run(['--left', 'claude', '--right', 'codex', ...match]);
        assert.equal(shown.status, 0, shown.stderr);
        assert.match(shown.stderr, /Claude 0/, 'Claude plays again, also after a reading of 100%');
        shown = run(['players', 'overage', 'claude', 'clear']);
        assert.equal(shown.status, 0, shown.stderr);
        assert.match(shown.stderr + shown.stdout, /spar has no used-up plan limit saved for claude\./);
      } catch (error) { fails.push('the clear command: ' + error.message); }
      for (const name of [file, spentFile]) fs.rmSync(name, { force: true });
      // Why a paid turn did not start: the option is missing, or the check itself did not work.
      const checked = script(`
        const real = setTimeout;
        global.setTimeout = (run, ms, ...args) => real(run, ms === 20000 && process.env.FAKE_CLAUDE_HELP === 'hang' ? 300 : ms, ...args);
        const { runCli } = require('./lib/run');
        const usage = { needsBudget: () => true };
        (async () => {
          for (const mode of ['fail', 'hang', 'missing']) {
            process.env.FAKE_CLAUDE_HELP = mode;
            const error = await runCli('claude', ['-p'], { playerId: 'claude', usage }).then(() => ({}), error => error);
            console.log(JSON.stringify([error.message, error.code, error.overage]));
          }
          process.env.FAKE_CLAUDE_HELP = 'hang';
          const stop = new AbortController();
          real(() => stop.abort(), 100);
          const error = await runCli('claude', ['-p'], { playerId: 'claude', usage, signal: stop.signal }).then(() => ({}), error => error);
          console.log(JSON.stringify([error.name]));
        })();
      `);
      try {
        const [failed, hung, missing, stopped] = checked.stdout.trim().split('\n').map(line => JSON.parse(line));
        assert.match(failed[0], /could not check.*claude --help failed with exit code 3/);
        assert.match(hung[0], /could not check.*claude --help took too long/);
        assert.match(missing[0], /has no --max-budget-usd.*Update Claude Code/);
        for (const [text] of [failed, hung]) assert.doesNotMatch(text, /has no --max-budget-usd/);
        for (const item of [failed, hung, missing]) assert.deepEqual(item.slice(1), ['paid_overage', true]);
        assert.deepEqual(stopped, ['AbortError']);
      } catch (error) { fails.push('the budget check: ' + error.message + checked.stderr); }
      assert.deepEqual(fails, []);
      ok('a used-up Claude plan limit holds for every profile of the subscription, any clock and an unreadable sign-in, and ends early on proof or by the owner');
    }

    fs.writeFileSync(file, '{', { mode: 0o600 });
    result = run(['doctor']);
    assert.match(result.stderr, /claude usage unavailable: Invalid spar usage file/);
    assert.match(result.stderr, /OpenRouter:/);
    if (process.platform !== 'win32') {
      fs.chmodSync(file, 0o644);
      result = run(['doctor']);
      assert.match(result.stderr, /claude usage unavailable: spar usage requires a private/);
      assert.match(result.stderr, /OpenRouter:/);
    }
    fs.unlinkSync(file);
    ok('doctor reports corrupt and unsafe usage files inline and continues');

    result = script(`
      const fs = require('node:fs');
      const { spawnSync } = require('node:child_process');
      const assert = require('node:assert/strict');
      const file = require('node:path').join(process.env.HOME, '.spar', 'usage.json');
      const child = spawnSync(process.execPath, ['-e', \`
        const fs = require('node:fs');
        const write = fs.writeFileSync;
        fs.writeFileSync = function (file, ...args) {
          write(file, ...args);
          if (String(file).endsWith(require('node:path').join('usage.json.lock', 'usage.json'))) process.exit(42);
        };
        require('./lib/usage').claudeAccount('claude', require('./test/fixtures/player-usage.json').signIn);
        require('./lib/usage').createUsage().allowOverage('claude', true);
      \`]);
      assert.equal(child.status, 42, String(child.stderr));
      const store = require('./lib/usage').createUsage();
      const owner = require('node:path').join(file + '.lock', 'owner');
      const ended = JSON.parse(fs.readFileSync(owner, 'utf8'));
      fs.writeFileSync(owner, JSON.stringify({ ...ended, pid: process.pid }));
      // A writer with a short wait asks here: on a slow computer the usual wait does not fit this script's limit.
      const soon = require('./lib/private-json').privateJson(process.env.HOME, 'usage', { attempts: 2 });
      assert.throws(() => soon.update(data => { data.claude.allow_overage = false; }), /still held/);
      fs.writeFileSync(owner, JSON.stringify(ended));
      store.allowOverage('claude', false);
      assert.equal(JSON.parse(fs.readFileSync(file)).claude.allow_overage, false);
      assert.equal(fs.existsSync(file + '.lock'), false);
    `);
    assert.equal(result.status, 0, result.stderr);
    fs.unlinkSync(file);
    ok('a usage writer recovers a lock left by an exited process');

    result = script(`
      const fs = require('node:fs');
      const path = require('node:path');
      const { spawn, spawnSync } = require('node:child_process');
      const assert = require('node:assert/strict');
      const file = path.join(process.env.HOME, '.spar', 'usage.json');
      const lock = file + '.lock';
      const store = require('./lib/usage').createUsage();
      require('./lib/usage').claudeAccount('claude', require('./test/fixtures/player-usage.json').signIn);
      const allowed = () => JSON.parse(fs.readFileSync(file)).claude.allow_overage;
      const age = folder => { const old = new Date(Date.now() - 60000); fs.utimesSync(folder, old, old); };
      const beside = () => fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('usage.json.lock'));
      const child = spawnSync(process.execPath, ['-e', \`
        const fs = require('node:fs');
        const mkdir = fs.mkdirSync;
        fs.mkdirSync = function (file, ...args) {
          mkdir(file, ...args);
          if (String(file).includes('usage.json.lock')) process.exit(42);
        };
        require('./lib/usage').claudeAccount('claude', require('./test/fixtures/player-usage.json').signIn);
        require('./lib/usage').createUsage().allowOverage('claude', true);
      \`]);
      assert.equal(child.status, 42, String(child.stderr));
      store.allowOverage('claude', false);
      assert.equal(allowed(), false, 'a crash before the owner is written blocks nobody');
      for (const name of beside()) age(path.join(path.dirname(file), name));
      store.allowOverage('claude', true);
      assert.deepEqual(beside(), [], 'what the crash left is removed later');
      // An earlier spar makes the folder first and names its owner after that. A writer with a short wait asks
      // for the refusal: the usual wait, three times, does not fit this script's limit, and on a slow computer
      // it outlasts the time after which such a lock counts as old.
      const soon = require('./lib/private-json').privateJson(process.env.HOME, 'usage', { attempts: 2 });
      for (const leftover of [null, 'owner', 'usage.json']) {
        fs.mkdirSync(lock);
        if (leftover) fs.writeFileSync(path.join(lock, leftover), '');
        assert.throws(() => soon.update(data => { data.claude.allow_overage = false; }), /still held/, 'a new lock may be about to get its owner');
        assert.equal(allowed(), true);
        age(lock);
        store.allowOverage('claude', false);
        assert.equal(allowed(), false);
        store.allowOverage('claude', true);
        assert.deepEqual(beside(), []);
      }
      // Windows refuses to move the lock while a waiting process reads its owner.
      const rename = fs.renameSync;
      let refused = 0;
      fs.renameSync = (from, to) => {
        if (from === lock && refused < 3) { refused++; throw Object.assign(new Error('in use'), { code: 'EPERM' }); }
        return rename(from, to);
      };
      try { store.allowOverage('claude', false); } finally { fs.renameSync = rename; }
      assert.equal(refused, 3);
      assert.equal(allowed(), false);
      assert.deepEqual(beside(), []);
      // Several processes find the same old lock without an owner. No write may be lost to another.
      const counter = path.join(process.env.HOME, '.spar', 'counter.json');
      fs.mkdirSync(counter + '.lock');
      age(counter + '.lock');
      const children = Array.from({ length: 4 }, () => new Promise(resolve => {
        let out = '';
        const child = spawn(process.execPath, ['-e', \`
          const { update } = require('./lib/private-json').privateJson(process.env.HOME, 'counter');
          let done = 0;
          for (let i = 0; i < 25; i++) {
            try { update(data => { data.count = (data.count ?? 0) + 1; }); done++; }
            catch (error) { if (!/still held/.test(error.message)) throw error; }
          }
          console.log(done);
        \`], { stdio: ['ignore', 'pipe', 'inherit'] });
        child.stdout.on('data', chunk => { out += chunk; });
        child.on('close', code => resolve(code ? NaN : Number(out)));
      }));
      Promise.all(children).then(counts => {
        const total = counts.reduce((sum, count) => sum + count, 0);
        assert(total > 0);
        assert.equal(JSON.parse(fs.readFileSync(counter)).count, total);
        fs.unlinkSync(counter);
      }).catch(error => { console.error(error); process.exitCode = 1; });
    `);
    assert.equal(result.status, 0, result.stderr);
    fs.unlinkSync(file);
    fs.rmSync(path.join(home, '.spar', 'overage.json'), { force: true });
    ok('a lock folder without an owner blocks nobody for good, and only one process takes it over');

    result = script(`
      const fs = require('node:fs');
      const path = require('node:path');
      const assert = require('node:assert/strict');
      const dir = path.join(process.env.HOME, '.spar');
      const file = path.join(dir, 'saved.json');
      const temp = path.join(file + '.lock', 'saved.json');
      const { update } = require('./lib/private-json').privateJson(process.env.HOME, 'saved');
      const add = () => update(data => { data.count = (data.count ?? 0) + 1; return data.count; });
      const count = () => JSON.parse(fs.readFileSync(file)).count;
      const beside = () => fs.readdirSync(dir).filter(name => name.startsWith('saved.json.'));
      const rename = fs.renameSync;
      // Refuses the first saves with this code, as Windows does while another process reads the file.
      const refused = (code, times, run) => {
        const errors = [];
        let tries = 0;
        fs.renameSync = (from, to) => {
          if (from !== temp) return rename(from, to);
          assert(fs.existsSync(path.join(file + '.lock', 'owner')), 'every try holds the lock');
          if (++tries > times) return rename(from, to);
          errors.push(Object.assign(new Error('refused'), { code }));
          throw errors.at(-1);
        };
        try { return { value: run(), tries, errors }; }
        catch (error) { return { error, tries, errors }; }
        finally { fs.renameSync = rename; }
      };
      add();
      for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
        const before = count(), saved = refused(code, 3, add);
        assert.ifError(saved.error);
        assert.deepEqual([saved.value, saved.tries, count()], [before + 1, 4, before + 1], code);
        assert.deepEqual(beside(), [], code);
      }
      const before = fs.readFileSync(file, 'utf8');
      const never = refused('EPERM', Infinity, add);
      assert.equal(never.tries, 51);
      assert.equal(never.error, never.errors.at(-1), 'the error of the last try is thrown as it is');
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.deepEqual(beside(), []);
      const full = refused('ENOSPC', Infinity, add);
      assert.deepEqual([full.tries, full.error?.code], [1, 'ENOSPC']);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.deepEqual(beside(), []);
      assert.equal(add(), count(), 'the next save works');
    `);
    assert.equal(result.status, 0, result.stderr);
    ok('a save that is refused for a moment is tried again, and one that stays refused changes nothing');

    // A writer that holds the lock can spend this long on its save and on giving the lock back.
    result = script(`
      const fs = require('node:fs');
      const path = require('node:path');
      const { spawn } = require('node:child_process');
      const assert = require('node:assert/strict');
      const held = path.join(process.env.HOME, 'held');
      const { read, update } = require('./lib/private-json').privateJson(process.env.HOME, 'slow');
      const child = spawn(process.execPath, ['-e', \`
        const fs = require('node:fs');
        const { update } = require('./lib/private-json').privateJson(process.env.HOME, 'slow');
        update(data => {
          fs.writeFileSync(require('node:path').join(process.env.HOME, 'held'), '');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
          data.first = true;
        });
      \`], { stdio: 'inherit' });
      const closed = new Promise(resolve => child.on('close', resolve));
      (async () => {
        while (!fs.existsSync(held)) await new Promise(resolve => setTimeout(resolve, 5));
        update(data => { data.second = true; });
        assert.equal(await closed, 0);
        assert.deepEqual(read(), { first: true, second: true });
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `);
    assert.equal(result.status, 0, result.stderr);
    ok('a writer waits longer than another may hold the lock while its save is refused');

    {
      const { metadata } = require('../lib/usage');
      const real = Date.now(), hour = 3600000, id = 'claude@lake';
      let clock = real + 5 * hour;
      const at = Math.floor(real / 1000) + 86400;
      const store = createUsage({ home, now: () => clock });
      const reading = (percent, blocks) => ({ type: 'rate_limit_event', rate_limit_info: { status: blocks ? 'rejected' : 'allowed',
        rateLimitType: 'five_hour', isUsingOverage: blocks, resetsAt: at, unifiedWindows: { five_hour: { utilization: percent / 100, resetsAt: at } } } });
      const moment = { account: 'Max', read_at: new Date(real + hour).toISOString() };
      assert.equal(metadata(moment, real).stale, true);
      assert.equal(metadata(moment, real).age_minutes, null);
      assert.equal(metadata({ ...moment, read_at: new Date(real + 60000).toISOString() }, real).stale, false, 'a small clock correction is no fault');
      claudeAccount(id, fixture.signIn);
      // The computer's clock ran ahead while these were read, and is right again now.
      store.observe(id, reading(97, true));
      assert.match(store.refusal(id), /paid extra usage/);
      clock = real;
      assert.match(store.refusal(id) ?? '', /Say if you want to allow it/, 'the limit is used up until its reset, whatever the clock said');
      assert.equal(store.overage(id), true);
      assert.match(store.describe(id), /read time unknown, Max, may be out of date/);
      for (const memoryOnly of [true, false]) {
        const next = createUsage({ home, memoryOnly, now: () => clock });
        // The same when the clock is corrected while this process runs.
        clock = real + 5 * hour;
        next.observe(id, reading(97, true));
        clock = real;
        assert.match(next.refusal(id) ?? '', /Say if you want to allow it/);
        next.observe(id, reading(40, false));
        assert.equal(next.refusal(id), undefined, 'a good reading of the window clears it');
        assert.equal(next.entry(id).latest.windows[0].used, 40, 'a true reading replaces one from the future');
        assert.equal(next.report(id).stale, false);
        next.observe(id, reading(98, true), clock + hour);
        assert.match(next.refusal(id), /paid extra usage/, 'an event seen now was not read later than now');
      }
      // Values outside what a date can hold never reach the reader. Use above the limit is real and stays.
      store.observe('codex', { type: 'token_count', rate_limits: { primary: { used_percent: 150, window_minutes: 300, resets_at: 9007199254740993 } } });
      assert.match(store.describe('codex'), /^primary \(300 min\) 150% used, resets unknown/);
      fs.unlinkSync(file);
      ok('a usage reading from the future is out of date and gives way to the next one');
    }

    {
      const first = run(match, { FAKE_CLAUDE_USAGE: JSON.stringify(claude), FAKE_CLAUDE_PLAN: 'max' });
      assert.match(first.stderr, message);
      const switched = run(['--no-history', ...match], { FAKE_CLAUDE_PLAN: 'team' });
      assert.equal(switched.status, 0, 'Team must not inherit the Max limit: ' + switched.stderr);
      assert.equal(JSON.parse(fs.readFileSync(file)).claude.latest.account, 'Max');
      assert.match(run(['usage']).stderr, /read 0 min ago, Max/);
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /blue-lake/);
      const other = run(['--no-history', ...match], { FAKE_CLAUDE_ORG: 'green-pine' });
      assert.equal(other.status, 0, other.stderr);
      // A sign-in that names no account may be the one that is used up.
      assert.match(run(['--no-history', ...match], { FAKE_CLAUDE_ORG: '' }).stderr, message);
      assert.match(run(['--no-history', ...match]).stderr, message);
      fs.unlinkSync(file);
      ok('switching the default Claude sign-in from Max to Team leaves the Max limit behind');
    }
    result = run(['--no-history', ...match], { FAKE_CLAUDE_USAGE: JSON.stringify(claude) });
    assert.match(result.stderr, message);
    assert.match(result.stderr, /1 turn ·/);
    // Only that the plan limit is used up, until when and for which account. The next process needs to know.
    const blockOnly = () => {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual(Object.keys(saved), ['claude']);
      assert.deepEqual(Object.keys(saved.claude), ['blocks']);
      const [block, ...rest] = Object.values(saved.claude.blocks);
      assert.deepEqual([Object.keys(block).sort(), block.reset, rest], [['account', 'accountId', 'read_at', 'reset'], reset, []]);
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    };
    blockOnly();
    for (const args of [['--no-history', ...match], match]) {
      result = run(args);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stderr, /MATCH REPORT/, 'another process starts no paid turn');
    }
    blockOnly();
    fs.unlinkSync(file);
    ok('a Claude overage event stops a no-history match and the next process, and only the block is saved');

    {
      // Choosing a model runs a small check before the match. It reads usage too, so --no-history covers it.
      const model = ['--players', 'claude:opus,codex', ...match];
      const near = structuredClone(claude);
      Object.assign(near.rate_limit_info, { status: 'allowed', isUsingOverage: false });
      near.rate_limit_info.unifiedWindows.seven_day.utilization = 0.85;
      for (const [event, expected] of [[claude, message], [near, /Claude is at 85% of its weekly limit/]]) {
        result = run(['--no-history', ...model], { FAKE_CLAUDE_CHECK_USAGE: JSON.stringify(event) });
        assert.match(result.stderr, expected);
        assert.equal(result.status, 1, result.stderr);
        assert.doesNotMatch(result.stderr, /MATCH REPORT/, 'what the check learned stops the match before a turn');
        if (event === claude) { blockOnly(); fs.unlinkSync(file); }
        assert.equal(fs.existsSync(file), false, 'no reading is saved');
      }
      ok('the model check of a no-history match saves no usage, and its reading still counts for the match');
    }

    result = run(match, { FAKE_CLAUDE_USAGE: JSON.stringify(claude) });
    assert.match(result.stderr, message);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).claude.latest.paid, true);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private task/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    result = run(['--no-history', ...match]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /MATCH REPORT/);
    assert.match(run(['players', 'list']).stderr, /seven_day 79% used, resets .+, on paid overage/);
    assert.match(run(['doctor']).stderr, /claude usage: seven_day 79% used, resets .+, on paid overage/);
    assert.match(run(['usage']).stderr, /seven_day 79% used, resets .+, on paid overage, read 0 min ago, Max/);
    // --use-api-keys skips the sign-in check, but Claude Code without a key still runs on the plan.
    result = run(['--no-history', '--use-api-keys', ...match], { ANTHROPIC_API_KEY: '' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /MATCH REPORT/);
    result = run(['--no-history', '--use-api-keys', ...match], { FAKE_CLAUDE_AUTH_METHOD: 'api_key' });
    assert.equal(result.status, 0, result.stderr);
    ok('saved private usage blocks later turns and appears in list and doctor');

    assert.equal(run(['players', 'overage', 'claude', 'on']).status, 0);
    claude.rate_limit_info.unifiedWindows.five_hour = { utilization: 1, resetsAt: reset };
    createUsage({ home }).observe('claude', claude);
    result = run(match, { FAKE_CLAUDE_USAGE: JSON.stringify(claude), FAKE_CODEX_USAGE: JSON.stringify(codex) });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /2 turns ·/);
    assert.doesNotMatch(result.stderr, message);
    assert.equal((result.stderr.match(/claude usage: five_hour 100% used, resets /g) ?? []).length, 1);
    assert.match(run(['players', 'list']).stderr, /primary \(300 min\) 90% used, resets .+, secondary \(10080 min\) 22% used, resets /);
    ok('Claude overage opt-in continues play, and Codex usage and near-limit notices are shown');

    delete claude.rate_limit_info.unifiedWindows.five_hour;
    {
      // Allowed extra usage has a dollar bound. The stand-in turn reports a cost of about $0.10.
      const spentFile = path.join(home, '.spar', 'overage.json');
      // The record is kept under the subscription, not under the player.
      const keyOf = orgId => require('node:crypto').createHash('sha256').update(orgId).digest('hex');
      const record = () => JSON.parse(fs.readFileSync(spentFile, 'utf8'))[keyOf(fixture.signIn.orgId)];
      const launches = () => fs.readFileSync(path.join(state, 'args.log'), 'utf8').split('\n').filter(line => line.startsWith('claude '));
      const paid = { FAKE_CLAUDE_USAGE: JSON.stringify(claude) };
      const cost = 100982200;
      const start = record();
      assert.equal(start.limit, 5e9, 'on without an amount means $5');
      assert.equal(start.spent, cost, 'the opted-in match above counted');
      assert.deepEqual(start.holds, {});
      if (process.platform !== 'win32') assert.equal(fs.statSync(spentFile).mode & 0o777, 0o600);
      for (const bad of [['--amount'], ['--amount', '0'], ['--amount', '-1'], ['--amount', '1e9'], ['--amount', '2', 'x'], ['--budget', '2']]) {
        assert.notEqual(run(['players', 'overage', 'claude', 'on', ...bad]).status, 0, bad.join(' '));
      }
      assert.deepEqual(record(), start, 'a refused command changes nothing');
      result = run(['players', 'overage', 'claude', 'on', '--amount', '0.15']);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr + result.stdout, /spar stops claude after \$0\.15 of paid extra usage in total/);
      assert.deepEqual(record(), { limit: 15e7, spent: 0, holds: {} });
      // A match without history spends the same money, so it counts, but saves no reading.
      const before = fs.readFileSync(file, 'utf8');
      const unread = text => {
        const saved = JSON.parse(text);
        for (const block of Object.values(saved.claude.blocks)) delete block.read_at;
        return saved;
      };
      result = run(['--no-history', ...match], paid);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(launches().at(-1).includes('"--max-budget-usd","0.15"'), true, 'Claude Code gets what is left as its own limit');
      assert.deepEqual(unread(fs.readFileSync(file, 'utf8')), unread(before), 'no reading changes, only when the block was last seen');
      assert.deepEqual(record(), { limit: 15e7, spent: cost, holds: {} });
      assert.match(run(['usage']).stderr, /paid extra usage on: \$0\.10 of \$0\.15 used/);
      result = run(match, paid);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(launches().at(-1).includes('"--max-budget-usd","0.04"'), true);
      assert.equal(record().spent, 2 * cost, 'the real cost counts, also above the hold');
      const count = launches().length;
      for (const args of [match, ['--no-history', ...match]]) {
        result = run(args, paid);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /the \$0\.15 of paid extra usage you allowed is used: \$0\.20 spent\. To set a new total, run: spar players overage claude on --amount/);
      }
      assert.equal(launches().length, count, 'no turn starts once the amount is used');
      // Claude Code that cannot hold the limit gets no paid turn, and nothing is set aside or spent.
      assert.equal(run(['players', 'overage', 'claude', 'on']).status, 0);
      for (const args of [match, ['--no-history', ...match]]) {
        result = run(args, { ...paid, FAKE_CLAUDE_NO_BUDGET: '1' });
        assert.match(result.stderr, /Claude Code has no --max-budget-usd.*Update Claude Code/);
        assert.equal(launches().length, count);
        assert.deepEqual(record(), { limit: 5e9, spent: 0, holds: {} });
      }
      // A turn that is on the plan does not need it.
      fs.renameSync(file, file + '.kept');
      result = run(match, { FAKE_CLAUDE_NO_BUDGET: '1' });
      assert.equal(result.status, 0, result.stderr);
      fs.rmSync(file, { force: true });
      fs.renameSync(file + '.kept', file);
      assert.equal(run(['players', 'overage', 'claude', 'off']).status, 0);
      assert.match(run(match).stderr, message);

      // The accounting itself: races, crashes, turns that never start, and turns that cross the limit.
      const clock = Date.now();
      const id = 'claude@lake';
      // Not the subscription of the matches above, whose plan limit is used up.
      const signIn = { ...fixture.signIn, orgId: 'stone-lake' };
      const event = blocks => ({ type: 'rate_limit_event', rate_limit_info: { status: blocks ? 'rejected' : 'allowed', rateLimitType: 'five_hour',
        resetsAt: reset, isUsingOverage: blocks, unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset } } } });
      const ended = usd => ({ type: 'result', total_cost_usd: usd });
      claudeAccount(id, signIn);
      const money = (options = {}) => createUsage({ home, now: () => clock, ...options });
      const one = money(), two = money({ memoryOnly: true });
      const spent = () => { const { [keyOf(signIn.orgId)]: saved } = JSON.parse(fs.readFileSync(spentFile, 'utf8')); return [saved.spent / 1e9, Object.values(saved.holds).map(hold => hold.amount / 1e9)]; };
      one.observe(id, event(true));
      assert.equal(one.paidTurn(id), undefined, 'not allowed: the block stops it, no budget is touched');
      assert.match(one.refusal(id), /Say if you want to allow it/);
      one.allowOverage(id, true, 2e9);
      const running = one.paidTurn(id);
      assert.deepEqual(running.args, ['--max-budget-usd', '2.00']);
      assert.match(two.paidTurn(id).refusal, /\$0\.00 spent, \$2\.00 set aside/, 'a second turn cannot use the same dollars');
      assert.equal(two.limit(id).code, 'paid_overage');
      const third = money();
      third.observe(id, event(true));
      assert.equal(third.stopped, undefined, 'the running turn is not stopped by its own hold');
      running.observe(ended(0.5));
      running.end();
      running.end();
      assert.deepEqual(spent(), [0.5, []], 'a turn is counted once');
      const lost = one.paidTurn(id);
      lost.observe(event(true));
      assert.deepEqual(spent(), [0.5, [1.5]], 'after a crash the hold stays counted');
      assert.match(one.refusal(id), /\$1\.50 set aside/);
      lost.end();
      assert.deepEqual(spent(), [2, []], 'a turn with no reported cost counts in full');
      one.allowOverage(id, true, 1e9);
      assert.deepEqual(spent(), [0, []], 'allowing it again starts a new total');
      one.paidTurn(id).end({ sent: false });
      const plan = one.paidTurn(id);
      plan.observe(event(false));
      plan.observe(ended(0.7));
      plan.end();
      assert.deepEqual(spent(), [0, []], 'a turn that never started or ran on the plan costs nothing');
      one.observe(id, event(false));
      const crossing = one.paidTurn(id);
      assert.deepEqual(crossing.args, [], 'on the plan there is no limit on a turn');
      const beside = one.paidTurn(id);
      crossing.observe(event(false));
      crossing.observe(event(true));
      assert.deepEqual(spent(), [0, [1]]);
      beside.observe(event(true));
      crossing.observe(ended(0.4));
      beside.observe(ended(0.8));
      crossing.end();
      beside.end();
      assert.deepEqual(spent(), [1.2, []], 'turns that moved onto extra usage while running are counted');
      const over = money();
      over.observe(id, event(true));
      assert.match(over.stopped, /\$1\.20 spent/, 'an unexpected paid event after the amount is used stops the run');
      assert.deepEqual(over.rank([id, 'codex']), ['codex']);
      {
        // A used-up plan limit counts until its reset, long after it was read.
        const late = createUsage({ home, now: () => clock + 3 * 3600000 });
        const day = Math.floor(clock / 1000) + 86400;
        const limitEvent = structuredClone(event(true));
        limitEvent.rate_limit_info.resetsAt = limitEvent.rate_limit_info.unifiedWindows.five_hour.resetsAt = day;
        one.observe(id, limitEvent);
        assert.match(late.limit(id)?.message ?? '', /\$1\.20 spent/, 'the amount is used up');
        assert.ok(late.paidTurn(id).refusal);
        one.allowOverage(id, true, 1e9);
        const later = late.paidTurn(id);
        assert.deepEqual(later.args, ['--max-budget-usd', '1.00'], 'a turn 3 hours later is held and capped');
        later.end({ sent: false });
        one.allowOverage(id, false);
        assert.match(late.refusal(id) ?? '', /Say if you want to allow it/);
        assert.equal(late.hasPaidBlock(id), true);
        assert.equal(createUsage({ home, now: () => (day + 1) * 1000 }).refusal(id), undefined, 'and ends at the reset');
        // Without a reset time only a recent reading counts.
        const endless = structuredClone(event(true));
        delete endless.rate_limit_info.resetsAt;
        delete endless.rate_limit_info.unifiedWindows.five_hour.resetsAt;
        one.observe(id, endless);
        assert.match(one.refusal(id) ?? '', /reset time unknown/);
        assert.equal(late.refusal(id), undefined);

        // A block that named no account counts for an allowed player until a verified good reading.
        one.allowOverage(id, true, 1e9);
        one.observe(id, event(false));
        claudeAccount(id);
        one.observe(id, limitEvent);
        claudeAccount(id, signIn);
        const unnamed = late.paidTurn(id);
        assert.deepEqual(unnamed.args, ['--max-budget-usd', '1.00']);
        unnamed.end({ sent: false });
        one.observe(id, event(false));
        assert.deepEqual(late.paidTurn(id).args, [], 'the verified good reading cleared it');

        // Two processes without history: the second knows what the first learned, also when it is all clear again.
        const first = money({ memoryOnly: true }), second = money({ memoryOnly: true });
        first.observe(id, event(true));
        const held = second.paidTurn(id);
        assert.deepEqual(held.args, ['--max-budget-usd', '1.00']);
        held.end({ sent: false });
        second.observe(id, event(false));
        assert.deepEqual(first.paidTurn(id).args, []);
        assert.deepEqual(money().paidTurn(id).args, []);

        // The hold fails in the middle of a turn. Its cost still counts, once.
        const moved = one.paidTurn(id);
        const rename = fs.renameSync;
        let failures = 0;
        fs.renameSync = (from, to) => {
          if (String(to) === spentFile) { failures++; throw new Error('disk trouble'); }
          return rename(from, to);
        };
        try { moved.observe(event(true)); } catch { /* the turn ends all the same */ } finally { fs.renameSync = rename; }
        assert.equal(failures, 1);
        moved.observe(ended(0.3));
        moved.end();
        moved.end();
        assert.deepEqual(spent(), [0.3, []]);
        // spar exits before the turn ends: what had no hold is counted at once.
        one.observe(id, event(false));
        const quit = one.paidTurn(id);
        fs.renameSync = (from, to) => {
          if (String(to) === spentFile) throw new Error('disk trouble');
          return rename(from, to);
        };
        try { quit.observe(event(true)); } finally { fs.renameSync = rename; }
        quit.exit();
        assert.deepEqual(spent(), [1, []]);
        one.allowOverage(id, true, 1e9);
        // The same with no reported cost: all that is left counts. If that cannot be saved, this process stops.
        const failing = money();
        failing.observe(id, event(false));
        const silent = failing.paidTurn(id);
        fs.renameSync = (from, to) => {
          if (String(to) === spentFile) throw new Error('disk trouble');
          return rename(from, to);
        };
        try { try { silent.observe(event(true)); } catch { /* as above */ } assert.throws(() => silent.end(), /disk trouble/); }
        finally { fs.renameSync = rename; }
        assert.match(failing.stopped ?? '', /could not record.*disk trouble/);
        const next = money();
        next.observe(id, event(false));
        const mute = next.paidTurn(id);
        mute.observe(event(true));
        mute.end();
        assert.deepEqual(spent(), [1, []]);

        // Only a turn whose prompt was never sent cost nothing. After that its input may be billed.
        next.allowOverage(id, true, 1e9);
        next.observe(id, event(true));
        for (const [events, options, expected] of [[[], { sent: false }, 0], [[], {}, 1], [[{ type: 'system', subtype: 'init' }], {}, 1],
          [[{ type: 'stream_event', event: {} }], {}, 1]]) {
          next.allowOverage(id, true, 1e9);
          const turn = next.paidTurn(id);
          for (const item of events) turn.observe(item);
          turn.end(options);
          assert.deepEqual(spent(), [expected, []], JSON.stringify([events, options]));
        }

        // When spar itself is stopped with Ctrl+C or a kill after the prompt was sent, the money stays set aside.
        if (process.platform !== 'win32') {
          next.allowOverage(id, true, 1e9);
          const kept = fs.readFileSync(file, 'utf8');
          fs.writeFileSync(file, JSON.stringify({ claude: JSON.parse(kept)[id] }), { mode: 0o600 });
          assert.equal(run(['players', 'overage', 'claude', 'on', '--amount', '1'], { FAKE_CLAUDE_ORG: signIn.orgId }).status, 0);
          result = script(`
            const fs = require('node:fs');
            const { spawn } = require('node:child_process');
            const child = spawn(process.execPath, ['bin/spar.js', '--no-history', '--auto', '--turns', '2', 'private task'], { stdio: 'ignore', env: { ...process.env, FAKE_HANG: 'claude' } });
            const held = () => Object.keys(JSON.parse(fs.readFileSync(process.argv[1], 'utf8'))[process.argv[2]].holds).length;
            const timer = setInterval(() => {
              if (held() && fs.existsSync(process.env.FAKE_STATE + '/agent.pid')) { clearInterval(timer); child.kill('SIGINT'); }
            }, 50);
            child.on('close', code => { clearInterval(timer); console.log(code, held()); });
          `, { FAKE_CLAUDE_ORG: signIn.orgId }, [spentFile, keyOf(signIn.orgId)]);
          assert.equal(result.stdout.trim(), '130 1', result.stderr);
          assert.deepEqual(spent(), [0, [1]]);
          fs.writeFileSync(file, kept, { mode: 0o600 });
        }

        // A process that died with money set aside may have spent it. It counts until the owner sets a new
        // amount, also after the plan limit has reset and in every window after that.
        next.allowOverage(id, true, 1e9);
        result = script(`
          const { claudeAccount, createUsage } = require('./lib/usage');
          claudeAccount('${id}', ${JSON.stringify(signIn)});
          console.log(createUsage().paidTurn('${id}').args.join(' '));`);
        assert.equal(result.stdout.trim(), '--max-budget-usd 1.00', result.stderr);
        assert.match(next.refusal(id), /\$1\.00 set aside for a turn that is still running or was interrupted.*interrupted turn counts as spent.*set a new total, run: spar players overage claude@lake on --amount/);
        const keptUsage = fs.readFileSync(file, 'utf8');
        for (const days of [1, 8, 60]) {
          const windowEnd = Math.floor(clock / 1000) + days * 86400;
          const afterReset = createUsage({ home, now: () => (windowEnd - 3600) * 1000 });
          const again = structuredClone(limitEvent);
          again.rate_limit_info.resetsAt = again.rate_limit_info.unifiedWindows.five_hour.resetsAt = windowEnd;
          afterReset.observe(id, again);
          assert.match(afterReset.paidTurn(id).refusal ?? '', /\$1\.00 set aside/, `the allowed total is not renewed after ${days} days`);
          assert.match(afterReset.refusal(id) ?? '', /\$1\.00 set aside/);
        }
        assert.deepEqual(spent(), [0, [1]]);
        const newTotal = createUsage({ home, now: () => clock });
        newTotal.allowOverage(id, true, 1e9);
        assert.deepEqual(spent(), [0, []], 'only a new amount from the owner frees it');
        fs.writeFileSync(file, keptUsage, { mode: 0o600 });

        // A damaged record blocks that player only, says what helps, and "on" repairs it.
        fs.writeFileSync(spentFile, '{', { mode: 0o600 });
        const broken = money();
        broken.observe('claude@pond', event(false));
        claudeAccount('claude@pond', { ...fixture.signIn, orgId: 'small-pond' });
        assert.throws(() => broken.limit(id), /Invalid spar overage file.*spar players overage/);
        assert.deepEqual(broken.rank([id, 'codex', 'claude@pond']), ['codex', 'claude@pond']);
        broken.observe(id, event(true));
        assert.match(broken.stopped, /Invalid spar overage file/);
        createUsage({ home }).allowOverage('claude@pond', false);
        const allowedToo = JSON.parse(fs.readFileSync(file, 'utf8'));
        allowedToo['claude@pond'].allow_overage = true;
        fs.writeFileSync(file, JSON.stringify(allowedToo), { mode: 0o600 });
        createUsage({ home }).allowOverage(id, true, 2e9);
        assert.deepEqual(spent(), [0, []]);
        assert.equal(JSON.parse(fs.readFileSync(spentFile, 'utf8'))['claude@pond'].spent, 5e9, 'nobody else gets new money from a repair');
        const tidy = JSON.parse(fs.readFileSync(file, 'utf8'));
        delete tidy['claude@pond'];
        fs.writeFileSync(file, JSON.stringify(tidy), { mode: 0o600 });
        // As before this block: $1.20 of $1 is used.
        const back = money();
        back.allowOverage(id, true, 1e9);
        const spend = back.paidTurn(id);
        spend.observe(event(true));
        spend.observe(ended(1.2));
        spend.end();
      }
      // Without a known sign-in the budget still holds.
      claudeAccount(id);
      assert.match(over.refusal(id), /\$1\.20 spent/);
      claudeAccount(id, { ...signIn, orgId: 'green-pine' });
      assert.equal(over.refusal(id), undefined, 'another subscription is not on extra usage');
      claudeAccount(id, signIn);
      // Allowed, and the record of the total is gone: nothing is left until the owner allows an amount.
      const old = JSON.parse(fs.readFileSync(spentFile, 'utf8'));
      delete old[keyOf(signIn.orgId)];
      fs.writeFileSync(spentFile, JSON.stringify(old), { mode: 0o600 });
      assert.match(one.paidTurn(id).refusal ?? '', /record of the spending is missing/);
      fs.writeFileSync(spentFile, '{"claude@lake":{"limit":"9"}}', { mode: 0o600 });
      assert.throws(() => money().limit(id), /Invalid spar overage file/, 'a damaged record stops paid turns');
      fs.unlinkSync(spentFile);
      // The race below needs money to win, and only the owner starts a total.
      createUsage({ home }).allowOverage(id, true);
      const racers = Array.from({ length: 4 }, () => `
        const usage = require('./lib/usage');
        usage.claudeAccount('${id}', ${JSON.stringify(signIn)});
        const wait = new Int32Array(new SharedArrayBuffer(4));
        let won = 0;
        for (let i = 0; i < 25; i++) {
          try { if (usage.createUsage().paidTurn('${id}').args) won++; } catch (error) { if (!/still held/.test(error.message)) throw error; }
          Atomics.wait(wait, 0, 0, 2);
        }
        require('node:fs').writeFileSync(process.argv[1], String(won));`);
      const outs = racers.map((_, i) => path.join(home, 'race-' + i));
      const driver = script(`
        const { spawn } = require('node:child_process');
        const [racers, outs] = JSON.parse(process.argv[1]);
        racers.forEach((source, i) => spawn(process.execPath, ['-e', source, '--', outs[i]], { stdio: 'inherit' }).on('close', code => { if (code) process.exitCode = 1; }));
      `, {}, [JSON.stringify([racers, outs])]);
      assert.equal(driver.status, 0, driver.stderr);
      assert.equal(outs.reduce((sum, out) => sum + Number(fs.readFileSync(out, 'utf8')), 0), 1, 'one of four processes gets the money');
      fs.unlinkSync(spentFile);
      const all = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete all[id];
      delete all.claudeAccounts;
      fs.writeFileSync(file, JSON.stringify(all), { mode: 0o600 });
      assert.equal(run(['players', 'overage', 'claude', 'on']).status, 0);
      ok('allowed Claude extra usage stays inside a dollar amount across turns, processes, crashes and no-history matches');
    }

    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    result = run(['--no-history', ...match], { FAKE_HISTORY_ROLLOUT: '1' });
    assert.equal(result.status, 0, result.stderr);
    // The turn was on the plan again, so the block is gone. Every reading stays as it was.
    assert.equal(Object.keys(saved.claude.blocks).length, 1);
    saved.claude.blocks = {};
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);
    const settled = fs.readFileSync(file, 'utf8');
    assert.equal(run(['--no-history', ...match], { FAKE_HISTORY_ROLLOUT: '1' }).status, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), settled, 'with nothing to clear the file is not written');
    result = run(match, { FAKE_HISTORY_ROLLOUT: '1' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).codex.latest.windows[0].used, 24);
    const reading = JSON.parse(fs.readFileSync(file, 'utf8')).codex.latest;
    assert.equal(Date.parse(reading.read_at), reading.observedAt);
    assert.equal(reading.account, 'account unknown');
    ok('Codex rollout-only usage is collected and no-history leaves every saved reading untouched');

    assert.equal(run(['players', 'overage', 'claude', 'off']).status, 0);
    const store = createUsage({ home });
    const expired = structuredClone(claude);
    expired.rate_limit_info.resetsAt = expired.rate_limit_info.unifiedWindows.seven_day.resetsAt = reset - 7200;
    claudeAccount('claude', fixture.signIn);
    // Replay the expired reading. A live charge would still block the next turn.
    store.observe('claude', expired, Date.now());
    result = run(['--no-history', ...match]);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /claude usage:|on paid overage/);
    store.observe('codex', codex);
    assert.match(run(['--no-history', ...match]).stderr, /codex usage: primary \(300 min\) 90% used, resets /);
    ok('Claude reset expiry clears the block and stale near-limit notice');

    result = run(['--right', 'gemini', ...match], { FAKE_AGY_FIVE_HOUR: '73%', SPAR_HUB_DIR: path.join(home, 'hub') });
    assert.equal(result.status, 0, result.stderr);
    const refreshed = JSON.parse(fs.readFileSync(file, 'utf8')).gemini.latest;
    assert.equal(refreshed.windows.find(window => window.name === 'five_hour').used, 27);
    assert.equal(refreshed.account, 'account unknown');
    assert.equal(Date.parse(refreshed.read_at), refreshed.observedAt);
    const refreshKeys = fs.readFileSync(path.join(state, 'keys-agy'), 'utf8').trim().split('\n').at(-1);
    assert.ok(!JSON.parse(refreshKeys).includes('SPAR_HUB_DIR'), 'Gemini usage refresh must not receive the hub path');
    ok('a successful Gemini turn refreshes a cached usage reading');

    const denied = structuredClone(claude);
    denied.rate_limit_info.isUsingOverage = false;
    for (const id of ['claude@blocked', 'claude@also-blocked']) claudeAccount(id, { ...fixture.signIn, orgId: id });
    store.observe('claude@blocked', denied);
    assert.match(store.refusal('claude@blocked'), /more turns would bill paid extra usage/);
    denied.rate_limit_info.overageStatus = 'rejected';
    denied.rate_limit_info.overageInUse = true;
    store.observe('claude@also-blocked', denied);
    assert.ok(store.refusal('claude@also-blocked'));

    assert.equal(observation('codex', codex).windows.length, 2);
    assert.equal(observation('codex', codex.payload).windows[0].used, 90);
    // A fresh low reading: a window that has reset is unknown, so it would not put claude first.
    claudeAccount('claude', fixture.signIn);
    store.observe('claude', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
      unifiedWindows: { seven_day: { utilization: 0.1, resetsAt: reset } } } });
    const rankTest = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const { usageRank } = require('./lib/usage');
      const players = ['claude@blocked', 'codex', 'gemini', 'claude', 'claude@also-blocked'];
      const { claudeAccount } = require('./lib/usage');
      for (const id of players.filter(name => name.startsWith('claude'))) {
        claudeAccount(id, { ...require('./test/fixtures/player-usage.json').signIn, ...(id !== 'claude' && { orgId: id }) });
      }
      assert.deepEqual(usageRank(players), ['claude', 'codex', 'gemini']);
    `], { env, cwd: path.join(__dirname, '..'), encoding: 'utf8' });
    assert.equal(rankTest.status, 0, rankTest.stderr);
    const plain = observation('codex', { ...codex.payload, rate_limits: { primary: { used_percent: 0 } } });
    assert.equal(plain.windows[0].used, 0);
    ok('both Claude overage flags and rejected-with-overage block, and headroom ranking puts unknowns in the middle');
    if (process.platform !== 'win32') {
      const connector = spawnSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const path = require('node:path');
        const { setTimeout: delay } = require('node:timers/promises');
        if (!require('./lib/hub/store').sqlite()) process.exit(77);
        const { openHub, addAccount, addProject } = require('./lib/hub/store');
        const { addRunTools, runScope, initialize } = require('./lib/hub/runs');
        const { recipes, probeFile } = require('./lib/connector-recipes');
        const db = openHub(path.join(process.env.HOME, 'connector-hub'));
        initialize(db);
        const account = addAccount(db, 'test', 'Caller');
        const project = addProject(db, 'Fixture', '');
        db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
        fs.writeFileSync(probeFile(), JSON.stringify([{ provider: 'claude', platform: process.platform,
          recipe: recipes.claude.id, version: 'fake-claude 1.0', passed: true }]), { mode: 0o600 });
        const tools = new Map();
        addRunTools(db, { id: account }, tools);
        const tool = (name, params) => tools.get('spar_' + name).run(params);
        const params = { project, player: 'claude', question: 'Usage check' };
        async function consult() {
          const { run_id } = await tool('consult', params);
          for (let tries = 0; tries < 100; tries++) {
            const result = tool('get_run_result', { run_id });
            if (result.status !== 'running') return result;
            await delay(30);
          }
          throw new Error('Connector run did not finish');
        }
        (async () => {
          const result = await consult();
          assert.equal(result.error_code, 'paid_overage');
          assert.ok(result.reply);
          assert.match(result.warnings[0], /more turns would bill paid extra usage/);
          await assert.rejects(tool('consult', params), /more turns would bill paid extra usage/);
          const listed = async () => (await tool('list_players', { project })).items.find(item => item.id === 'claude');
          assert.equal((await listed()).available, false);
          process.env.FAKE_CLAUDE_PLAN = 'team';
          const switched = await listed();
          assert.equal(switched.available, true);
          assert.equal(switched.account, 'Max');
          // The plan and the start are two requests. Each one checks who is signed in.
          const plan = await tool('plan_run', { project, players: ['claude'], turns: 1, task: 'Usage check' });
          assert.ok(plan.plan_id, JSON.stringify(plan));
          const started = await tool('start_run', { plan_id: plan.plan_id });
          assert.ok(started.run_id, JSON.stringify(started));
          for (let tries = 0; tries < 100 && tool('get_run_result', { run_id: started.run_id }).status === 'running'; tries++) await delay(30);
          assert.ok(tool('get_run_result', { run_id: started.run_id }).turns?.length || tool('get_run_result', { run_id: started.run_id }).reply, 'the Team plan is not the used-up Max plan');
          assert.equal([...tools.keys()].some(name => /overage|clear/.test(name)), false, 'no chat can allow extra usage or drop a block');
          delete process.env.FAKE_CLAUDE_PLAN;
          const { AGENTS } = require('./lib/agents');
          for (const [flag, status, code] of [
            ['guardedStop', 'guarded_stop', undefined],
            ['lockdownUnverified', 'error', 'lockdown_unverified'],
            ['lockdown', 'error', 'tool_lockdown']
          ]) {
            fs.unlinkSync(path.join(process.env.HOME, '.spar', 'usage.json'));
            let attempts = 0;
            AGENTS.claude.play = async ({ usage }) => {
              if (++attempts > 1) throw new Error(usage.stopped);
              usage.observe('claude', JSON.parse(process.env.FAKE_CLAUDE_USAGE));
              throw Object.assign(new Error('Lockdown failure'), { [flag]: true });
            };
            const failed = await consult();
            assert.equal(failed.status, status, flag);
            assert.equal(failed.error_code, code, flag);
            assert.match(failed.warnings[0], /more turns would bill paid extra usage/);
            assert.equal(attempts, 1);
          }
        })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.close());
      `], { env: { ...env, FAKE_CLAUDE_USAGE: JSON.stringify(claude), FAKE_CLAUDE_AUTH_METHOD: 'claude.ai' },
        cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 30000 });
      if (connector.status !== 77) {
        assert.equal(connector.status, 0, connector.stderr);
        ok('connector runs retain completed replies and prioritize lockdown failures over paid overage warnings');
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports(console.log);
