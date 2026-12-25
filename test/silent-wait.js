'use strict';

// SILENT-HANG: before the first turn spar says what it waits for, and never waits for input forever.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

module.exports = async function testSilentWait(ok, { code }) {
  await notices(ok);
  const input = new (require('node:stream').PassThrough)();
  const read = require('../lib/waiting').readInput(input);
  input.destroy(Object.assign(new Error('read EIO'), { code: 'EIO' }));
  await assert.rejects(read, { message: 'spar could not read standard input (EIO). Nothing was sent.', code: 'INPUT_ERROR' });
  ok('an input that fails is refused with a plain message');
  // Outside the temp folders, where a code match refuses a HOME.
  const home = fs.mkdtempSync(path.join(__dirname, '.home-silent-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-silent-'));
  try {
    require('./private-folder')(path.join(home, '.spar'));
    let runs = 0;
    const start = (args, cwd = work, extra = {}) => {
      const state = path.join(work, 'state-' + ++runs);
      fs.mkdirSync(state);
      const child = spawn(process.execPath, [...process.execArgv, '--require', path.join(__dirname, 'fakes', 'short-wait.js'),
        path.join(__dirname, '..', 'bin', 'spar.js'), '--no-history', ...args], { cwd, timeout: 20_000,
        env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
          SPAR_HUB_DIR: path.join(home, 'hub'), FAKE_STATE: state, FAKE_PASS_AT: '99', FAKE_FAIL: '', NO_COLOR: '1', SPAR_MANAGED_PATHS: '',
          PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH, ...extra } });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.stdin.on('error', () => {}); // spar closes its end when the wait runs out.
      const done = new Promise(resolve => child.on('close', status => resolve({ status, stdout, stderr })));
      return { child, state, done };
    };
    const unfed = async (args, cwd) => {
      const { child, state, done } = start(args, cwd);
      const result = await done;
      child.stdin.destroy();
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Still getting ready: waiting for piped input to end/);
      assert.match(result.stderr, /Nothing was sent/);
      assert.ok(!fs.existsSync(path.join(state, 'prompt-1.md')));
    };
    await unfed(['--auto', '--left', 'codex', '--right', 'claude', '--turns', '2', 'Name a boat']);
    if (code) {
      const repo = path.join(work, 'repo');
      fs.mkdirSync(repo);
      const git = (...args) => assert.equal(spawnSync('git', args, { cwd: repo }).status, 0);
      git('init', '-q');
      git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'start');
      fs.writeFileSync(path.join(home, '.spar', 'lockdown-probes.json'), JSON.stringify([{ passed: true, provider: 'gemini-code',
        platform: 'darwin', recipe: require('../lib/connector-recipes').recipes['gemini-code'].id, version: '1.5.23' }]), { mode: 0o600 });
      await unfed(['--code', '--left', 'codex', '--left-model', 'gpt-6.3-astra', '--right', 'gemini', '--turns', '2', 'edit code'], repo);
    }
    ok('input that never ends is named after a few seconds and ends the match with exit code 2');

    const slow = start(['--auto', '--left', 'codex', '--right', 'claude', '--turns', '2', 'Name a boat']);
    slow.child.stdin.write('The boat is ');
    await delay(2500);
    slow.child.stdin.write('wooden.');
    await delay(2500);
    slow.child.stdin.end();
    const result = await slow.done;
    assert.equal(result.status, 0, result.stderr);
    assert.match(fs.readFileSync(path.join(slow.state, 'prompt-1.md'), 'utf8'), /The boat is wooden\./);
    ok('input that keeps coming is read whole, however long it takes');

    // Claude at its weekly limit: every other account is asked, one after another.
    require('./weekly').seed(home, 80);
    const capped = start(['--auto', '--turns', '2', 'Name a boat'], work, {
      FAKE_SIGN_IN_WAIT: 'codex:5000', FAKE_CLAUDE_ORG: require('./fixtures/player-usage.json').signIn.orgId });
    capped.child.stdin.end();
    const replaced = await capped.done;
    assert.match(replaced.stderr, /Claude is at 80%/);
    assert.match(replaced.stderr, /Still getting ready: checking ChatGPT\./);
    ok('a slow account check names the account');
    fs.rmSync(path.join(home, '.spar', 'usage.json'));

    // A local player with auto-pick on makes spar read the input early, to choose the players.
    const picked = start(['--auto', '--turns', '2', 'Name a boat'], work, { FAKE_SIGN_IN_WAIT: 'claude:5000',
      NODE_OPTIONS: '--require ' + JSON.stringify(path.join(__dirname, 'fakes', 'auto-local.js')) });
    picked.child.stdin.end();
    const seated = await picked.done;
    assert.equal(seated.status, 0, seated.stderr);
    assert.match(seated.stderr, /skipped: Qwen, subscription players are available/);
    assert.match(seated.stderr, /Still getting ready: checking the players\./);
    assert.doesNotMatch(seated.stderr, /waiting for piped input/);
    ok('input that has ended is not named while the players are chosen');
  } finally {
    for (const dir of [home, work]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
};

async function notices(ok) {
  const { limits, watchStart } = require('../lib/waiting');
  const { notice } = limits;
  assert.ok(notice <= 3000, 'the first line comes about 3 s after the start');
  limits.notice = 50;
  const said = [];
  const watch = watchStart(line => said.push(line));
  try {
    await delay(400);
    assert.deepEqual(said, ['Still getting ready: starting.']);
    watch.step('one');
    await delay(400);
    watch.step('told already', true);
    await delay(400);
    watch.stop();
    watch.step('after the stop');
    await delay(400);
    assert.deepEqual(said, ['Still getting ready: starting.', 'Still getting ready: one.']);
  } finally {
    watch.stop();
    limits.notice = notice;
  }
  ok('a slow start names each step once, and nothing after it ends');
}

if (require.main === module) {
  const { CODE_PLATFORMS } = require('../lib/run');
  module.exports(line => console.log('ok - ' + line), { code: CODE_PLATFORMS.includes(process.platform) })
    .catch(error => { console.error(error); process.exitCode = 1; });
}
