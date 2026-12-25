'use strict';

// Two different models of one account in one match, debate or plan. The same model twice, and a code
// match with only those two seats, stay refused.
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

module.exports = async function checkSameAccount(ok, run, hasSqlite) {
  // One run shows every surface that fails.
  const failures = [];
  async function surface(name, body) {
    try { await body(); ok('same account: ' + name); }
    catch (error) { failures.push(name + ': ' + error.message); }
  }
  // Outside the temp folders, where a code match refuses a HOME.
  const home = fs.mkdtempSync(path.join(__dirname, '.home-same-'));
  const env = { HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub') };
  for (const name of ['.spar', '.spar/profiles', '.spar/profiles/claude-work']) require('./private-folder')(path.join(home, name));
  const opus = 'claude@work:claude-opus-5-6', fable = 'claude@work:claude-fable-5-2';
  const pair = opus + ',' + fable;
  const modelsPlayed = result => result.log.trim().split('\n').map(line => JSON.parse(line.slice(line.indexOf(' ') + 1)))
    .map(args => args[Math.max(args.indexOf('--model'), args.indexOf('-m')) + 1]);
  try {
    await surface('terminal chat names both models in the banner, turns, score line and report', () => {
      for (const [flags, left, right, models] of [
        [['--players', pair], 'claude@work (claude-opus-5-6)', 'claude@work (claude-fable-5-2)', ['claude-opus-5-6', 'claude-fable-5-2']],
        [['--left', 'codex:gpt-6.3-astra', '--right', 'codex:gpt-6.2-sol'], 'ChatGPT (gpt-6.3-astra)', 'ChatGPT (gpt-6.2-sol)', ['gpt-6.3-astra', 'gpt-6.2-sol']],
        [['--left', 'claude', '--right', 'claude', '--left-model', 'opus', '--right-model', 'haiku'], 'Claude (opus)', 'Claude (haiku)', ['opus', 'haiku']],
      ]) {
        const result = run(['--auto', '--no-web', '--turns', '2', ...flags, 'check'], { env });
        assert.equal(result.status, 0, result.stderr);
        const report = result.stderr.slice(result.stderr.indexOf('MATCH REPORT')).split('\n')[1];
        const score = result.stderr.split('\n').find(line => line.startsWith('  score'));
        for (const [shown, parts] of [[result.stderr, [`▌ ${left}  vs  ${right} ▐`, `● ${left} · turn 1`, `● ${right} · turn 2`,
          'Two models of one account share its usage limits.']], [score, [left, right]], [report, [left, right]]]) {
          for (const part of parts) assert.ok(shown.includes(part), part + '\n' + result.stderr);
        }
        assert.deepEqual(modelsPlayed(result).slice(-2), models);
      }
    });

    await surface('terminal chat refuses the same model twice before any player starts', () => {
      for (const flags of [
        ['--players', 'claude,claude'],
        ['--players', opus + ',' + opus],
        ['--players', opus + ',claude@work'],
        ['--players', opus + ',claude@work:opus'],
        ['--players', opus + ',' + opus + '-20261101'],
        ['--players', opus + ',' + opus + '-latest'],
        ['--players', opus + ',' + opus + '@20261101'],
      ]) {
        const result = run(['--auto', '--no-web', '--turns', '2', ...flags, 'check'], { env });
        assert.equal(result.status, 1, flags + result.stderr);
        assert.match(result.stderr, /two different models.*another account or provider/, String(flags));
        assert.equal(result.log, '');
      }
    });

    await surface('a code match refuses two models of one account as writer and reviewer', async () => {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-same-code-'));
      try {
        const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { cwd: repo, encoding: 'utf8' }).trim();
        git('init', '-q');
        git('commit', '--allow-empty', '-qm', 'start');
        const branches = git('branch', '--list');
        const plain = /Two models of one account cannot write and review the same change.*another account or provider/;
        const result = run(['--code', '--auto', '--turns', '2', '--players', pair, 'check'], { cwd: repo, env });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, plain);
        assert.equal(result.log, '');
        // The match engine refuses it too, whoever calls it.
        const stand = () => ({ id: 'codex', name: 'Codex', bin: 'codex', play: () => assert.fail('No player may start.') });
        await assert.rejects(require('../lib/match').play({ cwd: repo, code: true, leftAgent: stand(), rightAgent: stand(), noHistory: true,
          quiet: true, models: { left: 'gpt-6.3-astra', right: 'gpt-6.2-sol' }, efforts: {}, turns: 2, task: 'check' }), plain);
        assert.equal(git('branch', '--list'), branches);
      } finally { fs.rmSync(repo, { recursive: true, force: true }); }
    });

    if (hasSqlite) await surface('terminal history keeps both names under one hub account', () => {
      const result = run(['--auto', '--no-web', '--turns', '2', '--players', pair, 'check'], { env, history: true });
      assert.equal(result.status, 0, result.stderr);
      const [listed] = JSON.parse(run(['history', 'matches'], { env }).stdout);
      assert.deepEqual(listed.players.map(player => [player.id, player.requested_model]), [[opus, 'claude-opus-5-6'], [fable, 'claude-fable-5-2']]);
      const detail = JSON.parse(run(['history', 'match', listed.id], { env }).stdout);
      for (const player of detail.players) {
        assert.deepEqual([player.provider, player.surface, player.profile], ['anthropic', 'claude-code-cli', 'work']);
        assert.notEqual(player.sign_in, 'unknown');
      }
      const db = require('../lib/hub/store').openHubReadOnly(env.SPAR_HUB_DIR);
      try { assert.deepEqual(db.prepare("SELECT label FROM provider_accounts WHERE label LIKE 'claude%'").all().map(row => row.label), ['claude@work']); }
      finally { db.close(); }
    });

    const piece = (title, type, player, depends = []) => ({ title, type, size: 'small', depends, player });
    const plan = (args, pieces) => {
      const result = run(['plan', '--json', ...args, 'write and review'], { env: { ...env, FAKE_REPLY: JSON.stringify(pieces) }, history: true });
      assert.ok(result.stdout, result.stderr);
      return { status: result.status, stderr: result.stderr, ...JSON.parse(result.stdout) };
    };
    await surface('the plan refuses a repeated model before checking or starting it', () => {
      for (const players of [opus + ',' + opus, opus + ',' + opus + '-20261101', opus + ',' + opus + '-latest', opus + ',' + opus + '@20261101', pair + ',' + opus, 'codex,codex', 'agy:pro,agy:pro']) {
        const result = run(['plan', '--players', players, 'write'], { env, history: true });
        assert.match(result.stderr, /two different models/, players + result.stderr);
        assert.equal(result.status, 1);
        assert.equal(result.log, '');
      }
    });
    await surface('the plan seats both models and counts the account usage once', () => {
      const shown = plan(['--players', pair], [piece('One', 'writing', opus), piece('Two', 'research', fable)]);
      assert.equal(shown.status, 0, shown.stderr);
      assert.deepEqual(shown.players, [opus, fable]);
      assert.deepEqual(shown.pieces.map(item => item.player), [opus, fable]);
      assert.deepEqual(shown.models, { [opus]: 'claude-opus-5-6', [fable]: 'claude-fable-5-2' });
      assert.deepEqual(Object.keys(shown.usage), ['claude@work']);
      assert.deepEqual(shown.seat_accounts, { [opus]: 'claude@work', [fable]: 'claude@work' });
      const text = run(['plan', '--players', pair, 'write'], { env: { ...env, FAKE_REPLY: JSON.stringify([piece('One', 'writing', fable)]) }, history: true });
      assert.ok(text.stdout.includes('-> ' + fable), text.stdout + text.stderr);
      // A named planner on the same account keeps its own model.
      const planner = plan(['--players', pair, '--planner', fable], [piece('One', 'writing', opus)]);
      assert.equal(planner.planner, fable);
    });
    await surface('the plan never lets one model review the other without a third player', () => {
      for (const flags of [[], ['--code']]) {
        const work = [piece('Write', flags.length ? 'code' : 'writing', opus), piece('Check', 'review', fable, ['p1'])];
        const alone = plan([...flags, '--players', pair], work);
        assert.equal(alone.status, 3, alone.stderr);
        assert.deepEqual(alone.pieces.map(item => item.player), [opus, null]);
        assert.match(alone.pieces[1].reason, /^no reviewer: no eligible account other than the writer/);
        const third = plan([...flags, '--players', pair + ',codex'], work);
        assert.equal(third.status, 0, third.stderr);
        assert.deepEqual(third.pieces.map(item => item.player), [opus, 'codex']);
      }
    });
    await surface('plan directives reach one model or the whole account', () => {
      const one = plan(['--players', pair + ',codex', '--prefer', 'writing=' + fable], [piece('Write', 'writing')]);
      assert.equal(one.pieces[0].player, fable, one.stderr);
      const none = plan(['--players', pair + ',codex', '--prefer', 'avoid=claude@work'], [piece('Write', 'writing')]);
      assert.equal(none.pieces[0].player, 'codex', none.stderr);
      // One seat keeps its plain ID, and a directive still reads its model.
      const single = prefer => plan(['--players', 'claude:opus,codex', '--prefer', prefer], [piece('Write', 'writing')]);
      const avoided = single('avoid=claude:opus');
      assert.deepEqual([avoided.planner, avoided.pieces[0].player], ['codex', 'codex'], avoided.stderr);
      assert.equal(single('avoid=claude:haiku').planner, 'claude');
      assert.deepEqual([single('writing=claude:opus').pieces[0]].map(item => [item.player, item.source]), [['claude', 'directive']]);
    });
    await surface('an explicit planner cannot send the task to an avoided model', () => {
      const result = run(['plan', '--players', 'claude:opus,codex', '--planner', 'claude', '--prefer', 'avoid=claude:opus', 'write'], { env, history: true });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /avoided by a directive/);
      assert.equal(result.log, '');
    });
    await surface('a Claude planner without a named model counts as haiku for directives', () => {
      const planner = (...prefer) => plan(['--players', 'claude,codex', ...prefer], [piece('Write', 'writing')]).planner;
      assert.equal(planner(), 'claude');
      assert.equal(planner('--prefer', 'avoid=claude:opus'), 'claude');
      assert.equal(planner('--prefer', 'avoid=claude:haiku'), 'codex');
      const named = run(['plan', '--players', 'claude,codex', '--planner', 'claude', '--prefer', 'avoid=claude:haiku', 'write'], { env, history: true });
      assert.equal(named.status, 1, named.stderr);
      assert.match(named.stderr, /avoided by a directive/);
      assert.equal(named.log, '');
    });
    await surface('an avoided model also leaves out a seat whose default model is unknown', () => {
      const avoid = ['--prefer', 'avoid=claude:opus'], work = [piece('Write', 'writing')];
      const unnamed = plan(['--players', 'claude,codex', ...avoid], work);
      assert.deepEqual([unnamed.planner, unnamed.pieces[0].player], ['claude', 'codex'], unnamed.stderr);
      assert.match(unnamed.stderr, /the default model of claude is not known/);
      assert.equal(plan(['--players', 'claude:haiku,codex', ...avoid], work).pieces[0].player, 'claude');
      const alone = plan(['--players', 'claude', ...avoid], work);
      assert.deepEqual([alone.status, alone.pieces[0].player], [3, null], alone.stderr);
      const named = run(['plan', '--players', 'claude,codex', '--planner', 'codex', '--prefer', 'avoid=codex:gpt-6.3-astra', 'write'], { env, history: true });
      assert.equal(named.status, 1, named.stderr);
      assert.match(named.stderr, /avoided by a directive.*default model is not known/);
      assert.equal(named.log, '');
    });
    await surface('a limit learned by a model check changes the planner', () => {
      // Each case has its own home: the reading of one would block the next before its check.
      const limited = (utilization, args, check, extra = {}) => {
        const own = fs.mkdtempSync(path.join(__dirname, '.home-same-'));
        try {
          for (const name of ['.spar', '.spar/profiles', '.spar/profiles/claude-work']) require('./private-folder')(path.join(own, name));
          const usage = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
            unifiedWindows: { seven_day: { utilization, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } };
          const result = run(['plan', ...args, 'write'], { history: true, env: { ...env, HOME: own, USERPROFILE: own,
            SPAR_HUB_DIR: path.join(own, 'hub'), FAKE_CLAUDE_CHECK_USAGE: JSON.stringify(usage),
            FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]), ...extra } });
          check(result, result.log.split('\n').filter(line => line.startsWith('claude ')).length);
        } finally { fs.rmSync(own, { recursive: true, force: true }); }
      };
      const codexPlans = (result, launches) => {
        assert.equal(result.status, 0, result.stderr);
        const shown = JSON.parse(result.stdout);
        assert.deepEqual([shown.planner, shown.pieces[0].player, launches], ['codex', 'codex', 1], result.stderr);
      };
      const wrong = [];
      for (const [name, ...scenario] of [
        ['A', 0.85, ['--json', '--players', 'claude,claude@work,codex', '--prefer', 'avoid=claude:opus', '--prefer', 'avoid=claude@work:opus'],
          (result, launches) => {
            codexPlans(result, launches);
            assert.doesNotMatch(result.stderr, /claude@work model haiku/);
          }, { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-6' }],
        ['B', 0.85, ['--json', '--players', 'claude:haiku,codex'], codexPlans],
        ['C', 0.85, ['--players', 'codex', '--planner', 'claude:haiku'], result => {
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr, /claude couldn't plan this task: out of usage \(Claude is at 85% of its weekly limit/);
          assert.ok(!fs.existsSync(path.join(result.state, 'prompt-1.md')));
        }],
        ['D', 0.79, ['--json', '--players', 'claude:haiku,codex'], result => {
          assert.equal(result.status, 0, result.stderr);
          assert.equal(JSON.parse(result.stdout).planner, 'claude');
        }],
      ]) {
        try { limited(...scenario); } catch (error) { wrong.push(name + ': ' + error.message.slice(0, 600)); }
      }
      assert.deepEqual(wrong, []);
    });
    await surface('a default account redirected to a profile is that profile in chat and in the plan', () => {
      const redirected = { ...env, CLAUDE_CONFIG_DIR: path.join(home, '.spar', 'profiles', 'claude-work') };
      for (const args of [['--auto', '--turns', '2'], ['plan']]) {
        const result = run([...args, '--players', 'claude:claude-opus-5-6,' + opus, 'write'], { env: redirected, history: true });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /two different models/);
        assert.equal(result.log, '');
      }
    });
    await surface('redirected seats share one account in plan JSON', () => {
      const redirected = { ...env, CLAUDE_CONFIG_DIR: path.join(home, '.spar', 'profiles', 'claude-work'),
        FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]) };
      const first = 'claude:claude-opus-5-6';
      const result = run(['plan', '--json', '--players', first + ',' + fable, 'write'], { env: redirected, history: true });
      assert.equal(result.status, 0, result.stderr);
      const shown = JSON.parse(result.stdout);
      assert.deepEqual(shown.players, [first, fable]);
      assert.deepEqual(Object.keys(shown.usage), ['claude']);
      assert.deepEqual(shown.seat_accounts, { [first]: 'claude', [fable]: 'claude' });
    });
    await surface('a redirected bare account and its profile select one plan candidate', () => {
      const redirected = { ...env, CLAUDE_CONFIG_DIR: path.join(home, '.spar', 'profiles', 'claude-work'),
        FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]) };
      for (const [players, expected] of [['claude,' + opus, ['claude@work']], ['claude,claude@work', ['claude']]]) {
        const result = run(['plan', '--json', '--players', players, 'write'], { env: redirected, history: true });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout).players, expected);
      }
    });
    await surface('plan profiles using one environment key cannot repeat a model', () => {
      const result = run(['plan', '--use-api-keys', '--players', 'claude:claude-opus-5-6,' + opus, 'write'], { env, history: true });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /two different models/);
      assert.equal(result.log, '');
    });
    await surface('two aliases that settings point at one model are refused before the task is sent', () => {
      const remapped = { ...env, ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-6', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-6' };
      for (const args of [['--auto', '--no-web', '--turns', '2'], ['plan']]) {
        const result = run([...args, '--players', 'claude:opus,claude:haiku', 'write'], { env: remapped, history: true });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /two different models/);
        assert.ok(!fs.existsSync(path.join(result.state, 'prompt-1.md')));
      }
    });
    await surface('a planner whose settings point it at an avoided model never gets the task', () => {
      const remapped = { ...env, ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-6', FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]) };
      const avoid = ['--prefer', 'avoid=claude:opus'];
      // Claude plays haiku as a planner without a named model, so that turn is checked too.
      for (const players of ['claude:haiku,codex', 'claude,codex']) {
        const named = run(['plan', '--players', players, '--planner', 'claude', ...avoid, 'write'], { env: remapped, history: true });
        assert.equal(named.status, 1, players + named.stderr);
        assert.match(named.stderr, /claude couldn't plan this task: avoided by a directive/);
        assert.ok(!fs.existsSync(path.join(named.state, 'prompt-1.md')), players);
        const automatic = run(['plan', '--json', '--players', players, ...avoid, 'write'], { env: remapped, history: true });
        assert.equal(automatic.status, 0, players + automatic.stderr);
        assert.equal(JSON.parse(automatic.stdout).planner, 'codex', players);
        assert.equal(JSON.parse(automatic.stdout).pieces[0].player, 'codex', players);
        assert.ok(automatic.log.trim().split('\n').at(-1).startsWith('codex '), players);
      }
      // Pieces follow the reported model as well as the name the person typed.
      const assigned = prefer => {
        const result = run(['plan', '--json', '--players', 'claude:haiku,codex', '--planner', 'codex', '--prefer', prefer, 'write'], { env: remapped, history: true });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout).pieces[0];
      };
      assert.equal(assigned('avoid=claude:opus').player, 'codex');
      assert.equal(assigned('avoid=claude:haiku').player, 'codex');
      for (const model of ['opus', 'haiku']) {
        const picked = assigned('writing=claude:' + model);
        assert.deepEqual([picked.player, picked.source], ['claude', 'directive'], model);
      }
    });
    await surface('a directive reaches a redirected account under both of its names', () => {
      const redirected = { ...env, CLAUDE_CONFIG_DIR: path.join(home, '.spar', 'profiles', 'claude-work'),
        FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]) };
      const steer = prefer => {
        const result = run(['plan', '--json', '--players', 'claude:opus,claude@work:haiku,codex', '--prefer', prefer, 'write'], { env: redirected, history: true });
        assert.equal(result.status, 0, prefer + result.stderr);
        const shown = JSON.parse(result.stdout);
        return [shown.planner, shown.pieces[0].player];
      };
      for (const [name, other] of [['claude', 'claude@work'], ['claude@work', 'claude']]) {
        assert.deepEqual(steer('avoid=' + name), ['codex', 'codex'], name);
        // A model in the directive still limits it to that model.
        assert.equal(steer(`writing=${name}:opus`)[1], 'claude:opus', name);
        assert.equal(steer(`avoid=${name}:opus`)[0], 'claude@work:haiku', name);
        const planner = run(['plan', '--players', 'codex', '--planner', other, '--prefer', 'avoid=' + name, 'write'], { env: redirected, history: true });
        assert.equal(planner.status, 1, planner.stderr);
        assert.match(planner.stderr, /avoided by a directive/);
        assert.equal(planner.log, '');
      }
    });
    await surface('a plan directive finds the planner by the model its CLI reports', () => {
      const planner = extra => {
        const result = run(['plan', '--json', '--players', 'codex,claude:haiku', '--prefer', 'plan=claude:opus', 'write'],
          { env: { ...env, FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]), ...extra }, history: true });
        assert.equal(result.status, 0, result.stderr);
        return [JSON.parse(result.stdout).planner, /asked for claude:opus to plan, not available/.test(result.stderr)];
      };
      // Without the directive's model the first of two equally used players plans.
      assert.deepEqual(planner({}), ['codex', true]);
      assert.deepEqual(planner({ ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-6' }), ['claude', false]);
    });
    await surface('the model check of an unnamed planner is not the model of its pieces', () => {
      const result = run(['plan', '--json', '--players', 'claude,codex', '--prefer', 'avoid=claude:opus', '--prefer', 'review=claude:haiku', 'write'],
        { env: { ...env, FAKE_REPLY: JSON.stringify([piece('Check', 'review')]) }, history: true });
      assert.equal(result.status, 0, result.stderr);
      assert.notEqual(JSON.parse(result.stdout).pieces[0].source, 'directive');
    });
    await surface('a preferred planner that is missing is mentioned once', () => {
      const result = run(['plan', '--json', '--players', 'claude,codex', '--prefer', 'avoid=claude:opus', '--prefer', 'plan=gemini', 'write'],
        { env: { ...env, ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-6', FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]) }, history: true });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).planner, 'codex');
      assert.equal(result.stderr.split('asked for gemini to plan').length, 2, result.stderr);
    });
    await surface('a wildcard directive reaches a redirected account under both of its names', () => {
      const reply = { ...env, FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]) };
      const redirected = { ...reply, CLAUDE_CONFIG_DIR: path.join(home, '.spar', 'profiles', 'claude-work') };
      const start = (settings, ...args) => run(['plan', '--json', ...args, 'write'], { env: settings, history: true });
      // The model part also covers the model the CLI reports, and a pattern without a model the whole account.
      for (const [planner, avoid] of [['claude:opus', 'claude@work:opus*'], ['claude@work:opus', 'claude:opus*'],
        ['claude:opus', 'claude@work:*'], ['claude:opus', 'claude@w*']]) {
        const label = planner + ' ' + avoid;
        const named = start(redirected, '--players', 'codex', '--planner', planner, '--prefer', 'avoid=' + avoid);
        assert.equal(named.status, 1, label + named.stderr);
        assert.match(named.stderr, /avoided by a directive/, label);
        assert.equal(named.log, '', label);
        const automatic = start(redirected, '--players', planner + ',codex', '--prefer', 'avoid=' + avoid);
        assert.equal(automatic.status, 0, label + automatic.stderr);
        assert.equal(JSON.parse(automatic.stdout).planner, 'codex', label);
        assert.equal(JSON.parse(automatic.stdout).pieces[0].player, 'codex', label);
      }
      const reported = start({ ...redirected, ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-6' },
        '--players', 'codex', '--planner', 'claude:haiku', '--prefer', 'avoid=claude@work:claude-opus*');
      assert.equal(reported.status, 1, reported.stderr);
      assert.ok(!fs.existsSync(path.join(reported.state, 'prompt-1.md')));
      // Another model of the account, or the same model of another account, stays allowed.
      for (const [settings, avoid] of [[redirected, 'claude@work:haiku*'], [reply, 'claude@work:opus*'], [reply, 'claude@w*']]) {
        const allowed = start(settings, '--players', 'codex', '--planner', 'claude:opus', '--prefer', 'avoid=' + avoid);
        assert.equal(allowed.status, 0, avoid + allowed.stderr);
        assert.equal(JSON.parse(allowed.stdout).planner, 'claude', avoid);
      }
    });
    // The reported name is not a choice a person could type, and the avoid still applies to it.
    await surface('a wildcard avoid reaches a redirected account that reports a name ending in @latest', () => {
      const settings = { ...env, CLAUDE_CONFIG_DIR: path.join(home, '.spar', 'profiles', 'claude-work'),
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus@latest', FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]) };
      const result = run(['plan', '--json', '--players', 'codex', '--planner', 'claude:haiku', '--prefer', 'avoid=claude@work:claude-opus*', 'write'],
        { env: settings, history: true });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /avoided by a directive/);
      assert.ok(!fs.existsSync(path.join(result.state, 'prompt-1.md')));
    });
    await surface('a preferred planner that turns out to be avoided is mentioned once', () => {
      const result = run(['plan', '--json', '--players', 'claude,codex', '--prefer', 'avoid=claude:opus', '--prefer', 'plan=claude', 'write'],
        { env: { ...env, ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-6', FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]) }, history: true });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).planner, 'codex');
      assert.equal(result.stderr.split('asked for claude to plan, not available').length, 2, result.stderr);
    });
    await surface('an automatic planner that reports the model of another seat never gets the task', () => {
      const remapped = { ...env, ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-6', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-6' };
      const redirected = { ...remapped, CLAUDE_CONFIG_DIR: path.join(home, '.spar', 'profiles', 'claude-work') };
      for (const [settings, ...flags] of [[redirected], [remapped, '--use-api-keys']]) {
        const result = run(['plan', ...flags, '--players', 'claude:opus,claude@work:haiku,codex', '--prefer', 'plan=claude@work:haiku', 'write'], { env: settings, history: true });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /two different models/);
        assert.ok(!fs.existsSync(path.join(result.state, 'prompt-1.md')));
      }
    });
    await surface('automatic planning lists a redirected default and its profile once', () => {
      const redirect = { CLAUDE_CONFIG_DIR: path.join(home, '.spar', 'profiles', 'claude-work') };
      const claudes = (extra, ...args) => {
        const result = run(['plan', '--json', ...args, 'write'], { env: { ...env, FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]), ...extra }, history: true });
        assert.equal(result.status, 0, result.stderr);
        const shown = JSON.parse(result.stdout);
        return [shown.players, Object.keys(shown.usage)].map(names => names.filter(name => name.startsWith('claude')));
      };
      assert.deepEqual(claudes({}), [['claude', 'claude@work'], ['claude', 'claude@work']]);
      assert.deepEqual(claudes(redirect), [['claude'], ['claude']]);
      // The planner the person named keeps its own name in the roster.
      assert.deepEqual(claudes(redirect, '--planner', 'claude@work'), [['claude@work'], ['claude@work']]);
    });
    await surface('a reported planner preference beats lower usage', () => {
      const meters = require('../lib/usage');
      const store = meters.createUsage({ home });
      for (const [id, utilization] of [['claude', 0.7], ['claude@work', 0.2]]) {
        meters.claudeAccount(id, require('./fixtures/player-usage.json').signIn);
        store.observe(id, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization } } } });
      }
      const result = run(['plan', '--json', '--players', 'claude@work,claude:haiku', '--prefer', 'plan=claude:opus', 'write'],
        { env: { ...env, ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-6', FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]) }, history: true });
      assert.equal(result.status, 0, result.stderr);
      const shown = JSON.parse(result.stdout);
      assert.equal(shown.planner, 'claude');
      assert.equal(shown.usage['claude@work'].used, 20);
    });
    await surface('terminal chat refuses one API model on both sides', () => {
      const id = 'openrouter:demo/model';
      const result = run(['--auto', '--turns', '2', '--left', id, '--right', id, 'check'], { env: { ...env, OPENROUTER_API_KEY: 'fixture' } });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /The same model on both sides/);
      assert.equal(result.log, '');
    });
    await surface('terminal chat refuses a repeated local player before probing it', () => {
      const result = run(['--auto', '--players', 'local:pond,local:pond', 'check'], { env });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /The same model on both sides/);
      assert.equal(result.log, '');
    });
    await surface('the match engine checks the seated agents in chat too', async () => {
      const { play } = require('../lib/match');
      const played = [];
      const stand = () => ({ id: 'codex', name: 'Codex', bin: 'codex', play: async ({ model }) => { played.push(model); return { text: '<answer>One</answer>' }; } });
      const chat = (right, extra) => play({ code: false, left: 'claude', right: 'codex', leftAgent: stand(), rightAgent: stand(), noHistory: true,
        quiet: true, web: false, models: { left: 'gpt-6.3-astra', right }, efforts: {}, turns: 2, task: 'check', ...extra });
      await assert.rejects(chat('gpt-6.3-astra'), /two different models/);
      await assert.rejects(chat('gpt-6.3-astra', { turns: 1 }), /two different models/);
      assert.deepEqual(played, []);
      await chat('gpt-6.2-sol');
      assert.deepEqual(played, ['gpt-6.3-astra', 'gpt-6.2-sol']);
      assert.equal((await chat('gpt-6.3-astra', { kind: 'plan', turns: 1 })).turns, 1);
    });
    await surface('snapshots, API names and seat names compare as documented', () => {
      const { sameModel, seatName, subscriptionChoice } = require('../lib/players');
      for (const suffix of ['-20261101', '-2026-11-01', '-latest', '@20261101']) assert.ok(sameModel('claude-opus-5-6', 'claude-opus-5-6' + suffix), suffix);
      assert.equal(sameModel('gpt-6.3-astra', 'gpt-6.3-mini'), false);
      assert.equal(seatName(subscriptionChoice('gemini:pro')), 'agy:pro');
      const api = 'gemini:gemini-2.5-flash-lite@20261101';
      assert.deepEqual(subscriptionChoice(api), { id: api });
      assert.equal(seatName(subscriptionChoice('gemini:gemini-2.5-flash-lite')), 'gemini:gemini-2.5-flash-lite');
    });
    if (hasSqlite) await surface('terminal history gives each turn to its own seat, and recall reads the account once', () => {
      const { openHub, addProject, grant } = require('../lib/hub/store');
      const db = openHub(env.SPAR_HUB_DIR);
      try {
        const project = addProject(db, 'Pond');
        grant(db, db.prepare("SELECT id FROM provider_accounts WHERE label = 'claude@work'").get().id, project);
        db.prepare(`INSERT INTO memory_entries(id,scope,project_id,kind,status,content,created_at,updated_at)
          VALUES('pond','project',?,'fact','verified','Choose a blue boat','2026','2026')`).run(project);
        const recalled = run(['--auto', '--no-web', '--turns', '2', '--players', pair, '--recall-project', 'Pond', 'Which boat'], { env, history: true });
        assert.equal(recalled.status, 0, recalled.stderr);
        for (const turn of [1, 2]) assert.equal(recalled.prompt(turn).split('Choose a blue boat').length, 2);
        const id = db.prepare("SELECT id FROM matches WHERE json_extract(raw_json, '$.task') = 'Which boat'").get().id;
        const detail = JSON.parse(run(['history', 'match', id], { env }).stdout);
        assert.deepEqual(detail.turns.map(turn => turn.player), [opus, fable]);
        assert.deepEqual(detail.turns.map(turn => detail.players.find(player => player.side === turn.side).id), [opus, fable]);
        assert.deepEqual(detail.players.map(player => player.cli_version), ['fake-claude 1.0', 'fake-claude 1.0']);
        const replies = db.prepare(`SELECT s.native_id AS seat, m.content FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
          WHERE s.conversation_id = ? AND m.role = 'assistant' ORDER BY m.position`).all(id);
        assert.deepEqual(replies.map(row => [row.seat.split(':').at(-1), /Version \d/.exec(row.content)?.[0]]), [['left', 'Version 1'], ['right', 'Version 2']]);
        run(['--auto', '--no-web', '--players', opus + ',' + opus, 'Twin boats'], { env, history: true });
        const twin = JSON.parse(db.prepare("SELECT raw_json FROM matches WHERE json_extract(raw_json, '$.task') = 'Twin boats'").get().raw_json);
        assert.deepEqual(twin.players.map(player => player.id), [opus]);
        assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_segments WHERE conversation_id = ?').get(twin.id).n, 1);
      } finally { db.close(); }
    });

    if (hasSqlite) {
      const result = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
        path.join(__dirname, 'fakes', 'same-account-connector.js')], { encoding: 'utf8', timeout: 120000 });
      for (const line of result.stdout.split('\n')) if (/^(connector on this computer|remote connector): /.test(line)) ok('same account: ' + line);
      if (result.status !== 0) failures.push(result.stderr || String(result.error));
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
  assert.equal(failures.length, 0, '\n' + failures.join('\n\n'));
};
