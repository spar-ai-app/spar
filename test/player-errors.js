'use strict';

// How a failed player turn is named, and what a refused large diff says. Runs alone: node test/player-errors.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'spar.js');
// Run from a git hook, GIT_DIR and GIT_INDEX_FILE would point the fixture's git at this repo.
for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('GIT_')) delete process.env[k];

// A code match refuses a HOME inside the temp folders, so this one sits beside the tests.
const home = fs.mkdtempSync(path.join(__dirname, '.home-errors-'));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-errors-'));
const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  SPAR_HUB_DIR: path.join(home, 'hub'), SPAR_ERROR_LOG: path.join(temp, 'mcp-errors.log'), SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
  SPAR_MANAGED_PATHS: '', NO_COLOR: '1', FAKE_PASS_AT: '99', PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH };
for (const key of ['SPAR_PLAYER', 'SPAR_LEDGER_DIR']) delete env[key];

function run(args, extra = {}, cwd) {
  const state = fs.mkdtempSync(path.join(temp, 'state-'));
  const r = spawnSync(process.execPath, [BIN, '--no-history', ...args], { cwd: cwd || state, encoding: 'utf8', input: '', timeout: 60000,
    env: { ...env, ...extra, FAKE_STATE: state } });
  return { ...r, state };
}

const init = { type: 'system', subtype: 'init', session_id: 'sess-errors', tools: [], mcp_servers: [] };
const broke = (result, more) => ({ type: 'result', subtype: 'success', is_error: true, session_id: 'sess-errors', result, ...more });
const thread = { type: 'thread.started', thread_id: 'thread-errors' };
const live = (events, more) => ({ FAKE_LIVE: JSON.stringify({ events, ...more }) });
const claude = (result, more) => run(['--solo', 'claude', 'Name a boat'], live([init, result], { code: 1, ...more }));
const codex = (events, more) => run(['--solo', 'codex', '--no-web', 'Name a boat'], live([thread, ...events], { code: 1, ...more }));
const failed = message => codex([{ type: 'turn.failed', error: { message } }]);
const match = result => run(['--auto', '--turns', '1', '--players', 'claude,codex', 'x'], live([init, result]));

const signIn = /sign-in on this computer has expired or is missing/;
const tooLong = /prompt is too long for its model/;
const tests = {
  'an expired token is a sign-in problem in either wording'() {
    for (const message of ['Provided authentication token is expired. Please try signing in again.',
      'Your access token is expired.', 'Try logging in again.']) {
      const r = failed(message);
      assert.match(r.stderr, signIn, message);
    }
  },
  'the context limit and token count wordings are too long'() {
    const limit = 'input length and `max_tokens` exceed context limit: 198000 + 21333 > 200000';
    for (const message of [limit, 'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).']) {
      const r = failed(message);
      assert.match(r.stderr, tooLong, message);
    }
    const r = match(broke(limit));
    assert.deepEqual([r.status, r.stdout], [1, ''], r.stderr);
    assert.match(r.stderr, tooLong);
  },
  'a plain terminal reason does not hide what stderr says'() {
    const r = claude(broke('', { terminal_reason: 'completed' }), { stderr: 'Not logged in · Please run /login' });
    assert.match(r.stderr, signIn);
    const long = claude(broke('', { terminal_reason: 'prompt_too_long' }));
    assert.match(long.stderr, tooLong);
  },
  'a reconnect notice does not hide what stderr says'() {
    const retry = { type: 'error', message: 'Reconnecting... 2/5' };
    const r = codex([retry], { stderr: 'Not logged in. Run codex login.' });
    assert.match(r.stderr, signIn);
    assert.match(codex([retry]).stderr, /Reconnecting\.\.\. 2\/5/);
    const limit = codex([{ type: 'error', message: 'You have hit your usage limit.' }], { stderr: 'some log line' });
    assert.match(limit.stderr, /hit your plan's usage limit/);
  },
  'a long error list keeps the reason'() {
    const errors = ['Prompt is too long', 'one', 'two', 'three', 'four', 'five', 'six'];
    const r = match(broke('', { errors }));
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, tooLong);
    assert.match(r.stderr, /Prompt is too long/);
  },
  'a refusal after your answer names whose diff it is and shows the first error'() {
    if (!require('../lib/run').CODE_PLATFORMS.includes(process.platform)) return;
    const repo = fs.mkdtempSync(path.join(temp, 'repo-'));
    const git = args => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    git(['init', '-q']); fs.writeFileSync(path.join(repo, 'app.js'), '1\n'); git(['add', '-A']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start']);
    const tty = path.join(temp, 'terminal.cjs');
    fs.writeFileSync(tty, `process.stdin.isTTY = true; process.stderr.isTTY = true;
      require(${JSON.stringify(require.resolve('../lib/ui'))}).ask = async prompt => { console.error(prompt); return 'Calgary'; };`);
    const r = run(['--code', '--turns', '4', '--no-anim', 'add notes'],
      { NODE_OPTIONS: '--require ' + JSON.stringify(tty), FAKE_ASK: 'codex', FAKE_ASK_FILES: '3000', FAKE_LOSE: 'codex' }, repo);
    assert.match(r.stderr, /asked you something/, r.stderr);
    assert.match(r.stderr, /No conversation found[\s\S]*diff of ChatGPT's last turn is [\s\S]*so ChatGPT was not started again\./, r.stderr);
  },
};

let bad = 0;
try {
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  require('./private-folder')(path.join(home, '.spar'));
  for (const [name, test] of Object.entries(tests)) {
    try { test(); console.log('ok  ' + name); } catch (error) { bad++; console.log('FAIL  ' + name + '\n' + String(error.message).slice(0, 1500)); }
  }
} finally {
  for (const dir of [home, temp]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
process.exitCode = bad ? 1 : 0;
