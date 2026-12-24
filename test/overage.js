'use strict';

// Paid extra usage of Claude: which turns may start, when a running turn is stopped, and what counts as
// spent. No real Claude runs here. Run it alone with: node test/overage.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { claudeAccount, createUsage } = require('../lib/usage');
const { createOverage } = require('../lib/overage');
const fixture = require('./fixtures/player-usage.json');

const reset = Math.floor(Date.now() / 1000) + 3600;
const event = (paid, used = paid ? 1 : 0.2) => ({ type: 'rate_limit_event', rate_limit_info: {
  status: paid ? 'rejected' : 'allowed', rateLimitType: 'five_hour', resetsAt: reset, isUsingOverage: paid,
  unifiedWindows: { five_hour: { utilization: used, resetsAt: reset } } } });
const ended = usd => ({ type: 'result', total_cost_usd: usd });
const signIn = (orgId, plan = 'max') => ({ ...fixture.signIn, orgId, subscriptionType: plan });
const keyOf = orgId => createHash('sha256').update(orgId).digest('hex');
const usedUp = /plan limit is used up/;
const match = ['--auto', '--turns', '2', 'private task'];

// A home folder of its own for each check, with the stand-in CLIs first on PATH.
function inHome(body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-overage-test-'));
  const state = path.join(home, 'fixture');
  fs.mkdirSync(state);
  const env = { ...process.env, HOME: home, USERPROFILE: home, FAKE_STATE: state, NO_COLOR: '1',
    PATH: [path.join(__dirname, 'fakes', 'bin'), process.env.PATH].join(path.delimiter),
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex') };
  delete env.SPAR_PLAYER;
  const read = name => JSON.parse(fs.readFileSync(path.join(home, '.spar', name + '.json'), 'utf8'));
  const log = path.join(state, 'args.log');
  try {
    return body({ home, state, read,
      money: options => createUsage({ home, ...options }),
      launches: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('claude ')) : [],
      run: (args, extra) => spawnSync(process.execPath, [path.join(__dirname, '../bin/spar.js'), ...args],
        { env: { ...env, ...extra }, cwd: state, encoding: 'utf8', timeout: 30000 }),
      script: (source, extra, args = []) => spawnSync(process.execPath, ['-e', source, '--', ...args],
        { env: { ...env, ...extra }, cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 30000 }) });
  } finally {
    for (const id of ['claude', 'claude@second']) claudeAccount(id);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

module.exports = function testOverage(ok) {
  inHome(({ script }) => {
    const result = script(`
      const children = require('node:child_process');
      const spawn = children.spawn;
      children.spawn = (command, args, options) => {
        if (command === 'taskkill' && args.includes('/T') && args.includes('/F')) killed = true;
        return spawn(command, args, options);
      };
      const { runCli } = require('./lib/run');
      const usage = require('./lib/usage').createUsage();
      const kill = process.kill, observe = usage.observe;
      let killed = false, stoppedBeforeSave = false;
      process.kill = (pid, signal) => {
        if (pid < 0 && signal === 'SIGKILL') killed = true;
        return kill(pid, signal);
      };
      usage.observe = (id, event) => {
        if (event.rate_limit_info?.isUsingOverage) stoppedBeforeSave = killed;
        observe(id, event);
      };
      runCli('claude', ['-p', '--output-format', 'stream-json'], {
        usage, playerId: 'claude', input: 'test', timeoutMs: 4000
      }).then(() => console.log(stoppedBeforeSave));
    `, { FAKE_CLAUDE_MOVE: JSON.stringify(event(true)) });
    assert.equal(result.stdout.trim(), 'true', result.stderr || 'kill the tree before waiting on storage');
    ok('the process tree stops before a usage or spending lock can delay it');
  });

  inHome(({ money, read, home }) => {
    for (const id of ['claude', 'claude@second']) claudeAccount(id, fixture.signIn);
    money().allowOverage('claude', true, 1e9);
    money().observe('claude', event(true));
    // This profile is allowed for the same subscription, and still has its own record with a larger amount.
    const usage = read('usage'), records = read('overage');
    usage['claude@second'] = { allow_overage: true, overage_account: keyOf(fixture.signIn.orgId) };
    records['claude@second'] = { limit: 5e9, spent: 2e8, holds: {} };
    fs.writeFileSync(path.join(home, '.spar', 'usage.json'), JSON.stringify(usage));
    fs.writeFileSync(path.join(home, '.spar', 'overage.json'), JSON.stringify(records));
    assert.deepEqual(money().paidTurn('claude@second').args, ['--max-budget-usd', '0.80']);
    ok('a legacy profile cannot raise a subscription limit when it joins');
  });

  // The record of the amount and the spending can be removed, or restored without it. Nothing is left then:
  // a used-up amount must never become a new one without the owner.
  const missing = /record of the spending is missing.*spar players overage claude on --amount <dollars>/;
  const spend = (money, usd) => {
    const turn = money().paidTurn('claude');
    turn.observe(event(true));
    turn.observe(ended(usd));
    turn.end();
  };
  for (const [used, usd] of [['used-up', 1], ['partly used', 0.4]]) {
    for (const memoryOnly of [false, true]) inHome(({ money, read, home, run, launches }) => {
      const label = `${used}${memoryOnly ? ', without history' : ''}`;
      claudeAccount('claude', fixture.signIn);
      money().allowOverage('claude', true, 1e9);
      money().observe('claude', event(true));
      spend(money, usd);
      fs.rmSync(path.join(home, '.spar', 'overage.json'));
      const usage = money({ memoryOnly });
      assert.equal(usage.needsBudget('claude'), false, label);
      assert.match(usage.paidTurn('claude').refusal ?? '', missing, label);
      assert.match(usage.refusal('claude') ?? '', missing, label);
      assert.match(usage.describe('claude'), /record of the spending is missing, nothing is left/, label);
      usage.observe('claude', event(true));
      assert.match(usage.stopped ?? '', missing, label);
      const flags = memoryOnly ? ['--no-history'] : [];
      const refused = run([...flags, ...match]);
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, missing, label);
      assert.match(run(['players', 'list']).stderr, /record of the spending is missing, nothing is left/, label);
      assert.deepEqual(launches(), [], label);
      assert.deepEqual(read('overage'), {}, 'no record and no hold');
      assert.equal(run(['players', 'overage', 'claude', 'on', '--amount', '2']).status, 0);
      assert.deepEqual(money().paidTurn('claude').args, ['--max-budget-usd', '2.00'], label);
      ok(`terminal${memoryOnly ? ' --no-history' : ''}: a ${used} amount whose record is removed has nothing left, until the owner allows a new one`);
    });
  }

  inHome(({ money, read, home }) => {
    claudeAccount('claude', signIn('maple'));
    claudeAccount('claude@second', signIn('birch'));
    for (const id of ['claude', 'claude@second']) money().allowOverage(id, true, 1e9);
    money().observe('claude', event(true));
    money().observe('claude@second', event(true));
    const records = read('overage');
    delete records[keyOf('maple')];
    fs.writeFileSync(path.join(home, '.spar', 'overage.json'), JSON.stringify(records));
    assert.match(money().paidTurn('claude').refusal ?? '', missing);
    assert.deepEqual(money().paidTurn('claude@second').args, ['--max-budget-usd', '1.00']);
    assert.equal(read('overage')[keyOf('maple')], undefined);
    ok('the record of one account removed: that account has nothing left, the other keeps its own');
  });

  // The record goes while a turn runs. The turn is counted, and it opens no new amount.
  for (const [label, held, cost, spent] of [['held, with a cost', true, 0.2, 2e8], ['held, cost unknown', true, undefined, 1e9],
    ['moved onto extra usage, with a cost', false, 0.2, 2e8], ['moved onto extra usage, cost unknown', false, undefined, 0]]) {
    inHome(({ money, read, home }) => {
      claudeAccount('claude', fixture.signIn);
      money().allowOverage('claude', true, 1e9);
      if (held) money().observe('claude', event(true));
      const usage = money(), turn = usage.paidTurn('claude');
      fs.rmSync(path.join(home, '.spar', 'overage.json'));
      usage.observe('claude', event(true));
      turn.observe(event(true));
      if (!held) assert.match(usage.stopped ?? '', missing, label);
      if (cost) turn.observe(ended(cost));
      turn.end();
      const record = read('overage')[keyOf(fixture.signIn.orgId)];
      // A turn that had no dollar limit and reported no cost stays unknown.
      assert.deepEqual(record, { limit: 0, spent, holds: {}, ...(!held && !cost && { unknown: true }) }, label);
      assert.match(money().paidTurn('claude').refusal ?? '', missing, label);
      assert.match(money().refusal('claude') ?? '', missing, label);
      money().allowOverage('claude', true, 2e9);
      assert.deepEqual(money().paidTurn('claude').args, ['--max-budget-usd', '2.00'], label);
      ok(`a turn whose record was removed (${label}) leaves nothing, and only the owner opens a new amount`);
    });
  }

  for (const [name, options] of [['desktop', { local: true }], ['remote', { remote: true }]]) inHome(({ script, home, money, launches }) => {
    claudeAccount('claude', fixture.signIn);
    money().allowOverage('claude', true, 1e9);
    money().observe('claude', event(true));
    spend(money, 1);
    fs.rmSync(path.join(home, '.spar', 'overage.json'));
    const result = script(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { setTimeout: delay } = require('node:timers/promises');
      try { require('node:sqlite'); } catch (error) {
        if (error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') process.exit(77);
        throw error;
      }
      const options = JSON.parse(process.argv[1]);
      const { openHub, addAccount, addProject } = require('./lib/hub/store');
      const { addRunTools, runScope, initialize } = require('./lib/hub/runs');
      const { recipes, probeFile } = require('./lib/connector-recipes');
      const db = openHub(path.join(process.env.HOME, 'connector-hub'));
      initialize(db);
      const account = addAccount(db, 'test', 'Caller');
      const project = addProject(db, 'Fixture', '');
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
      fs.mkdirSync(path.dirname(probeFile()), { recursive: true, mode: 0o700 });
      fs.writeFileSync(probeFile(), JSON.stringify([{ provider: 'claude', platform: process.platform,
        recipe: recipes.claude.id, version: 'fake-claude 1.0', passed: true }]), { mode: 0o600 });
      const tools = new Map();
      addRunTools(db, { id: account }, tools, { stops: new Set(), ...options });
      const tool = async (name, params) => tools.get('spar_' + name).run(params);
      (async () => {
        let answer;
        try {
          answer = await tool('consult', { project, player: 'claude', question: 'Compare spruce and birch' });
          for (let tries = 0; answer.run_id && tries < 200; tries++) {
            const result = await tool('get_run_result', { run_id: answer.run_id });
            if (result.status !== 'running') { answer = result; break; }
            await delay(30);
          }
        } catch (error) { answer = { error: error.message }; }
        assert.match(JSON.stringify(answer), /record of the spending is missing.*spar players overage claude on --amount/);
      })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.close());
    `, { FAKE_CLAUDE_AUTH_METHOD: 'claude.ai', SPAR_TEST_DISABLE_API_KEYCHAIN: '1', SPAR_TEST_DISABLE_AUTO_PROBE: '1' },
    [JSON.stringify(options)]);
    if (result.status === 77) return;
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(launches(), []);
    ok(`${name} connector: a removed record starts no Claude turn, and the answer names the command`);
  });

  // A turn of unknown cost is counted under a player ID, and that record later joins the account's total.
  const account = keyOf(fixture.signIn.orgId);
  const put = (home, records) => fs.writeFileSync(path.join(home, '.spar', 'overage.json'), JSON.stringify(records), { mode: 0o600 });
  const funded = { limit: 5e9, spent: 1e9, holds: {} };
  // As usage.js calls it, for a record that is still under the player ID.
  const count = (home, id, cost, hold = null) => createOverage({ home }).settle(id, id, hold, cost);
  const ready = (money, home, records) => {
    claudeAccount('claude', fixture.signIn);
    claudeAccount('claude@second', fixture.signIn);
    for (const id of ['claude', 'claude@second']) money().allowOverage(id, true, 5e9);
    money().observe('claude', event(true));
    put(home, records);
  };
  const nothing = (money, id, label) => {
    const command = new RegExp(`spar players overage ${id} on --amount <dollars>`);
    assert.match(money().refusal(id) ?? '', command, label);
    assert.match(money().paidTurn(id).refusal ?? '', command, label);
  };
  const renewed = (money, label) => {
    money().allowOverage('claude', true, 2e9);
    assert.deepEqual(money().paidTurn('claude').args, ['--max-budget-usd', '2.00'], label);
  };

  for (const [label, start] of [['no total', undefined], ['a total of its own', { limit: 1e9, spent: 0, holds: {} }]]) {
    inHome(({ money, read, home }) => {
      ready(money, home, start ? { claude: start } : {});
      count(home, 'claude');
      put(home, { ...read('overage'), [account]: funded });
      nothing(money, 'claude', label);
      assert.deepEqual(read('overage')[account].holds, {}, 'no hold');
      // Another turn saves the join. The mark stays with the account, for every player of it.
      createOverage({ home }).settle(account, 'claude', null, 1e8);
      assert.equal(read('overage').claude, undefined, label);
      assert.equal(read('overage')[account].unknown, true, label);
      nothing(money, 'claude', label);
      nothing(money, 'claude@second', label);
      renewed(money, label);
      assert.equal(read('overage')[account].unknown, undefined, label);
      ok(`a turn of unknown cost under a player ID with ${label} leaves nothing after it joins the account`);
    });
  }

  inHome(({ money, read, home }) => {
    ready(money, home, {});
    count(home, account);
    put(home, { ...read('overage'), claude: funded });
    nothing(money, 'claude', 'account unknown');
    createOverage({ home }).settle(account, 'claude', null, 1e8);
    assert.equal(read('overage')[account].unknown, true);
    nothing(money, 'claude@second', 'account unknown, third read');
    renewed(money, 'account unknown');
    ok('an account record of unknown cost stays used up when a funded player record joins it');
  });

  inHome(({ money, read, home }) => {
    ready(money, home, { [account]: funded });
    count(home, 'claude', 3e8);
    assert.equal(read('overage').claude.unknown, undefined);
    assert.deepEqual(money().paidTurn('claude').args, ['--max-budget-usd', '3.70']);
    ok('a known cost under a player ID joins the account as that amount');
  });

  inHome(({ money, read, home }) => {
    ready(money, home, { [account]: funded });
    count(home, 'claude', 3e8);
    count(home, 'claude@second');
    createOverage({ home }).settle(account, 'claude', null, 1e8);
    assert.equal(read('overage')[account].spent, 14e8, 'known costs add up');
    nothing(money, 'claude@second', 'the second player joins');
    createOverage({ home }).settle(account, 'claude@second', null, 1e8);
    nothing(money, 'claude', 'after the join of the second player was saved');
    renewed(money, 'several players');
    ok('of several players of one account, one unknown cost uses up the amount');
  });

  inHome(({ money, read, home }) => {
    ready(money, home, { [account]: funded });
    count(home, 'claude', undefined, { token: 'gone', amount: 5e8, uncapped: true });
    nothing(money, 'claude', 'a turn that had no dollar limit');
    put(home, { [account]: funded });
    count(home, 'claude', undefined, { token: 'gone', amount: 5e8 });
    assert.equal(read('overage').claude.unknown, undefined);
    assert.deepEqual(money().paidTurn('claude').args, ['--max-budget-usd', '3.50']);
    put(home, { [account]: { ...funded, unknown: false } });
    assert.throws(() => money().limit('claude'), /Invalid spar overage file/);
    ok('only a turn without a dollar limit is unknown, and the mark is true or missing');
  });

  // An earlier spar saved the permission without the subscription, and then the owner switched accounts.
  for (const memoryOnly of [false, true]) inHome(({ money, read, home, run, launches }) => {
    const again = /You allowed it in an earlier spar.*run: spar players overage claude on --amount/;
    fs.mkdirSync(path.join(home, '.spar'), { mode: 0o700 });
    fs.writeFileSync(path.join(home, '.spar', 'usage.json'), JSON.stringify({ claude: { allow_overage: true } }), { mode: 0o600 });
    claudeAccount('claude', signIn('birch'));
    assert.equal(money().paidTurn('claude'), undefined, 'a turn on the plan does not take the permission over');
    assert.equal(read('usage').claude.overage_account, undefined);
    const usage = money({ memoryOnly });
    usage.observe('claude', event(true));
    assert.match(usage.stopped ?? '', again);
    assert.equal(money().paidTurn('claude'), undefined);
    assert.match(money().refusal('claude') ?? '', again);
    const refused = run([...(memoryOnly ? ['--no-history'] : []), ...match], { FAKE_CLAUDE_ORG: 'birch' });
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, again);
    assert.deepEqual(launches(), []);
    assert.equal(fs.existsSync(path.join(home, '.spar', 'overage.json')), false, 'no money is touched');
    money().allowOverage('claude', true, 2e9);
    assert.deepEqual(money().paidTurn('claude').args, ['--max-budget-usd', '2.00']);
    ok(`terminal${memoryOnly ? ' --no-history' : ''}: a permission of an earlier spar does not move to the account that signs in, and works again after a renewal`);
  });

  // Two turns move onto extra usage together. The first one to do so holds all the money.
  for (const costs of [[1, undefined], [undefined, 1]]) for (const order of [[0, 1], [1, 0]]) inHome(({ money, read }) => {
    const label = JSON.stringify([costs.map(cost => cost ?? 'unknown'), order]);
    claudeAccount('claude', signIn('maple'));
    money().allowOverage('claude', true, 3e9);
    const turns = [money().paidTurn('claude'), money().paidTurn('claude')];
    money().observe('claude', event(true));
    for (const turn of turns) turn.observe(event(true));
    turns.forEach((turn, index) => { if (costs[index]) turn.observe(ended(costs[index])); });
    for (const index of order) {
      turns[index].end();
      assert.match(money().refusal('claude') ?? '', usedUp, label);
    }
    const { spent, holds } = read('overage')[keyOf('maple')];
    assert.ok(spent >= 3e9, `${label}: ${spent}`);
    assert.deepEqual(holds, {}, label);
    assert.match(money().paidTurn('claude').refusal ?? '', usedUp, label);
  });
  ok('two turns that move onto extra usage together use up the amount when one of them reports no cost, in any order');

  inHome(({ money, script }) => {
    claudeAccount('claude', signIn('maple'));
    money().allowOverage('claude', true, 3e9);
    const turn = money().paidTurn('claude');
    turn.observe(event(true));
    const lost = script(`
      const { claudeAccount, createUsage } = require('./lib/usage');
      const [signIn, paid] = JSON.parse(process.argv[1]);
      claudeAccount('claude', signIn);
      createUsage().paidTurn('claude').observe(paid);`, {}, [JSON.stringify([signIn('maple'), event(true)])]);
    assert.equal(lost.status, 0, lost.stderr);
    turn.observe(ended(1));
    turn.end();
    money().observe('claude', event(true));
    assert.match(money().refusal('claude') ?? '', /\$1\.00 spent, \$2\.00 set aside/);
    money().allowOverage('claude', true, 3e9);
    assert.equal(money().refusal('claude'), undefined, 'a new amount frees it');
    ok('a second paid turn whose process ended keeps the rest of the amount set aside');
  });

  inHome(({ money, read, home }) => {
    for (const id of ['claude', 'claude@second']) claudeAccount(id, signIn('maple'));
    money().allowOverage('claude', true, 2e9);
    const usage = read('usage');
    usage['claude@second'] = { allow_overage: true };
    fs.writeFileSync(path.join(home, '.spar', 'usage.json'), JSON.stringify(usage));
    fs.writeFileSync(path.join(home, '.spar', 'overage.json'), '{');
    money().allowOverage('claude', true, 2e9);
    money().observe('claude', event(true));
    assert.equal(money().paidTurn('claude@second'), undefined);
    assert.deepEqual(money().paidTurn('claude').args, ['--max-budget-usd', '2.00']);
    ok('after a repair a legacy profile of the same subscription does not use up the new amount');
  });

  inHome(({ money, home }) => {
    claudeAccount('claude', signIn('maple'));
    money().allowOverage('claude', true, 3e9);
    const usage = money(), turn = usage.paidTurn('claude'), file = path.join(home, '.spar', 'overage.json');
    usage.observe('claude', event(true));
    turn.observe(event(true));
    turn.observe(ended(1));
    const rename = fs.renameSync;
    // The cost is saved, and the file is damaged right after that.
    fs.renameSync = (from, to) => { rename(from, to); if (String(to) === file) fs.writeFileSync(file, '{'); };
    try { turn.end(); } finally { fs.renameSync = rename; }
    assert.match(usage.stopped ?? '', /^Invalid spar overage file/);
    ok('a record that cannot be read after a turn was counted is not reported as an uncounted turn');
  });

  inHome(({ money, run }) => {
    claudeAccount('claude', fixture.signIn);
    money().allowOverage('claude', true);
    money().observe('claude', event(true));
    money().paidTurn('claude');
    const result = run(['players', 'overage', 'claude', 'on']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout + result.stderr, /set aside for a turn that is still running\. If no turn runs, restart spar/);
    ok('terminal: a new amount that keeps a hold says how to free it');
  });

  inHome(({ money }) => {
    claudeAccount('claude@second', signIn('maple'));
    claudeAccount('claude');
    assert.equal(money().overage('claude'), false);
    money().observe('claude@second', event(true));
    assert.equal(money().overage('claude'), true, 'it can be the same subscription');
    claudeAccount('claude', signIn('birch'));
    assert.equal(money().overage('claude'), false, 'another subscription is free');
    ok('automatic choice: while the sign-in is unknown, a block of another profile keeps the player out');
  });

  inHome(({ home, money, run, launches }) => {
    fs.mkdirSync(path.join(home, '.spar', 'profiles', 'claude-second'), { recursive: true, mode: 0o700 });
    claudeAccount('claude', fixture.signIn);
    claudeAccount('claude@second', signIn('birch'));
    const weekly = event(false);
    weekly.rate_limit_info.unifiedWindows.seven_day = { utilization: 0.95, resetsAt: reset };
    money().observe('claude', weekly);
    money().allowOverage('claude@second', true, 3e9);
    money().observe('claude@second', event(true));
    const play = () => run(match, { FAKE_SECOND_ORG: 'birch', FAKE_SIGNED_OUT: 'agy' });
    const first = play();
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, /weekly limit.*Playing:/);
    assert.deepEqual(launches(), []);
    money().clearBlock('claude@second');
    const second = play();
    assert.match(second.stderr, /Playing: .*claude@second/, second.stderr);
    assert.equal(launches().length, 1);
    ok('terminal: automatic replacement of a capped Claude excludes an allowed paid profile until its block clears');
  });

  // Every launch names the CLI "claude". The path of the program is given apart, so it cannot skip the stop.
  inHome(({ script }) => {
    const result = script(`
      require('./lib/run').runCli('claude', ['-p', '--output-format', 'stream-json'], {
        playerId: 'claude', input: 'test', timeoutMs: 8000, launch: { command: process.execPath, prefix: [process.argv[1]] }
      }).then(result => console.log(Boolean(result.paidStop)));
    `, { FAKE_CLAUDE_MOVE: JSON.stringify(event(true)) }, [path.join(__dirname, 'fakes', 'claude-cli.js')]);
    assert.equal(result.stdout.trim(), 'true', result.stderr);
    ok('a launch by the full path of Claude Code is stopped on paid extra usage too');
  });

  inHome(({ money, read, home }) => {
    claudeAccount('claude', fixture.signIn);
    money().allowOverage('claude', true);
    money().observe('claude', event(true));
    money().paidTurn('claude');
    const records = read('overage');
    Object.values(records[keyOf(fixture.signIn.orgId)].holds)[0].started_at -= 86400001;
    fs.writeFileSync(path.join(home, '.spar', 'overage.json'), JSON.stringify(records));
    money().allowOverage('claude', true);
    assert.match(money().refusal('claude') ?? '', /set aside/);
    ok('a clock jump during renewal cannot release a live hold');

    // The computer's name changed since the hold was taken, so spar cannot check its process.
    for (const [hours, kept] of [[1, 1], [25, 0]]) {
      const saved = read('overage');
      saved[keyOf(fixture.signIn.orgId)].holds = { lost: { amount: 1e9, pid: 1, scope: 'old-name', started_at: Date.now() - hours * 3600000 } };
      fs.writeFileSync(path.join(home, '.spar', 'overage.json'), JSON.stringify(saved));
      money().allowOverage('claude', true);
      assert.equal(Object.keys(read('overage')[keyOf(fixture.signIn.orgId)].holds).length, kept, `${hours} h`);
    }
    ok('a new amount frees a hold that spar cannot check after a day, and not before');
  });

  inHome(({ money, run }) => {
    claudeAccount('claude');
    assert.throws(() => money().allowOverage('claude', true), /verify.*subscription/);
    const result = run(['players', 'overage', 'claude', 'on'], { FAKE_CLAUDE_ORG: '' });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /verify.*subscription/);
    ok('terminal refuses to allow spending without a verified subscription');
  });

  inHome(({ money }) => {
    claudeAccount('claude', fixture.signIn);
    money().allowOverage('claude', true);
    money().observe('claude', event(true));
    claudeAccount('claude');
    assert.match(money().refusal('claude') ?? '', usedUp);
    assert.equal(money().paidTurn('claude'), undefined);
    ok('an unreadable sign-in cannot spend another account’s allowance');
  });

  inHome(({ money, read }) => {
    claudeAccount('claude', fixture.signIn);
    money().allowOverage('claude', true, 3e9);
    const turn = money().paidTurn('claude');
    turn.observe(event(true));
    turn.observe(ended(0));
    turn.end();
    assert.equal(read('overage')[keyOf(fixture.signIn.orgId)].spent, 3e9);
    ok('a turn moving onto extra usage with zero cost consumes the remaining allowance');
  });

  inHome(({ money }) => {
    claudeAccount('claude', signIn('maple'));
    claudeAccount('claude@second', signIn('maple'));
    money({ memoryOnly: true }).observe('claude', event(true));
    for (const id of ['claude', 'claude@second']) {
      money().allowOverage(id, true, 2e9);
      assert.equal(money().refusal(id), undefined, 'allowed, so it may play when it is named');
      assert.equal(money().overage(id), true, id + ' is not for an automatic pick');
    }
    money().observe('claude', event(false));
    for (const id of ['claude', 'claude@second']) assert.equal(money().overage(id), false);
    ok('automatic choice: a block of a no-history match or of another profile keeps an allowed player out');
  });

  for (const memoryOnly of [false, true]) inHome(({ money }) => {
    claudeAccount('claude', signIn('maple'));
    let time = Date.now();
    const now = () => time;
    const early = money({ now, memoryOnly });
    money({ now: () => time + 60000 }).observe('claude', event(false));
    early.observe('claude', event(true));
    assert.match(early.stopped, usedUp);
    time += 120000;
    assert.match(money({ now }).refusal('claude') ?? '', usedUp);
    ok(`a paid turn is saved as a block also when another process read usage later${memoryOnly ? ', without history' : ''}`);
  });

  inHome(({ money, read, home }) => {
    const as = plan => claudeAccount('claude', signIn('maple', plan));
    for (const plan of ['max', 'team']) { as(plan); money().observe('claude', event(true)); }
    assert.equal(Object.keys(read('usage').claude.blocks).length, 2);
    for (const plan of ['max', 'team']) { as(plan); assert.match(money().refusal('claude') ?? '', usedUp, plan); }
    money().observe('claude', event(false));
    assert.equal(money().refusal('claude'), undefined, 'a good reading of Team ends the block of Team');
    as('max');
    assert.match(money().refusal('claude') ?? '', usedUp, 'and not the one of Max');
    // An earlier spar named a block by its window and account only.
    const file = path.join(home, '.spar', 'usage.json');
    const saved = read('usage');
    const [block] = Object.values(saved.claude.blocks);
    saved.claude.blocks = { [`five_hour ${keyOf('maple')}`]: block };
    fs.writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    assert.match(money().refusal('claude') ?? '', usedUp, 'an old record still counts');
    as('team');
    money().observe('claude', event(true));
    as('max');
    assert.match(money().refusal('claude') ?? '', usedUp, 'an old record is not replaced by another plan');
    money().observe('claude', event(false));
    assert.equal(money().refusal('claude'), undefined, 'and a good reading of its own plan ends it');
    ok('Max and Team of one organization keep separate blocks, and old records still count');
  });

  for (const memoryOnly of [false, true]) inHome(({ money, run, launches }) => {
    claudeAccount('claude');
    const usage = money({ memoryOnly });
    usage.observe('claude', event(true));
    claudeAccount('claude', fixture.signIn);
    for (const store of [usage, money()]) {
      assert.match(store.refusal('claude') ?? '', usedUp);
      assert.deepEqual(store.rank(['claude', 'codex']), ['codex']);
    }
    for (const args of [match, ['--no-history', ...match]]) {
      const result = run(args);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, usedUp);
    }
    assert.deepEqual(launches(), []);
    ok(`terminal: a block without an account counts after sign-in${memoryOnly ? ', from --no-history' : ''}`);
  });

  inHome(({ money, read }) => {
    claudeAccount('claude', signIn('maple'));
    claudeAccount('claude@second', signIn('maple'));
    const one = money(), two = money(), limit = 2e9;
    const record = () => read('overage')[keyOf('maple')];
    const total = () => record().spent + Object.values(record().holds).reduce((sum, hold) => sum + hold.amount, 0);
    one.observe('claude', event(true));
    one.allowOverage('claude', true, limit);
    two.allowOverage('claude@second', true, limit);
    assert.deepEqual(Object.keys(read('overage')), [keyOf('maple')], 'one record for one subscription');
    const running = one.paidTurn('claude');
    assert.deepEqual(running.args, ['--max-budget-usd', '2.00']);
    assert.match(two.paidTurn('claude@second').refusal, /set aside/);
    assert.ok(total() <= limit);
    // A new amount while that turn runs must not hand out the same dollars again.
    for (const id of ['claude', 'claude@second']) {
      money().allowOverage(id, true, limit);
      assert.equal(Object.keys(record().holds).length, 1);
      assert.match(money().paidTurn(id).refusal, /set aside/);
    }
    running.observe(ended(0.5));
    running.end();
    assert.deepEqual([record().spent, record().holds], [5e8, {}]);
    assert.deepEqual(two.paidTurn('claude@second').args, ['--max-budget-usd', '1.50'], 'the other profile gets what is left');
    ok('profiles of one subscription share one amount, and a new amount keeps the hold of a running turn');

    claudeAccount('claude', signIn('birch'));
    one.observe('claude', event(true));
    assert.match(one.refusal('claude') ?? '', /Say if you want to allow it/, 'the permission was for another subscription');
    assert.equal(one.paidTurn('claude'), undefined);
    ok('the permission does not move to another subscription');
  });

  inHome(({ money, read, script }) => {
    claudeAccount('claude', signIn('maple'));
    money().observe('claude', event(true));
    money().allowOverage('claude', true, 2e9);
    const dead = script(`
      const { claudeAccount, createUsage } = require('./lib/usage');
      claudeAccount('claude', ${JSON.stringify(signIn('maple'))});
      console.log(createUsage().paidTurn('claude').args.join(' '));`);
    assert.equal(dead.stdout.trim(), '--max-budget-usd 2.00', dead.stderr);
    assert.match(money().refusal('claude'), /set aside/);
    money().allowOverage('claude', true, 2e9);
    assert.deepEqual(read('overage')[keyOf('maple')].holds, {});
    ok('a new amount frees the hold of a process that ended');

    const record = () => read('overage')[keyOf('maple')];
    for (const cost of [0, undefined, -1]) {
      money().allowOverage('claude', true, 2e9);
      const turn = money().paidTurn('claude');
      turn.sent();
      turn.observe(event(true));
      turn.observe(ended(cost));
      turn.end();
      assert.deepEqual([record().spent, record().holds], [2e9, {}], String(cost));
    }
    ok('a billed turn that reports no cost or 0 counts as the whole hold');

    for (const [name, prepare, holds] of [
      ['never sent', () => {}, 0],
      ['sent', turn => turn.sent(), 1],
      ['started', turn => { turn.sent(); turn.observe({ type: 'system', subtype: 'init' }); }, 1],
    ]) {
      money().allowOverage('claude', true, 2e9);
      const turn = money().paidTurn('claude');
      prepare(turn);
      turn.exit();
      assert.equal(Object.keys(record().holds).length, holds, name);
      turn.end({ sent: false });
      assert.equal(Object.keys(record().holds).length, 0);
    }
    ok('when spar exits, only a turn whose prompt was never sent gives its money back');
  });

  inHome(({ money, script, state, read }) => {
    claudeAccount('claude', fixture.signIn);
    money().allowOverage('claude', true, 2e9);
    money().observe('claude', event(true));
    // The fixture emits init alone and waits before the first text.
    const pause = path.join(state, 'init.json');
    fs.writeFileSync(pause, JSON.stringify({ text: [] }));
    const result = script(`
      const { runCli } = require('./lib/run');
      require('./lib/usage').claudeAccount('claude', ${JSON.stringify(fixture.signIn)});
      runCli('claude', ['-p', '--output-format', 'stream-json'], {
        input: 'test', playerId: 'claude', timeoutMs: 4000,
        onData(chunk) {
          const event = JSON.parse(chunk);
          if (event.type === 'system' && event.subtype === 'init') process.exit(130);
        }
      });
    `, { FAKE_CONNECTOR_BREACH_FILE: pause });
    assert.equal(result.status, 130, result.stderr);
    const record = Object.values(read('overage'))[0];
    assert.deepEqual(Object.values(record.holds).map(hold => hold.amount), [2e9]);
    ok('exiting after Claude init keeps the full hold for the sent prompt');
  });

  // The stand-in writes text, moves onto paid extra usage and hangs. It never ends by itself.
  const live = (count, allowed, reported = false) => inHome(({ script, state, read, money, launches }) => {
    claudeAccount('claude', fixture.signIn);
    if (allowed) money().allowOverage('claude', true, 3e9);
    const result = script(`
      const { AGENTS } = require('./lib/agents');
      const { claudeAccount, createUsage } = require('./lib/usage');
      const [signIn, count] = JSON.parse(process.argv[1]);
      claudeAccount('claude', signIn);
      const play = usage => AGENTS.claude.play({ prompt: 'private task', cwd: process.env.FAKE_STATE, web: false, usage, timeoutMs: 15000 });
      (async () => {
        const stores = Array.from({ length: count }, () => createUsage());
        const turns = await Promise.all(stores.map(async usage => {
          const { text, cutShort } = await play(usage);
          return { text, cutShort, at: Date.now(), stopped: usage.stopped };
        }));
        const next = await play(stores[0]).then(({ text, cutShort }) => ({ text, cutShort }), error => ({ error: error.message }));
        console.log(JSON.stringify({ turns, next }));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, { FAKE_CLAUDE_MOVE: JSON.stringify(event(true)), FAKE_MOVE_COST: reported ? '1' : '' }, [JSON.stringify([fixture.signIn, count])]);
    assert.equal(result.status, 0, result.stderr);
    const { turns, next } = JSON.parse(result.stdout);
    const moved = fs.readdirSync(state).filter(name => name.startsWith('moved-'));
    assert.equal(moved.length, count);
    const last = Math.max(...moved.map(name => Number(fs.readFileSync(path.join(state, name), 'utf8'))));
    for (const name of moved) {
      assert.throws(() => process.kill(Number(name.slice('moved-'.length)), 0), { code: 'ESRCH' }, 'the turn is gone');
    }
    for (const turn of turns) {
      assert.ok(turn.at - last < 1000, `stopped after ${turn.at - last} ms`);
      assert.equal(turn.text, 'Written before.\n\n[Stopped here: this turn moved onto paid extra usage.]');
      assert.equal(turn.cutShort, true);
      if (reported) assert.equal(turn.stopped, undefined);
      else assert.match(turn.stopped, usedUp);
    }
    if (!allowed) {
      assert.match(next.error ?? '', usedUp);
      assert.match(money().refusal('claude') ?? '', usedUp, 'the next process knows it too');
      assert.equal(launches().length, count, 'no other turn starts');
      return;
    }
    const { limit, spent, holds } = read('overage')[keyOf(fixture.signIn.orgId)];
    const held = Object.values(holds).reduce((sum, hold) => sum + hold.amount, 0);
    assert.ok(spent + held <= limit, `${spent} + ${held} of ${limit}`);
    if (!reported) {
      assert.equal(spent, limit);
      assert.match(next.error ?? '', usedUp);
      assert.match(next.error, /To set a new total, run: spar players overage claude on --amount/);
      assert.equal(launches().length, count);
      return;
    }
    assert.ok(spent >= count * 1e9, 'each reported dollar counts');
    assert.ok(next.text && !next.cutShort, JSON.stringify(next));
    assert.ok(launches().at(-1).includes(`"--max-budget-usd","${3 - count}.00"`), launches().at(-1));
  });
  live(1, false);
  ok('a turn without permission that moves onto paid extra usage is stopped, and its text is kept');
  live(1, true);
  live(1, true, true);
  ok('a turn with permission is stopped too, and the next one has a dollar limit');
  live(2, true);
  live(2, true, true);
  ok('two parallel turns that move onto paid extra usage stay inside the amount');

  for (const flags of [[], ['--no-history']]) inHome(({ run, launches }) => {
    const first = run([...flags, ...match], { FAKE_CLAUDE_MOVE: JSON.stringify(event(true)) });
    const output = first.stdout + first.stderr;
    assert.match(output, /Written before\./);
    assert.doesNotMatch(output, /Written after/);
    assert.match(first.stderr, usedUp);
    assert.equal(launches().length, 1);
    const second = run([...flags, ...match]);
    assert.equal(second.status, 1, second.stderr);
    assert.match(second.stderr, usedUp);
    assert.equal(launches().length, 1, 'the next match starts no Claude turn');
    ok(`terminal${flags.length ? ' --no-history' : ''}: a turn that moves onto paid extra usage is stopped, and the next match knows it`);
  });

  // Allowed, and the reported cost leaves money: this match ends all the same, and the next one may use the rest.
  for (const flags of [[], ['--no-history']]) inHome(({ run, launches, read, state }) => {
    const env = { FAKE_CLAUDE_MOVE: JSON.stringify(event(true)), FAKE_MOVE_COST: '1' };
    const codex = () => fs.readFileSync(path.join(state, 'args.log'), 'utf8').split('\n').filter(line => line.startsWith('codex ')).length;
    assert.equal(run(['players', 'overage', 'claude', 'on', '--amount', '3']).status, 0);
    const first = run([...flags, ...match], env);
    assert.match(first.stdout + first.stderr, /Written before\./);
    assert.match(first.stderr, /Start again: the next turn stays inside the amount you allowed/);
    assert.deepEqual([launches().length, codex()], [1, 0], 'no player gets another turn in this match');
    assert.equal(read('overage')[keyOf(fixture.signIn.orgId)].spent, 1e9);
    const second = run([...flags, ...match], env);
    assert.equal(second.status, 0, second.stderr);
    assert.ok(launches()[1].includes('"--max-budget-usd","2.00"'), launches()[1]);
    assert.equal(codex(), 1);
    ok(`terminal${flags.length ? ' --no-history' : ''}: with permission and money left, the match still ends and the next one uses the rest`);
  });

  // Claude exits with code 1 and money is left. For error results the paid event comes before exit.
  const leaves = ending => ({ FAKE_CLAUDE_MOVE: JSON.stringify(event(true)), FAKE_MOVE_COST: '1', FAKE_MOVE_EXIT: ending });
  for (const [ending, after] of [['answer', 'a finished result'], ['nothing', 'no text'],
    ['error', 'an error result'], ['partial', 'text and an error result'],
    ['unmarked-error', 'an error result that only its subtype marks'], ['unmarked-partial', 'text and such a result']]) {
    inHome(({ run, launches, read, state }) => {
      assert.equal(run(['players', 'overage', 'claude', 'on', '--amount', '3']).status, 0);
      const result = run(match, leaves(ending));
      const output = result.stdout + result.stderr;
      assert.match(output, /Start again: the next turn stays inside the amount you allowed/);
      if (ending === 'answer') assert.match(output, /Finished answer\./);
      if (ending.endsWith('partial')) assert.match(output, /Written before\./);
      assert.doesNotMatch(output, /Broken spruce error/);
      assert.equal(launches().length, 1);
      assert.doesNotMatch(fs.readFileSync(path.join(state, 'args.log'), 'utf8'), /^codex /m, 'no other player gets a turn');
      assert.equal(read('overage')[keyOf(fixture.signIn.orgId)].spent, 1e9, 'money is left');
      let archive = true;
      try { require('node:sqlite'); } catch (error) {
        if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
        archive = false;
      }
      if (archive) {
        const history = args => {
          const shown = run(['history', ...args]);
          assert.equal(shown.status, 0, shown.stderr);
          return JSON.parse(shown.stdout);
        };
        const record = history(['match', history(['matches'])[0].id]);
        const [attempt] = record.turns[0].attempts;
        assert.doesNotMatch(JSON.stringify(record), /Broken spruce error/, 'the history holds no error result');
        if (ending.endsWith('error')) assert.equal(attempt.reply, undefined);
        if (ending.endsWith('partial')) assert.match(attempt.reply, /Written before\./);
      }
      ok(`terminal: a paid stop after ${after} ends the match also when Claude exits with an error`);
    });

    inHome(({ script, money, launches }) => {
      claudeAccount('claude', fixture.signIn);
      money().allowOverage('claude', true, 3e9);
      const result = script(`
        const ui = require('./lib/ui');
        let asked = 0;
        ui.ask = async () => ++asked === 1 ? 'r' : 'd';
        require('./lib/usage').claudeAccount('claude', JSON.parse(process.argv[1]));
        require('./lib/match').play({ task: 'private task', left: 'claude', right: 'codex', turns: 2, interactive: true,
          quiet: true, cwd: process.env.FAKE_STATE, models: {}, efforts: {} })
          .then(({ ended }) => console.log('RESULT ' + JSON.stringify({ ended, asked })))
          .catch(error => { console.error(error); process.exitCode = 1; });
      `, leaves(ending), [JSON.stringify(fixture.signIn)]);
      assert.equal(result.status, 0, result.stderr);
      const found = /^RESULT (.*)$/m.exec(result.stdout);
      assert.ok(found, result.stdout + result.stderr);
      assert.deepEqual(JSON.parse(found[1]), { ended: 'overage', asked: 0 });
      assert.equal(launches().length, 1);
      ok(`terminal: a paid stop after ${after} offers no retry when Claude exits with an error`);
    });

    for (const [name, options] of [['desktop', { local: true }], ['remote', { remote: true }]]) for (const mode of ['relay', 'fast']) inHome(({ script, home, launches }) => {
      for (const profile of ['claude-second', 'claude-third']) {
        fs.mkdirSync(path.join(home, '.spar', 'profiles', profile), { recursive: true, mode: 0o700 });
      }
      const result = script(`
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const path = require('node:path');
        const { setTimeout: delay } = require('node:timers/promises');
        try { require('node:sqlite'); } catch (error) {
          if (error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') process.exit(77);
          throw error;
        }
        const [options, signIn, mode, ending] = JSON.parse(process.argv[1]);
        const { openHub, addAccount, addProject } = require('./lib/hub/store');
        const { addRunTools, runScope, initialize } = require('./lib/hub/runs');
        const { recipes, probeFile } = require('./lib/connector-recipes');
        const { claudeAccount, createUsage } = require('./lib/usage');
        const db = openHub(path.join(process.env.HOME, 'connector-hub'));
        initialize(db);
        const account = addAccount(db, 'test', 'Caller');
        const project = addProject(db, 'Fixture', '');
        db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
        fs.writeFileSync(probeFile(), JSON.stringify([{ provider: 'claude', platform: process.platform,
          recipe: recipes.claude.id, version: 'fake-claude 1.0', passed: true }]), { mode: 0o600 });
        const tools = new Map();
        addRunTools(db, { id: account }, tools, { stops: new Set(), ...options });
        (async () => {
          const players = ['claude', 'claude@second', 'claude@third'];
          for (const id of players) {
            claudeAccount(id, signIn);
            createUsage().allowOverage(id, true, 3e9);
          }
          const run = await tools.get('spar_run').run({ project, players, mode, task: 'Compare spruce and birch' });
          assert.ok(run.run_id, JSON.stringify(run));
          let result;
          for (let tries = 0; tries < 400; tries++) {
            result = await tools.get('spar_get_run_result').run({ run_id: run.run_id });
            if (result.status !== 'running') break;
            await delay(30);
          }
          const text = JSON.stringify(result);
          assert.equal(result.error_code, 'paid_overage', text);
          assert.match(text, /Start again: the next turn stays inside the amount you allowed/);
          if (mode === 'relay' && ending === 'answer') assert.match(text, /Finished answer\\./);
          if (mode === 'relay' && ending === 'partial') assert.match(text, /Written before\\./);
          assert.doesNotMatch(text, /Broken spruce error/);
        })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.close());
      `, { ...leaves(ending), FAKE_CLAUDE_AUTH_METHOD: 'claude.ai', SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
        SPAR_TEST_DISABLE_AUTO_PROBE: '1' }, [JSON.stringify([options, fixture.signIn, mode, ending])]);
      if (result.status === 77) return;
      assert.equal(result.status, 0, result.stderr);
      // The three fast openings start together. No closing turn follows them.
      if (mode === 'relay') assert.equal(launches().length, 1);
      else assert.ok(launches().length <= 3, launches().join('\n'));
      ok(`${name} connector, ${mode}: a paid stop after ${after} ends the run also when Claude exits with an error`);
    });
  }

  inHome(({ script }) => {
    const result = script(`
      const usage = require('./lib/usage').createUsage();
      Object.defineProperty(usage, 'stopped', { get: () => '' });
      require('./lib/run').runCli('claude', ['-p', '--output-format', 'stream-json'], {
        usage, playerId: 'claude', input: 'test', timeoutMs: 8000
      }).then(result => console.log(Boolean(result.paidStop)));
    `, { FAKE_CLAUDE_MOVE: JSON.stringify(event(true)) });
    assert.equal(result.stdout.trim(), 'true', result.stderr);
    ok('a paid stop always has a reason, also when the usage store gives an empty one');
  });

  inHome(({ script, home }) => {
    const result = script(`
      const { claudeCodeSettings } = require('./lib/agents');
      console.log(claudeCodeSettings('/repo'));
      console.log(claudeCodeSettings('/repo/linked', ['/repo/.git']));`);
    assert.equal(result.status, 0, result.stderr);
    for (const line of result.stdout.trim().split('\n')) {
      const { permissions, sandbox } = JSON.parse(line);
      for (const dir of new Set([home, fs.realpathSync(home)])) {
        const everything = '//' + path.join(dir, '.spar', '**').split(path.sep).join('/')
          .replace(/^([a-z]):/i, (_, drive) => drive.toLowerCase()).replace(/^\/+/, '');
        for (const tool of ['Edit', 'Write']) assert.ok(permissions.deny.includes(`${tool}(${everything})`), everything);
        assert.ok(sandbox.filesystem.denyWrite.includes(everything), everything);
      }
      assert.equal(sandbox.enabled && sandbox.failIfUnavailable, true);
      assert.equal(sandbox.allowUnsandboxedCommands, false);
    }
    ok('every Claude code turn denies writes to all of ~/.spar, also in a linked worktree');
  });

  for (const [name, options] of [['desktop', { local: true }], ['remote', { remote: true }]]) inHome(({ script }) => {
    const result = script(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { setTimeout: delay } = require('node:timers/promises');
      try { require('node:sqlite'); } catch (error) {
        if (error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') process.exit(77);
        throw error;
      }
      const [options, signIn, paid] = JSON.parse(process.argv[1]);
      const { openHub, addAccount, addProject } = require('./lib/hub/store');
      const { addRunTools, runScope, initialize } = require('./lib/hub/runs');
      const { recipes, probeFile } = require('./lib/connector-recipes');
      const { claudeAccount, createUsage } = require('./lib/usage');
      const usedUp = /plan limit is used up/;
      const db = openHub(path.join(process.env.HOME, 'connector-hub'));
      initialize(db);
      const account = addAccount(db, 'test', 'Caller');
      const project = addProject(db, 'Fixture', '');
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
      fs.mkdirSync(path.dirname(probeFile()), { recursive: true, mode: 0o700 });
      fs.writeFileSync(probeFile(), JSON.stringify([{ provider: 'claude', platform: process.platform,
        recipe: recipes.claude.id, version: 'fake-claude 1.0', passed: true }]), { mode: 0o600 });
      const tools = new Map();
      addRunTools(db, { id: account }, tools, { stops: new Set(), ...options });
      const tool = async (name, params) => tools.get('spar_' + name).run(params);
      const ask = question => tool('consult', { project, player: 'claude', question }).catch(error => ({ error: error.message }));
      const suggested = async () => {
        for (let tries = 0; tries < 100; tries++) {
          const listed = await tool('list_players', { project });
          const claude = listed.items.find(item => item.id === 'claude');
          if (claude.signed_in === true || !claude.available) return listed.suggested_players.includes('claude');
          await delay(30);
        }
        throw new Error('The sign-in check did not finish');
      };
      (async () => {
        const run = await ask('Usage check');
        assert.ok(run.run_id, JSON.stringify(run));
        let result;
        for (let tries = 0; tries < 200; tries++) {
          result = await tool('get_run_result', { run_id: run.run_id });
          if (result.status !== 'running') break;
          await delay(30);
        }
        const text = JSON.stringify(result);
        assert.equal(result.error_code, 'paid_overage', text);
        assert.match(text, /Written before\\./);
        assert.doesNotMatch(text, /Written after/);
        assert.match(JSON.stringify(await ask('Another usage check')), usedUp);
        // Automatic choice: an allowed player may be named, but spar does not suggest it on extra usage.
        claudeAccount('claude', signIn);
        createUsage().allowOverage('claude', true, 3e9);
        assert.equal(await suggested(), false);
        createUsage().clearBlock('claude');
        assert.equal(await suggested(), true, 'without the block it is suggested again');
        createUsage({ memoryOnly: true }).observe('claude', paid);
        assert.equal(await suggested(), false, 'a match without history found the limit used up');
      })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.close());
    `, { FAKE_CLAUDE_MOVE: JSON.stringify(event(true)), FAKE_CLAUDE_AUTH_METHOD: 'claude.ai',
      SPAR_TEST_DISABLE_API_KEYCHAIN: '1', SPAR_TEST_DISABLE_AUTO_PROBE: '1' },
    [JSON.stringify([options, fixture.signIn, event(true)])]);
    if (result.status === 77) return;
    assert.equal(result.status, 0, result.stderr);
    ok(`${name} connector: a turn that moves onto paid extra usage is stopped, the next is refused, and spar does not suggest the player`);
  });

  for (const [name, options] of [['desktop', { local: true }], ['remote', { remote: true }]]) inHome(({ script, home, launches, read }) => {
    fs.mkdirSync(path.join(home, '.spar', 'profiles', 'claude-second'), { recursive: true, mode: 0o700 });
    const result = script(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { setTimeout: delay } = require('node:timers/promises');
      try { require('node:sqlite'); } catch (error) {
        if (error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') process.exit(77);
        throw error;
      }
      const [options, signIn] = JSON.parse(process.argv[1]);
      const { openHub, addAccount, addProject } = require('./lib/hub/store');
      const { addRunTools, runScope, initialize } = require('./lib/hub/runs');
      const { recipes, probeFile } = require('./lib/connector-recipes');
      const { claudeAccount, createUsage } = require('./lib/usage');
      const db = openHub(path.join(process.env.HOME, 'connector-hub'));
      initialize(db);
      const account = addAccount(db, 'test', 'Caller');
      const project = addProject(db, 'Fixture', '');
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
      fs.writeFileSync(probeFile(), JSON.stringify([{ provider: 'claude', platform: process.platform,
        recipe: recipes.claude.id, version: 'fake-claude 1.0', passed: true }]), { mode: 0o600 });
      const tools = new Map();
      addRunTools(db, { id: account }, tools, { stops: new Set(), ...options });
      const tool = async (name, params) => tools.get('spar_' + name).run(params);
      const finish = async run => {
        assert.ok(run.run_id, JSON.stringify(run));
        for (let tries = 0; tries < 200; tries++) {
          const result = await tool('get_run_result', { run_id: run.run_id });
          if (result.status !== 'running') return result;
          await delay(30);
        }
        throw new Error('The run did not finish');
      };
      const ask = () => tool('consult', { project, player: 'claude', question: 'Compare spruce and birch' });
      (async () => {
        for (const id of ['claude', 'claude@second']) {
          claudeAccount(id, signIn);
          createUsage().allowOverage(id, true, 3e9);
        }
        const first = await finish(await tool('run', { project, players: ['claude', 'claude@second'], turns: 2, task: 'Compare spruce and birch' }));
        const text = JSON.stringify(first);
        assert.equal(first.error_code, 'paid_overage', text);
        assert.match(text, /Written before\\./);
        assert.match(text, /Start again: the next turn stays inside the amount you allowed/);
        // The players of the first run are free a moment after its result is there.
        let next, busy;
        for (let tries = 0; tries < 100 && !next; tries++) {
          try { next = await ask(); } catch (error) { busy = error; await delay(30); }
        }
        if (!next) throw busy;
        const second = await finish(next);
        assert.equal(second.status, 'completed', JSON.stringify(second));
        // The permission of an earlier spar names no subscription.
        const file = path.join(process.env.HOME, '.spar', 'usage.json');
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        delete saved.claude.overage_account;
        fs.writeFileSync(file, JSON.stringify(saved));
        createUsage().observe('claude', JSON.parse(process.env.FAKE_CLAUDE_MOVE));
        await assert.rejects(ask(), /You allowed it in an earlier spar/);
      })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.close());
    `, { FAKE_CLAUDE_MOVE: JSON.stringify(event(true)), FAKE_MOVE_COST: '1', FAKE_CLAUDE_AUTH_METHOD: 'claude.ai',
      SPAR_TEST_DISABLE_API_KEYCHAIN: '1', SPAR_TEST_DISABLE_AUTO_PROBE: '1' }, [JSON.stringify([options, fixture.signIn])]);
    if (result.status === 77) return;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(launches().length, 2, 'one turn in each run');
    assert.ok(launches()[1].includes('"--max-budget-usd","2.00"'), launches()[1]);
    assert.ok(read('overage')[keyOf(fixture.signIn.orgId)].spent >= 1e9);
    ok(`${name} connector: with permission and money left, the run still ends, the next one uses the rest, and an old permission must be renewed`);
  });
};

if (require.main === module) module.exports(console.log);
