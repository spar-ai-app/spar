'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const { claudeAccount, createUsage, withAccounts } = require('../lib/usage');

function weeklyEvent(percent, reset) {
  return { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
    unifiedWindows: { seven_day: { utilization: percent / 100, resetsAt: reset } } } };
}

function seed(home, percent, id = 'claude', reset = Math.floor(Date.now() / 1000) + 3600, orgId) {
  claudeAccount(id, { ...require('./fixtures/player-usage.json').signIn, ...(orgId && { orgId }) });
  const event = weeklyEvent(percent, reset);
  createUsage({ home }).observe(id, event);
  return event;
}

const mac = process.platform === 'darwin';

async function weekly(ok, run, claudeConfig, concurrency = 4) {
  assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 4);
  const failures = [];
  let starts = 0;
  const groups = [];
  function group(name, percent, body) {
    groups.push(async () => {
      const dirs = [];
      const temp = prefix => {
        const dir = fs.mkdtempSync(prefix);
        dirs.push(dir);
        return dir;
      };
      const report = (label, error) => failures.push(name + ' ' + label + '\n' + (error?.stack ?? String(error)));
      try {
        const home = temp(path.join(__dirname, '.home-weekly-'));
        const root = temp(path.join(os.tmpdir(), 'spar-weekly-'));
        const cwd = path.join(root, 'repo');
        fs.mkdirSync(cwd);
        const env = { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'),
          CLAUDE_CONFIG_DIR: path.join(home, '.claude'), SPAR_ERROR_LOG: path.join(root, 'errors.log'),
          TMPDIR: root, TMP: root, TEMP: root };
        fs.cpSync(claudeConfig, env.CLAUDE_CONFIG_DIR, { recursive: true });
        if (mac) fs.mkdirSync(path.join(home, '.spar', 'profiles', 'codex-work'), { recursive: true, mode: 0o700 });
        await execFile('git', ['init', '-q'], { cwd });
        await execFile('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'start'], { cwd });
        // Never split a slow sequence across two weekly cycles.
        const reset = Math.floor(Date.now() / 1000) + 3600;
        await step('seed ' + percent + '%', () => seed(home, percent, 'claude', reset));
        async function launch(args, options = {}) {
          starts++;
          const result = await run(args, { stateRoot: root, ...options, env: { ...env, ...options.env } });
          if (result.error) throw result.error;
          return result;
        }
        async function step(label, action) {
          try { await action(); } catch (error) { report(label, error); }
        }
        await body({ home, cwd, reset, launch, step });
      } catch (error) {
        report('fixture or assertion', error);
      } finally {
        for (const dir of dirs) {
          try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
          catch (error) { report('cleanup ' + dir, error); }
        }
      }
    });
  }

  if (mac) group('paid code turn', 10, async ({ cwd, launch, reset }) => {
    const paid = { type: 'rate_limit_event', rate_limit_info: {
      status: 'rejected', rateLimitType: 'five_hour', isUsingOverage: true, resetsAt: reset } };
    const flags = ['--auto', '--turns', '2', 'Write a note'];
    const first = await launch(['--code', '--keep-keys', ...flags], { cwd,
      env: { FAKE_CLAUDE_ORG: '', FAKE_CLAUDE_MOVE: JSON.stringify(paid) } });
    assert.match(first.log, /^claude /m, first.stderr);
    assert.match(first.stderr, /plan limit is used up/);
    const next = await launch(flags, { cwd, history: true });
    assert.equal(next.status, 1, next.stderr);
    assert.match(next.stderr, /plan limit is used up/);
    assert.doesNotMatch(next.log, /^claude /m);
    ok('terminal --keep-keys code turn with an unnamed block prevents the next plain launch');
  });
  group('accounts and cap', 85, accounts);
  group('API keys', 85, keys);
  for (const percent of [79, 80, 85]) {
    const cases = [[], ['--left', 'codex:gpt-6.2-sol'], ['--right', 'codex'], ['plan', '--players', 'claude,codex', '--planner', 'claude', '--json'], ['--players', 'claude,codex'], ['--left', 'codex', '--right', 'claude'], ['--auto'],
      ['plan', '--players', 'claude,codex', '--json']];
    if (mac) cases.push(['--code', '--left', 'claude', '--right', 'codex'], ['--code', '--auto']);
    for (const flags of cases) {
      group(percent + '% ' + JSON.stringify(flags), percent, async ({ cwd, launch }) => {
        const plan = flags[0] === 'plan';
        const result = await launch([...flags, ...plan ? [] : ['--turns', '2'], 'Write a note'], { env: {
          FAKE_SIGNED_OUT: plan && percent === 79 && !flags.includes('--planner') ? 'codex' : '',
          FAKE_REPLY: plan ? JSON.stringify([{ title: 'Write a note', type: 'writing', size: 'small', depends: [] }]) : '' }, cwd, history: plan });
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
      });
    }
  }
  if (mac) {
    group('Gemini with no turn', 85, async ({ cwd, launch }) => {
      // spar checks the agy file even when Gemini gets no turn.
      const env = { NODE_OPTIONS: '--require ' + JSON.stringify(require.resolve('./fakes/agy-program')) };
      const replaced = await launch(['--code', '--auto', '--right', 'gemini', '--turns', '1', 'Write'], { cwd, env });
      assert.equal(replaced.status, 0, replaced.stderr);
      assert.match(replaced.log, /^codex /);
      assert.match(replaced.stderr, /Gemini gets no turn/);
      const reachable = await launch(['--code', '--auto', '--right', 'gemini', '--turns', '2', 'Write'], { cwd });
      assert.match(reachable.stderr, /spar runs probe gemini-code/);
      assert.equal(reachable.log, '');
    });
  }
  for (const flags of [[], ['--auto'], ['--left', 'codex'], ...mac ? [['--code']] : []]) {
    group('alone ' + JSON.stringify(flags), 85, async ({ home, cwd, launch }) => {
      const result = await launch([...flags, '--turns', '2', 'Write'], { cwd, history: true, env: {
        FAKE_SIGNED_OUT: 'agy', FAKE_SIGNED_OUT_CONFIG: path.join(home, '.spar', 'profiles', 'codex-work') } });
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
    });
  }
  function check(flags, extra, verify) {
    group(JSON.stringify([flags, extra]), 85, async ({ home, cwd, launch }) => {
      if (flags.includes('--code') && extra.FAKE_SIGNED_OUT === 'codex') {
        const { recipes } = require('../lib/connector-recipes');
        fs.writeFileSync(path.join(home, '.spar', 'lockdown-probes.json'), JSON.stringify([{
          provider: 'gemini-code', platform: 'darwin', recipe: recipes['gemini-code'].id, version: '1.5.23', passed: true,
        }]), { mode: 0o600 });
      }
      const result = await launch([...flags, '--turns', '2', 'Write'], { cwd, history: true, env: {
        FAKE_SIGNED_OUT_CONFIG: path.join(home, '.spar', 'profiles', 'codex-work'), ...extra } });
      try { verify(result); } catch (error) {
        throw new Error(result.stderr.slice(0, 240) + '\n' + error.stack);
      }
    });
  }
  for (const mode of mac ? [[], ['--code']] : [[]]) {
    for (const side of ['--left', '--right']) {
      check([...mode, side, 'codex'], { FAKE_SIGNED_OUT: 'codex' }, result => {
        assert.equal(result.status, 1);
        assert.equal(result.log, '');
        assert.match(result.stderr, /codex login.*Available now: gemini/i);
        assert.doesNotMatch(result.stderr, /Available now:.*codex/i);
      });
    }
    // Only code matches take --keep-keys. A chat needs --use-api-keys to spend on shell keys.
    const keepKeys = mode.length ? '--keep-keys' : '--use-api-keys';
    for (const flags of [['--swap'], [keepKeys]]) {
      check([...mode, ...flags], { FAKE_SIGNED_OUT_CONFIG: '' }, result => {
        assert.equal(result.status, 0, result.stderr);
        assert.doesNotMatch(result.log, /^claude /m);
        assert.match(result.log, /^codex /m);
        assert.match(result.stderr, mode.length ? /Playing: .*codex@work/i : /Playing: .*gemini/i);
      });
    }
    check([...mode, keepKeys], { FAKE_CLAUDE_AUTH_METHOD: 'api_key', ANTHROPIC_API_KEY: 'fixture' }, result => {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.log, /^claude /m);
      assert.equal(fs.readFileSync(path.join(result.state, 'keys-claude'), 'utf8').includes('"ANTHROPIC_API_KEY"'), !mode.length, 'code matches strip shell keys');
    });
  }
  for (const flags of [['--keep-keys'], ['--keep-keys', '--save'], ['--players', 'claude,codex', '--keep-keys']]) {
    check(flags, { FAKE_CLAUDE_AUTH_METHOD: 'api_key', ANTHROPIC_API_KEY: 'fixture' }, result => {
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.log, '');
      assert.deepEqual(fs.readdirSync(result.state), [], 'no player and no sign-in check starts');
      assert.equal(result.stderr.trim(), '--keep-keys is for code matches. To let a chat match use API keys from your shell, which can cost money, pass --use-api-keys.');
    });
  }
  async function worker() {
    while (groups.length) await withAccounts(groups.shift());
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const expected = mac ? 74 : 57;
  if (starts !== expected) failures.push(`Expected ${expected} weekly starts, got ${starts}`);
  if (failures.length) assert.fail(failures.join('\n'));
  ok('weekly subscription gate across terminal picks, plans, account changes, reset and later turns');
}

async function keys({ home, cwd, launch, step }) {
  const env = { NODE_OPTIONS: '--require ' + JSON.stringify(require.resolve('./fakes/api-keys-cli')) };
  const owner = args => step(args.join(' '), async () => {
    const result = await launch(args, { env, input: 'fixture-weekly-only-key-' + args[3] + '\n', history: true });
    assert.equal(result.status, 0, result.stderr);
  });
  await owner(['keys', 'add', 'anthropic', 'funded', '--stdin']);
  await owner(['keys', 'add', 'anthropic', 'empty', '--stdin']);
  const until = new Date(Date.now() + 7200000).toISOString();
  await owner(['players', 'budget', 'anthropic@funded', '--amount', '5', '--expires', until]);
  await step('plan refusal', async () => {
    const refusal = await launch(['plan', '--players', 'claude', '--planner', 'claude', 'Write'], { env, history: true });
    assert.equal(refusal.status, 1);
    assert.equal(refusal.log, '');
    assert.match(refusal.stderr, /85%.*codex.*anthropic:[^ ]+@funded/i);
    assert.doesNotMatch(refusal.stderr, /@empty/);
    if (mac) assert.match(refusal.stderr, /codex@work/, 'missing named player');
  });
  // Keep the empty key present for this refusal. Omit the fake store, which reports Linux.
  if (mac) await step('--code FAKE_SIGNED_OUT=agy', async () => {
    const result = await launch(['--code', '--turns', '2', 'Write'], { cwd, history: true, env: {
      FAKE_SIGNED_OUT_CONFIG: path.join(home, '.spar', 'profiles', 'codex-work'), FAKE_SIGNED_OUT: 'agy' } });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.log, '', result.stderr + result.log);
    assert.match(result.stderr, /writer.*reviewer.*Available now: codex/i);
    assert.doesNotMatch(result.stderr, /@empty/);
  });
}

async function accounts({ home, reset, launch, step }) {
  const file = path.join(home, '.spar', 'usage.json');
  const play = (name, env, verify) => step(name, async () => {
    verify(await launch(['--players', 'claude,codex', '--turns', '2', 'Write'], { env }));
  });
  const setCap = (value, status) => step('weekly-cap ' + value, async () => {
    assert.equal((await launch(['players', 'weekly-cap', value])).status, status);
  });
  const unverified = weeklyEvent(30, reset);
  await step('prepare unverified', () => {
    claudeAccount('claude');
    createUsage({ home }).observe('claude', unverified);
  });
  const blocked = result => assert.match(result.stderr, /Claude is at 85%/);
  const allowed = result => assert.match(result.log, /^claude /m);
  await play('unverified', { FAKE_CLAUDE_ORG: '' }, blocked);
  for (const method of ['api_key', 'api_key_helper']) {
    await play(method, { FAKE_CLAUDE_AUTH_METHOD: method }, result => assert.match(result.log, /^claude /m, method));
  }
  await setCap('101', 2);
  await setCap('90', 0);
  await step('stored cap', () => assert.equal(JSON.parse(fs.readFileSync(file)).claude.weekly_cap, undefined));
  await play('raised cap', {}, allowed);
  const cap = path.join(home, '.spar', 'weekly-cap');
  for (const text of ['', '0', '101', '9e1', 'x']) {
    await step('write cap ' + JSON.stringify(text), () => fs.writeFileSync(cap, text));
    await play('invalid cap ' + JSON.stringify(text), {}, result => assert.match(result.stderr, /Claude is at 85%/, text));
  }
  await setCap('80', 0);
  await play('restored cap', {}, blocked);
  await play('other org', { FAKE_CLAUDE_ORG: 'another' }, allowed);
  await step('prepare stale reading', () => {
    fs.unlinkSync(file);
    seed(home, 79, 'claude', reset);
    claudeAccount('claude');
    unverified.rate_limit_info.unifiedWindows.seven_day.utilization = 0.85;
    createUsage({ home }).observe('claude', unverified, Date.now() - 24 * 3600000);
  });
  await play('stale unverified', { FAKE_CLAUDE_ORG: '' }, blocked);
  await play('verified', {}, allowed);
  await step('API account', () => assert.equal(createUsage({ home }).refusal('anthropic:claude-sonnet-5-5@work'), undefined));
  await step('clear usage before reset', () => fs.unlinkSync(file));
  await step('seed expired', () => seed(home, 85, 'claude', Math.floor(Date.now() / 1000) - 1));
  await play('expired', {}, allowed);
  await step('mid-match', async () => {
    const event = weeklyEvent(85, reset);
    const mid = await launch(['--players', 'claude,codex', '--turns', '4', 'Write'], { env: { FAKE_CLAUDE_USAGE: JSON.stringify(event) } });
    assert.equal(mid.log.match(/^claude /gm)?.length, 1);
    assert.equal(mid.status, 0, mid.stderr);
    assert.match(mid.stderr, /Claude is at 85%.*codex/i);
    assert.match(mid.stdout, /Version 2 by codex/);
  });
}

module.exports = Object.assign(weekly, { seed });
