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
  const match = ['--auto', '--turns', '2', 'private task'];
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const claude = structuredClone(fixture.claude);
  claude.rate_limit_info.resetsAt = claude.rate_limit_info.unifiedWindows.seven_day.resetsAt = reset;
  claude.prompt = 'private task';
  const codex = structuredClone(fixture.codex);
  codex.payload.rate_limits.primary.resets_at = codex.payload.rate_limits.secondary.resets_at = reset;
  const message = /Claude's plan limit is used up until .+ and more turns would bill paid extra usage\. Say if you want to allow it\./;

  try {
    let result = run(['--no-history', ...match], { FAKE_CLAUDE_USAGE: JSON.stringify(claude) });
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
    ok('saved private usage blocks later turns and appears in list and doctor');

    assert.equal(run(['players', 'overage', 'claude', 'on']).status, 0);
    result = run(match, { FAKE_CLAUDE_USAGE: JSON.stringify(claude), FAKE_CODEX_USAGE: JSON.stringify(codex) });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /2 turns ·/);
    assert.doesNotMatch(result.stderr, message);
    assert.equal((result.stderr.match(/claude usage: seven_day 100% used, resets /g) ?? []).length, 1);
    assert.match(run(['players', 'list']).stderr, /primary \(300 min\) 90% used, resets .+, secondary \(10080 min\) 22% used, resets /);
    ok('Claude overage opt-in continues play, and Codex usage and near-limit notices are shown');

    const saved = fs.readFileSync(file, 'utf8');
    result = run(['--no-history', ...match], { FAKE_HISTORY_ROLLOUT: '1' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
    result = run(match, { FAKE_HISTORY_ROLLOUT: '1' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).codex.latest.windows[0].used, 24);
    ok('Codex rollout-only usage is collected and no-history leaves an existing usage file untouched');

    assert.equal(run(['players', 'overage', 'claude', 'off']).status, 0);
    const { createUsage, observation } = require('../lib/usage');
    const store = createUsage({ home });
    const expired = structuredClone(claude);
    expired.rate_limit_info.resetsAt = expired.rate_limit_info.unifiedWindows.seven_day.resetsAt = reset - 7200;
    store.observe('claude', expired);
    result = run(['--no-history', ...match]);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /claude usage:|on paid overage/);
    store.observe('codex', codex);
    assert.match(run(['--no-history', ...match]).stderr, /codex usage: primary \(300 min\) 90% used, resets /);
    ok('Claude reset expiry clears the block and stale near-limit notice');

    const denied = structuredClone(claude);
    denied.rate_limit_info.isUsingOverage = false;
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
      assert.deepEqual(usageRank(players), ['claude', 'gemini', 'codex']);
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
        (async () => {
          const { run_id } = tool('consult', params);
          let result;
          for (let tries = 0; tries < 100; tries++) {
            result = tool('get_run_result', { run_id });
            if (result.status !== 'running') break;
            await delay(30);
          }
          assert.equal(result.error_code, 'paid_overage');
          assert.ok(result.reply);
          assert.match(result.warnings[0], /more turns would bill paid extra usage/);
          assert.throws(() => tool('consult', params), /more turns would bill paid extra usage/);
        })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.close());
      `], { env: { ...env, FAKE_CLAUDE_USAGE: JSON.stringify(claude), FAKE_CLAUDE_AUTH_METHOD: 'claude.ai' },
        cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 15000 });
      if (connector.status !== 77) {
        assert.equal(connector.status, 0, connector.stderr);
        ok('connector runs retain the completed reply and refuse the next Claude turn after paid overage');
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports(console.log);
