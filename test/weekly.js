'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { claudeAccount, createUsage } = require('../lib/usage');

function seed(home, percent, id = 'claude', reset = Math.floor(Date.now() / 1000) + 3600) {
  claudeAccount(id, require('./fixtures/player-usage.json').signIn);
  const event = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
    unifiedWindows: { seven_day: { utilization: percent / 100, resetsAt: reset } } } };
  createUsage({ home }).observe(id, event);
  return event;
}

function weekly(ok, run) {
  const home = fs.mkdtempSync(path.join(__dirname, '.home-weekly-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-weekly-'));
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex') };
  const file = path.join(home, '.spar', 'usage.json');
  const failures = [];
  // One weekly cycle for the whole test. A slow machine can take longer than the five minutes that separate two cycles.
  const reset = Math.floor(Date.now() / 1000) + 3600;
  try {
    if (process.platform === 'darwin') {
      fs.mkdirSync(path.join(home, '.spar', 'profiles', 'codex-work'), { recursive: true, mode: 0o700 });
    }
    const git = (...args) => assert.equal(spawnSync('git', args, { cwd }).status, 0);
    git('init', '-q');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'start');
    for (const percent of [79, 80, 85]) {
      seed(home, percent, 'claude', reset);
      const cases = [[], ['--left', 'codex:gpt-6.2-sol'], ['--right', 'codex'], ['plan', '--players', 'claude,codex', '--planner', 'claude', '--json'], ['--players', 'claude,codex'], ['--left', 'codex', '--right', 'claude'], ['--auto'],
        ['plan', '--players', 'claude,codex', '--json']];
      if (process.platform === 'darwin') cases.push(['--code', '--left', 'claude', '--right', 'codex'], ['--code', '--auto']);
      for (const flags of cases) {
        const plan = flags[0] === 'plan';
        const result = run([...flags, ...plan ? [] : ['--turns', '2'], 'Write a note'], { env: { ...env,
          FAKE_SIGNED_OUT: plan && percent === 79 && !flags.includes('--planner') ? 'codex' : '',
          FAKE_REPLY: plan ? JSON.stringify([{ title: 'Write a note', type: 'writing', size: 'small', depends: [] }]) : '' }, cwd, history: plan });
        try {
          if (percent < 80) {
            assert.equal(result.status, 0, result.stderr);
            assert.match(result.log, /^claude /m);
          } else {
            assert.doesNotMatch(result.log, /^claude /m);
            assert.match(result.stderr + result.stdout, new RegExp('Claude is at ' + percent + '%.*reset.*codex', 'i'));
            if (plan ? !flags.includes('--planner') : !flags.some(flag => flag.includes('claude'))) {
              assert.equal(result.status, 0, result.stderr);
              assert.match(result.log, /^codex /m);
              if (flags.includes('codex:gpt-6.2-sol')) assert.match(result.log, /gpt-6.2-sol/);
            } else assert.equal(result.status, 1, result.stderr);
          }
        } catch (error) { failures.push([percent, flags, error.message.slice(0, 260)]); }
      }
    }
    const alone = flags => run([...flags, '--turns', '2', 'Write'], { cwd, history: true, env: { ...env, FAKE_SIGNED_OUT: 'agy',
      FAKE_SIGNED_OUT_CONFIG: path.join(home, '.spar', 'profiles', 'codex-work') } });
    for (const flags of [[], ['--auto'], ['--left', 'codex'], ...process.platform === 'darwin' ? [['--code']] : []]) {
      const result = alone(flags);
      try {
        assert.match(result.stderr, /Claude is at 85%.*reset.*codex/i);
        if (flags.includes('--code')) {
          assert.equal(result.status, 1);
          assert.match(result.stderr, /writer.*reviewer/i);
          assert.equal(result.log, '');
        } else {
          assert.equal(result.status, 0, result.stderr);
          assert.equal(result.log.match(/^codex /gm)?.length, 1);
          assert.doesNotMatch(result.log, /^claude /m);
        }
      } catch (error) { failures.push([flags, error.message.slice(0, 230)]); }
    }
    const keyEnv = { ...env, NODE_OPTIONS: '--require ' + JSON.stringify(require.resolve('./fakes/api-keys-cli')) };
    const owner = args => run(args, { env: keyEnv, input: 'fixture-weekly-only-key-' + args[3] + '\n', history: true });
    assert.equal(owner(['keys', 'add', 'anthropic', 'funded', '--stdin']).status, 0);
    assert.equal(owner(['keys', 'add', 'anthropic', 'empty', '--stdin']).status, 0);
    const until = new Date(Date.now() + 7200000).toISOString();
    assert.equal(owner(['players', 'budget', 'anthropic@funded', '--amount', '5', '--expires', until]).status, 0);
    const refusal = run(['plan', '--players', 'claude', '--planner', 'claude', 'Write'], { env: keyEnv, history: true });
    assert.equal(refusal.status, 1);
    assert.equal(refusal.log, '');
    assert.match(refusal.stderr, /85%.*codex.*anthropic:[^ ]+@funded/i);
    assert.doesNotMatch(refusal.stderr, /@empty/);
    if (process.platform === 'darwin' && !refusal.stderr.includes('codex@work')) failures.push('missing named player');
    const check = (flags, extra, verify) => {
      const result = run([...flags, '--turns', '2', 'Write'], { cwd, history: true, env: { ...env,
        FAKE_SIGNED_OUT_CONFIG: path.join(home, '.spar', 'profiles', 'codex-work'), ...extra } });
      try {
        verify(result);
      } catch (error) { failures.push([flags, extra, result.stderr.slice(0, 240), error.message.slice(0, 100)]); }
    };
    for (const mode of process.platform === 'darwin' ? [[], ['--code']] : [[]]) {
      if (mode.length) {
        const { recipes } = require('../lib/connector-recipes');
        fs.writeFileSync(path.join(home, '.spar', 'lockdown-probes.json'), JSON.stringify([{
          provider: 'gemini-code', platform: 'darwin', recipe: recipes['gemini-code'].id, version: '1.5.23', passed: true,
        }]), { mode: 0o600 });
      }
      for (const side of ['--left', '--right']) {
        check([...mode, side, 'codex'], { FAKE_SIGNED_OUT: 'codex' }, result => {
          assert.equal(result.status, 1);
          assert.equal(result.log, '');
          assert.match(result.stderr, /codex login.*Available now: gemini/i);
          assert.doesNotMatch(result.stderr, /Available now:.*codex/i);
        });
      }
      if (mode.length) fs.unlinkSync(path.join(home, '.spar', 'lockdown-probes.json'));
      for (const flags of [['--swap'], ['--keep-keys']]) {
        check([...mode, ...flags], { FAKE_SIGNED_OUT_CONFIG: '' }, result => {
          assert.equal(result.status, 0, result.stderr);
          assert.doesNotMatch(result.log, /^claude /m);
          assert.match(result.log, /^codex /m);
          assert.match(result.stderr, mode.length ? /Playing: .*codex@work/i : /Playing: .*gemini/i);
        });
      }
      check([...mode, '--keep-keys'], { FAKE_CLAUDE_AUTH_METHOD: 'api_key' }, result => {
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.log, /^claude /m);
      });
    }
    if (process.platform === 'darwin') {
      // The fake key store reports Linux, where code matches are refused. The funded key is checked above
      // through the same list.
      check(['--code'], { FAKE_SIGNED_OUT: 'agy' }, result => {
        assert.equal(result.status, 1);
        assert.equal(result.log, '');
        assert.match(result.stderr, /writer.*reviewer.*Available now: codex/i);
        assert.doesNotMatch(result.stderr, /@empty/);
      });
    }
    assert.deepEqual(failures, []);
    const play = extra => run(['--players', 'claude,codex', '--turns', '2', 'Write'], { env: { ...env, ...extra } });
    const unverified = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
      unifiedWindows: { seven_day: { utilization: 0.3, resetsAt: reset } } } };
    claudeAccount('claude');
    createUsage({ home }).observe('claude', unverified);
    assert.match(play({ FAKE_CLAUDE_ORG: '' }).stderr, /Claude is at 85%/);
    for (const method of ['api_key', 'api_key_helper']) {
      assert.match(play({ FAKE_CLAUDE_AUTH_METHOD: method }).log, /^claude /m, method);
    }
    assert.equal(run(['players', 'weekly-cap', '101'], { env }).status, 2);
    assert.equal(run(['players', 'weekly-cap', '90'], { env }).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(file)).claude.weekly_cap, undefined);
    assert.match(play().log, /^claude /m);
    const cap = path.join(home, '.spar', 'weekly-cap');
    for (const text of ['', '0', '101', '9e1', 'x']) {
      fs.writeFileSync(cap, text);
      assert.match(play().stderr, /Claude is at 85%/, text);
    }
    assert.equal(run(['players', 'weekly-cap', '80'], { env }).status, 0);
    assert.match(play().stderr, /Claude is at 85%/);
    assert.match(play({ FAKE_CLAUDE_ORG: 'another' }).log, /^claude /m);
    fs.unlinkSync(file);
    seed(home, 79, 'claude', reset);
    claudeAccount('claude');
    unverified.rate_limit_info.unifiedWindows.seven_day.utilization = 0.85;
    createUsage({ home }).observe('claude', unverified, Date.now() - 24 * 3600000);
    assert.match(play({ FAKE_CLAUDE_ORG: '' }).stderr, /Claude is at 85%/);
    assert.match(play().log, /^claude /m);
    assert.equal(createUsage({ home }).refusal('anthropic:claude-sonnet-5-5@work'), undefined);
    fs.unlinkSync(file);
    const event = seed(home, 85, 'claude', Math.floor(Date.now() / 1000) - 1);
    assert.match(play().log, /^claude /m);
    event.rate_limit_info.unifiedWindows.seven_day.resetsAt += 3600;
    const mid = run(['--players', 'claude,codex', '--turns', '4', 'Write'], { env: { ...env, FAKE_CLAUDE_USAGE: JSON.stringify(event) } });
    assert.equal(mid.log.match(/^claude /gm)?.length, 1);
    assert.equal(mid.status, 0, mid.stderr);
    assert.match(mid.stderr, /Claude is at 85%.*codex/i);
    assert.match(mid.stdout, /Version 2 by codex/);
    ok('weekly subscription gate across terminal picks, plans, account changes, reset and later turns');
  } finally {
    for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = Object.assign(weekly, { seed });
