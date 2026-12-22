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
        shared: { seven_day: 85, five_hour: 10 },
        own: { seven_day: 85, five_hour: 10 }, other: { seven_day: 20 },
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
      for (const order of permutations(events)) {
        const store = createUsage({ home, memoryOnly: true, now: () => time });
        for (const item of order) store.observe('claude', item);
        const reading = store.applicable('claude');
        assert.deepEqual(reading.windows, [
          { name: 'five_hour', used: 10, reset: 1700000050 },
          { name: 'seven_day', used: 85, reset: 1700000400 }
        ]);
        store.observe('claude', order[0]);
        assert.deepEqual(store.applicable('claude'), reading);
      }
      const cycle = createUsage({ home, memoryOnly: true, now: () => time });
      cycle.observe('claude', weekly(85, 0));
      assert.match(cycle.weekly('claude'), /85%/);
      cycle.observe('claude', weekly(10, 604800));
      assert.equal(cycle.weekly('claude'), undefined);
      assert.equal(cycle.applicable('claude').windows[0].used, 10);
      cycle.observe('claude', weekly(20));
      assert.deepEqual(cycle.applicable('claude').windows, [{ name: 'seven_day', used: 20, reset: null }]);
      ok('Claude window merges are independent of order and duplicates and honor real resets');
      time = 1700000000000;
      const memory = createUsage({ home, memoryOnly: true });
      claudeAccount('claude@unknown', b);
      memory.observe('claude@unknown', { type: 'rate_limit_event', rate_limit_info: { isUsingOverage: true } });
      assert.equal(memory.refusal('claude@unknown'), undefined);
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
      const meters = createUsage({ home, now: () => observed });
      const id = 'claude@lake';
      claudeAccount(id, fixture.signIn);
      const old = observed - 11 * 3600000;
      meters.observe(id, claude, old);
      assert.match(meters.describe(id), /read 11 h ago, Max, may be out of date/);
      assert.deepEqual(meters.rank([id, 'gemini']), [id, 'gemini']);
      assert.equal(meters.refusal(id), undefined);
      assert.equal(meters.overage(id), false);
      assert.equal(meters.stopped, undefined);
      const plan = require('../lib/plan');
      assert.equal(plan.usageFor(meters, id, undefined, observed).used, null);
      meters.observe(id, claude, observed - 7200000);
      assert.deepEqual(meters.rank([id, 'gemini']), ['gemini']);
      assert.match(meters.refusal(id), /claude@lake's plan limit is used up/);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'))[id];
      for (const status of [{ ...fixture.signIn, orgId: 'green-pine' }, undefined]) {
        claudeAccount(id, status);
        assert.deepEqual(meters.rank([id, 'gemini']), [id, 'gemini']);
        assert.equal(meters.refusal(id), undefined);
        assert.equal(meters.overage(id), false);
        assert.equal(plan.usageFor(meters, id, undefined, observed).used, null);
      }
      claudeAccount(id, fixture.signIn);
      delete saved.latest.account;
      delete saved.latest.read_at;
      fs.writeFileSync(file, JSON.stringify({ [id]: { latest: saved.latest, blocks: { seven_day: { reset } } } }));
      assert.match(meters.describe(id), /account unknown/);
      assert.deepEqual(meters.rank([id, 'gemini']), [id, 'gemini']);
      assert.equal(meters.refusal(id), undefined);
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

    {
      const repo = path.join(home, 'spec-stop');
      fs.mkdirSync(repo);
      const git = (...args) => spawnSync('git', args, { cwd: repo, env: { ...env, GIT_AUTHOR_NAME: 'Blue Lake', GIT_AUTHOR_EMAIL: 'blue@example.invalid',
        GIT_COMMITTER_NAME: 'Blue Lake', GIT_COMMITTER_EMAIL: 'blue@example.invalid' }, encoding: 'utf8' });
      assert.equal(git('init', '-q').status, 0);
      fs.writeFileSync(path.join(repo, 'README.md'), 'Blue Lake Supply\n');
      assert.equal(git('add', '.').status, 0);
      assert.equal(git('commit', '-q', '-m', 'start').status, 0);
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
      `, { FAKE_CLAUDE_USAGE: JSON.stringify(claude), FAKE_REPO: repo });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, message);
      ok('a spec stop in the same turn as a usage stop still shows the usage message');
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
          if (require('node:path').basename(file) === 'owner') process.exit(42);
        };
        require('./lib/usage').createUsage().allowOverage('claude', true);
      \`]);
      assert.equal(child.status, 42, String(child.stderr));
      const store = require('./lib/usage').createUsage();
      const owner = require('node:path').join(file + '.lock', 'owner');
      const ended = JSON.parse(fs.readFileSync(owner, 'utf8'));
      fs.writeFileSync(owner, JSON.stringify({ ...ended, pid: process.pid }));
      assert.throws(() => store.allowOverage('claude', false), /still held/);
      fs.writeFileSync(owner, JSON.stringify(ended));
      store.allowOverage('claude', false);
      assert.equal(JSON.parse(fs.readFileSync(file)).claude.allow_overage, false);
      assert.equal(fs.existsSync(file + '.lock'), false);
    `);
    assert.equal(result.status, 0, result.stderr);
    fs.unlinkSync(file);
    ok('a usage writer recovers a lock left by an exited process');

    {
      const first = run(match, { FAKE_CLAUDE_USAGE: JSON.stringify(claude), FAKE_CLAUDE_PLAN: 'max' });
      assert.match(first.stderr, message);
      const switched = run(['--no-history', ...match], { FAKE_CLAUDE_PLAN: 'team' });
      assert.equal(switched.status, 0, 'Team must not inherit the Max limit: ' + switched.stderr);
      assert.equal(JSON.parse(fs.readFileSync(file)).claude.latest.account, 'Max');
      assert.match(run(['usage']).stderr, /read 0 min ago, Max/);
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /blue-lake/);
      for (const org of ['green-pine', '']) {
        const other = run(['--no-history', ...match], { FAKE_CLAUDE_ORG: org });
        assert.equal(other.status, 0, other.stderr);
      }
      assert.match(run(['--no-history', ...match]).stderr, message);
      fs.unlinkSync(file);
      ok('switching the default Claude sign-in from Max to Team leaves the Max limit behind');
    }
    result = run(['--no-history', ...match], { FAKE_CLAUDE_USAGE: JSON.stringify(claude) });
    assert.match(result.stderr, message);
    assert.match(result.stderr, /1 turn ·/);
    assert.equal(fs.existsSync(file), false);
    ok('a Claude overage event stops a no-history match after the current turn without saving usage');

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
    const saved = fs.readFileSync(file, 'utf8');
    result = run(['--no-history', ...match], { FAKE_HISTORY_ROLLOUT: '1' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
    result = run(match, { FAKE_HISTORY_ROLLOUT: '1' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).codex.latest.windows[0].used, 24);
    const reading = JSON.parse(fs.readFileSync(file, 'utf8')).codex.latest;
    assert.equal(Date.parse(reading.read_at), reading.observedAt);
    assert.equal(reading.account, 'account unknown');
    ok('Codex rollout-only usage is collected and no-history leaves an existing usage file untouched');

    assert.equal(run(['players', 'overage', 'claude', 'off']).status, 0);
    const store = createUsage({ home });
    const expired = structuredClone(claude);
    expired.rate_limit_info.resetsAt = expired.rate_limit_info.unifiedWindows.seven_day.resetsAt = reset - 7200;
    claudeAccount('claude', fixture.signIn);
    store.observe('claude', expired);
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
    for (const id of ['claude@blocked', 'claude@also-blocked']) claudeAccount(id, fixture.signIn);
    store.observe('claude@blocked', denied);
    assert.match(store.refusal('claude@blocked'), /more turns would bill paid extra usage/);
    denied.rate_limit_info.overageStatus = 'rejected';
    denied.rate_limit_info.overageInUse = true;
    store.observe('claude@also-blocked', denied);
    assert.ok(store.refusal('claude@also-blocked'));

    assert.equal(observation('codex', codex).windows.length, 2);
    assert.equal(observation('codex', codex.payload).windows[0].used, 90);
    const rankTest = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const { usageRank } = require('./lib/usage');
      const players = ['claude@blocked', 'codex', 'gemini', 'claude', 'claude@also-blocked'];
      const { claudeAccount } = require('./lib/usage');
      for (const id of players.filter(name => name.startsWith('claude'))) claudeAccount(id, require('./test/fixtures/player-usage.json').signIn);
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
        try { require('node:sqlite'); } catch (error) {
          if (error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') process.exit(77);
          throw error;
        }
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
        cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 15000 });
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
