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
  claude.prompt = 'private task';
  const codex = structuredClone(fixture.codex);
  codex.payload.rate_limits.primary.resets_at = codex.payload.rate_limits.secondary.resets_at = reset;
  const message = /Claude's plan limit is used up until .+ and more turns would bill paid extra usage\. Say if you want to allow it\./;

  try {
    const { createUsage, observation, claudeAccount } = require('../lib/usage');
    const gate = createUsage({ home });
    const seed = (used, age = 0, id = 'claude') => gate.observe(id, { type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', unifiedWindows: {
        seven_day: { utilization: used / 100, resetsAt: reset }, five_hour: { utilization: 0.25, resetsAt: reset }
      } } }, Date.now() - age);
    const limit = /Claude is at 80% of its weekly limit\. Use codex or gemini, or wait until /;
    assert.match(gate.budget('claude').warning, /weekly usage is unknown/);
    const partial = { type: 'rate_limit_event', rate_limit_info: {
      status: 'allowed', rateLimitType: 'five_hour', utilization: 0.15, resetsAt: reset
    } };
    const checks = {
      nullLatest() {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify({ claude: { latest: null } }), { mode: 0o600 });
        assert.equal(gate.budget('claude').seven_day, null);
        seed(80);
        assert.match(createUsage({ home }).refusal('claude'), limit);
      },
      unverified() {
        claudeAccount('claude', { ...fixture.signIn, orgId: '' });
        seed(80);
        gate.observe('claude', partial);
        const denied = run(match, { FAKE_CLAUDE_ORG: '' });
        assert.match(denied.stderr, limit);
        assert.equal(denied.status, 1);
        assert.ok(gate.hasWeeklyCap());
        assert.equal(gate.budget('claude@alias').seven_day, null);
        claudeAccount('claude', fixture.signIn);
        assert.equal(createUsage({ home }).budget('claude').seven_day, null);
        gate.observe('claude', partial);
        require('../lib/usage').withAccounts(() => {
          gate.observe('claude', partial);
          assert.match(gate.refusal('claude'), limit);
        });
        assert.equal(gate.budget('claude').seven_day, null);
      },
      identity() {
        const signIn = { ...fixture.signIn, orgId: '', email: 'one@example.test' };
        claudeAccount('claude', signIn);
        seed(80);
        const probe = email => {
          const denied = run(match, { FAKE_CLAUDE_ORG: '', FAKE_CLAUDE_EMAIL: email });
          assert.match(denied.stderr, limit);
          assert.equal(denied.status, 1);
        };
        probe(' One@EXAMPLE.test ');
        claudeAccount('claude', { ...signIn, email: 'café@example.test' });
        assert.equal(gate.budget('claude').seven_day, null);
        seed(80);
        probe('CAFE\u0301@example.test');
        probe('ONE@example.test');
        claudeAccount('claude', { ...signIn, accountId: 'first', orgId: 'shared' });
        assert.equal(gate.budget('claude').seven_day, null);
        seed(80);
        claudeAccount('claude', { ...signIn, accountId: 'second', orgId: 'shared' });
        assert.equal(gate.budget('claude').seven_day, null);
        claudeAccount('claude@alias', { ...fixture.signIn, accountId: 'first', email: 'other@example.test' });
        assert.match(gate.refusal('claude@alias'), /80%/);
      },
      switch() {
        claudeAccount('claude', { ...fixture.signIn, orgId: '', email: 'one@example.test' });
        seed(80);
        gate.observe('claude', partial);
        assert.match(gate.refusal('claude'), limit);
        const ephemeral = createUsage({ home, memoryOnly: true });
        ephemeral.observe('claude', { type: 'rate_limit_event', rate_limit_info: {
          status: 'allowed', rateLimitType: 'seven_day', utilization: 0.8
        } });
        assert.match(ephemeral.refusal('claude'), limit);
        claudeAccount('claude', { ...fixture.signIn, orgId: '', email: 'two@example.test' });
        ephemeral.observe('claude', partial);
        assert.equal(ephemeral.budget('claude').seven_day, null);
        gate.observe('claude', partial);
        assert.equal(gate.budget('claude').seven_day, null);
        claudeAccount('claude', { ...fixture.signIn, orgId: '', email: 'one@example.test' });
        assert.match(createUsage({ home }).refusal('claude'), limit);
        assert.match(ephemeral.refusal('claude'), limit);
        claudeAccount('claude', fixture.signIn);
        gate.observe('claude', partial);
        assert.equal(gate.budget('claude').seven_day, null);
        seed(80);
        claudeAccount('claude@alias', fixture.signIn);
        assert.match(gate.refusal('claude@alias'), /80%/);
        claudeAccount('claude@alias', { ...fixture.signIn, subscriptionType: undefined });
        assert.match(gate.refusal('claude@alias'), /80%/);
        claudeAccount('claude', { ...fixture.signIn, orgId: 'other' });
        gate.observe('claude', partial);
        assert.equal(gate.budget('claude').seven_day, null);
        claudeAccount('claude', fixture.signIn);
        assert.match(gate.refusal('claude'), limit);
        const idHash = gate.entry('claude').latest.accountId;
        fs.writeFileSync(file, JSON.stringify({
          claude: { latest: { observedAt: Date.now() - 60000, account: 'Max', accountId: idHash,
            windows: [{ name: 'seven_day', used: 50, reset }] } },
          'claude@work': { latest: { observedAt: Date.now(), account: 'Max', accountId: idHash,
            windows: [{ name: 'seven_day', used: 80, reset }] } }
        }), { mode: 0o600 });
        assert.match(gate.refusal('claude'), limit);
        const legacy = fs.readFileSync(file);
        gate.observe('claude', partial);
        assert.match(createUsage({ home }).refusal('claude'), limit, 'first write through older alias');

        const split = JSON.parse(legacy);
        split.claude.latest.observedAt = Date.now() + 1;
        split.claude.latest.windows = [{ name: 'five_hour', used: 15, reset }];
        fs.writeFileSync(file, JSON.stringify(split));
        assert.match(gate.refusal('claude'), limit, 'newest event only reports five-hour usage');
        assert.equal(gate.budget('claude').five_hour.used, 15);
        claudeAccount('claude', { ...fixture.signIn, orgId: 'other' });
        gate.observe('claude', partial);
        assert.equal(gate.budget('claude').seven_day, null);
        claudeAccount('claude', fixture.signIn);
        assert.match(gate.refusal('claude'), limit, 'switching back preserves the newest weekly reading');
      },
      flag() {
        claudeAccount('claude', fixture.signIn);
        seed(80);
        for (const flags of [[], ['--code']]) {
          const denied = run(['--live-check', ...flags, ...match]);
          assert.equal(denied.status, 2, denied.stderr);
          assert.match(denied.stderr, /Unknown option --live-check/);
        }
        assert.equal(fs.existsSync(path.join(state, 'args.log')), false);
      },
      json() {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, '{', { mode: 0o600 });
        const bad = run(['usage', '--json']);
        assert.deepEqual(JSON.parse(bad.stdout), { error: 'Invalid spar usage file.' });
        assert.equal(bad.status, 2);
      },
      stop() {
        claudeAccount('claude', fixture.signIn);
        seed(80);
        const stopped = script(`
          const assert = require('node:assert/strict');
          require('./lib/usage').claudeAccount('claude', require('./test/fixtures/player-usage.json').signIn);
          assert.rejects(require('./lib/run').runCli('claude', [], { playerId: 'claude' }), { code: 'weekly_cap' });
        `);
        assert.equal(stopped.status, 0, stopped.stderr);
      }
    };
    for (const check of Object.values(checks)) {
      check();
      fs.rmSync(file, { force: true });
    }
    claudeAccount('claude', fixture.signIn);
    seed(80, 7 * 3600000);
    assert.match(gate.refusal('claude'), limit);
    assert.match(gate.refusal('claude'), /unknown/);
    gate.observe('claude', partial);
    assert.equal(gate.budget('claude').five_hour.used, 15);
    const cached = gate.entry('claude');
    assert.ok(cached.latest.accountId);
    assert.equal(cached.previousWindows.seven_day.accountId, cached.latest.accountId);
    assert.doesNotMatch(JSON.stringify(gate.budget('claude')), /accountId/);
    assert.match(gate.refusal('claude'), /unknown/);
    assert.match(gate.refusal('claude'), limit);
    seed(80);
    if (process.platform === 'darwin') {
      const safe = fs.mkdtempSync(path.join(__dirname, '.home-'));
      try {
        fs.mkdirSync(path.join(safe, '.spar'), { mode: 0o700 });
        fs.copyFileSync(file, path.join(safe, '.spar', 'usage.json'));
        assert.equal(spawnSync('git', ['init', '-q', state], { env }).status, 0);
        const build = run(['--code', ...match], { HOME: safe, USERPROFILE: safe,
          CLAUDE_CONFIG_DIR: path.join(safe, 'claude'), CODEX_HOME: path.join(safe, 'codex') });
        assert.equal(build.status, 1, build.stderr);
        assert.match(build.stderr, limit);
        assert.equal(fs.existsSync(path.join(state, 'args.log')), false);
      } finally { fs.rmSync(safe, { recursive: true, force: true }); }
    }
    for (const flags of [[], ['--left', 'claude:opus'], ['--right', 'claude', '--left', 'codex']]) {
      const refused = run([...flags, ...match]);
      assert.equal(refused.status, 1, refused.stderr);
      assert.match(refused.stderr, limit);
      assert.equal(fs.existsSync(path.join(state, 'args.log')), false);
    }
    // Give autoSeats one reachable local candidate without needing a loopback listener.
    const automatic = script(`
      const keys = require('./lib/api-keys');
      const players = require('./lib/players');
      const player = players.player;
      const inventory = keys.inventory;
      keys.inventory = provider => provider === 'local' ? [{ alias: 'pond' }] : inventory(provider);
      players.player = id => id !== 'local:pond' ? player(id) : {
        id, name: 'Pond', kind: 'local', auto: true, context_tokens: 32000,
        reachable: () => ({ done: Promise.resolve(true) }), busy: () => false,
        async probe() {}, async play() { return { text: 'Fixture draft' }; }
      };
      process.argv.splice(1, 0, require.resolve('./bin/spar'));
      require('./bin/spar');
    `, {}, ['--auto', '--turns', '1', 'Write a short note']);
    assert.equal(automatic.status, 0, automatic.stderr);
    assert.match(automatic.stderr, /Picked Pond/);
    assert.match(automatic.stderr, limit);
    assert.equal(fs.existsSync(path.join(state, 'args.log')), false);
    const planner = run(['plan', '--planner', 'claude', '--json', 'review work']);
    assert.equal(planner.status, 1, planner.stderr);
    assert.match(planner.stderr, limit);
    const planMixed = run(['plan', '--players', 'claude:opus,codex', '--json', 'review work'], {
      FAKE_REPLY: '<answer>[{"id":"p1","title":"Check","type":"writing","size":"small","brief":"Do it","depends":[],"player":"claude"}]</answer>'
    });
    assert.equal(planMixed.status, 0, planMixed.stderr);
    assert.doesNotMatch(planMixed.stderr, /claude model opus/);
    const planned = JSON.parse(planMixed.stdout);
    assert.equal(planned.planner, 'codex');
    assert.equal(planned.pieces[0].player, 'codex');
    assert.ok(planned.notices.some(line => limit.test(line)), JSON.stringify(planned.notices));
    assert.deepEqual(gate.rank(['claude', 'codex']), ['codex']);
    assert.deepEqual(gate.rank(['claude', 'anthropic:claude-fable-5-2']), ['anthropic:claude-fable-5-2']);
    assert.equal(gate.refusal('anthropic:fable'), undefined);
    assert.equal(gate.refusal('anthropic:claude-fable-5-2'), undefined);
    claudeAccount('claude', fixture.signIn);
    seed(80);
    const verifiedModel = run(['--left', 'claude:opus', ...match]);
    assert.equal(verifiedModel.status, 1, verifiedModel.stderr);
    assert.match(verifiedModel.stderr, limit);
    assert.doesNotMatch(verifiedModel.stderr, /claude model opus/);
    seed(80);
    const json = JSON.parse(run(['usage', '--json']).stdout);
    assert.equal(json.claude.seven_day.used, 80);
    assert.equal(json.claude.five_hour.used, 25);
    const switchedJson = run(['usage', '--json'], { FAKE_CLAUDE_ORG: 'other' });
    assert.equal(JSON.parse(switchedJson.stdout).claude.seven_day, null);
    assert.match(run(['status']).stderr, /seven_day 80% used.*five_hour 25% used/);
    const approved = run(['players', 'check', 'claude']);
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(fs.readFileSync(path.join(state, 'args.log'), 'utf8'), /^claude /m);
    assert.equal(run(['players', 'check', 'claude', 'arbitrary work']).status, 2);
    assert.match(run(match).stderr, limit);
    fs.unlinkSync(file);
    seed(79, 7 * 3600000);
    const low = run(match);
    assert.equal(low.status, 0, low.stderr);
    assert.match(low.stderr, /weekly usage is unknown/);
    seed(79);
    assert.equal(gate.refusal('claude'), undefined);
    const fresh = run(match);
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.doesNotMatch(fresh.stderr, /weekly usage is unknown/);
    assert.equal(run(['players', 'add', 'claude', 'business']).status, 0);
    claudeAccount('claude@business', fixture.signIn);
    seed(80, 0, 'claude@business');
    assert.match(run(['--left', 'claude@business:fable', ...match]).stderr, /claude@business is at 80%/);
    fs.unlinkSync(file);
    fs.rmSync(state, { recursive: true });
    fs.mkdirSync(state);
    ok('weekly Claude budget across terminal, code, automatic and named model routes');
    const allowed = { type: 'rate_limit_event', rate_limit_info: {
      status: 'allowed', rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 1.05 } }
    } };
    const observed = Date.now();
    {
      // Isolate the paid-overage checks from the independent weekly gate.
      const meters = createUsage({ home, now: () => observed });
      const overage = structuredClone(claude);
      overage.rate_limit_info.unifiedWindows.seven_day.utilization = 0.79;
      const id = 'claude@lake';
      claudeAccount(id, fixture.signIn);
      const old = observed - 11 * 3600000;
      meters.observe(id, claude, old);
      assert.match(createUsage({ home }).refusal(id), /weekly limit/);
      meters.observe(id, overage, old);
      assert.match(meters.describe(id), /read 11 h ago, Max, may be out of date/);
      assert.deepEqual(meters.rank([id, 'gemini']), [id, 'gemini']);
      assert.equal(meters.refusal(id), undefined);
      assert.equal(meters.overage(id), false);
      assert.equal(meters.stopped, undefined);
      const plan = require('../lib/plan');
      assert.equal(plan.usageFor(meters, id, undefined, observed).used, null);
      meters.observe(id, overage, observed - 7200000);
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
      assert.match(reader.refusal(id), /weekly limit/);
      assert.doesNotMatch(reader.refusal(id), /paid extra usage/);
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
        const logged = history.turns[0].attempts[0].claude_usage;
        assert.equal(logged.before.seven_day, null);
        assert.equal(logged.after.seven_day.used, 100);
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
      const switched = run(['--no-history', ...match], { FAKE_CLAUDE_PLAN: 'team', FAKE_CLAUDE_ORG: 'team-org' });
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
    assert.match(run(['players', 'list']).stderr, /seven_day 100% used, resets .+, on paid overage/);
    assert.match(run(['doctor']).stderr, /claude usage: seven_day 100% used, resets .+, on paid overage/);
    assert.match(run(['usage']).stderr, /seven_day 100% used, resets .+, on paid overage, read 0 min ago, Max/);
    ok('saved private usage blocks later turns and appears in list and doctor');

    assert.match(run(['players', 'check', 'claude']).stderr, message);
    assert.equal(run(['players', 'overage', 'claude', 'on']).status, 0);
    assert.match(run(match).stderr, /weekly limit/);
    seed(79);
    gate.observe('claude', { type: 'rate_limit_event', rate_limit_info: {
      status: 'allowed', rateLimitType: 'five_hour', utilization: 1, resetsAt: reset
    } });
    result = run(match, { FAKE_CLAUDE_USAGE: JSON.stringify(claude), FAKE_CODEX_USAGE: JSON.stringify(codex) });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /2 turns ·/);
    assert.doesNotMatch(result.stderr, message);
    assert.equal((result.stderr.match(/claude usage: five_hour 100% used, resets /g) ?? []).length, 1);
    assert.match(run(['players', 'list']).stderr, /primary \(300 min\) 90% used, resets .+, secondary \(10080 min\) 22% used, resets /);
    ok('Claude overage opt-in continues play, and Codex usage and near-limit notices are shown');

    assert.match(run(match).stderr, /weekly limit/);
    seed(79);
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
    for (const id of ['claude@blocked', 'claude@also-blocked']) claudeAccount(id, { ...fixture.signIn, orgId: id });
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
      for (const id of players.filter(name => name.startsWith('claude'))) claudeAccount(id, { ...require('./test/fixtures/player-usage.json').signIn, orgId: id === 'claude' ? 'blue-lake' : id });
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
          const cache = path.join(process.env.HOME, '.spar', 'usage.json');
          const original = fs.readFileSync(cache);
          const meters = require('./lib/usage').createUsage();
          const plan = await tool('plan_run', { project, task: 'Review work', players: ['claude'], turns: 1 });
          require('./lib/usage').claudeAccount('claude', require('./test/fixtures/player-usage.json').signIn);
          meters.observe('claude', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
            unifiedWindows: { seven_day: { utilization: 0.8 } } } });
          require('./lib/usage').claudeAccount('claude@business', require('./test/fixtures/player-usage.json').signIn);
          meters.observe('claude@business', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
            unifiedWindows: { seven_day: { utilization: 0.8 } } } });
          const log = path.join(process.env.FAKE_STATE, 'args.log');
          const before = fs.readFileSync(log, 'utf8');
          const remoteId = addAccount(db, 'remote', 'Remote caller');
          db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(remoteId, project, runScope);
          const client = { id: remoteId, approved: true, last_used: new Date().toISOString() };
          const activation = { mode: 'RUNS' };
          const config = { clients: [client] };
          const bridge = require('./lib/remote/bridge').createMcpHandler({
            activation, db, store: { state: () => activation, config: () => config, audit() {} }
          });
          const wire = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'spar_run', arguments: { project, task: 'Review work', players: ['claude'], turns: 1 } } });
          const pending = bridge.handle(client, wire, config, (status, body) => {
            assert.equal(status, 200);
            return JSON.parse(body).result;
          }, (status, body) => assert.fail(JSON.stringify(body)), undefined, undefined, undefined, () => ({}));
          const reply = await pending.afterLock();
          assert.equal(reply.isError, true, JSON.stringify(reply));
          assert.match(reply.content[0].text, /Claude is at 80%/);
          assert.equal(fs.readFileSync(log, 'utf8'), before);
          await assert.rejects(async () => tool('start_run', { plan_id: plan.plan_id }), /Claude is at 80%/);
          for (const remote of [false, true]) {
            const clients = new Map();
            addRunTools(db, { id: account }, clients, { remote });
            await assert.rejects(clients.get('spar_consult').run(params), /Claude is at 80% of its weekly limit/);
            await assert.rejects(clients.get('spar_consult').run({ project, player: 'claude@business:fable', question: 'Usage check' }), /claude@business is at 80% of its weekly limit/);
          }
          fs.writeFileSync(cache, original);
          const result = await consult();
          assert.equal(result.error_code, 'paid_overage');
          assert.ok(result.reply);
          assert.match(result.warnings[0], /more turns would bill paid extra usage/);
          await assert.rejects(tool('consult', params), /more turns would bill paid extra usage/);
          const listed = async () => (await tool('list_players', { project })).items.find(item => item.id === 'claude');
          assert.equal((await listed()).available, false);
          process.env.FAKE_CLAUDE_PLAN = 'team';
          process.env.FAKE_CLAUDE_ORG = 'team-org';
          const switched = await listed();
          assert.equal(switched.available, true);
          assert.equal(switched.account, 'Team');
          assert.doesNotMatch(switched.usage, /seven_day 100%/);
          delete process.env.FAKE_CLAUDE_PLAN;
          delete process.env.FAKE_CLAUDE_ORG;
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
