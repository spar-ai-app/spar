'use strict';
// The --json switch of spar --solo: one JSON line on stdout for every accepted call, with today's exit status.
// Runs the real CLI against the fakes. Runs alone: node test/repairs/a2c-solo-json-switch.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform === 'win32') { console.log('skip: no fake CLIs on Windows'); process.exit(0); }

const BIN = path.join(__dirname, '..', '..', 'bin', 'spar.js');
// Run from a git hook, GIT_DIR and GIT_INDEX_FILE would point the fixture's git at this repo.
for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('GIT_')) delete process.env[k];

// A code match refuses a HOME inside the temp folders, so this one sits one folder above the states.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-a2c-home-'));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-a2c-'));
const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  SPAR_HUB_DIR: path.join(home, 'hub'), SPAR_ERROR_LOG: path.join(temp, 'mcp-errors.log'), SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
  SPAR_MANAGED_PATHS: '', NO_COLOR: '1', FAKE_PASS_AT: '99', PATH: path.join(__dirname, '..', 'fakes', 'bin') + path.delimiter + process.env.PATH };
for (const key of ['SPAR_PLAYER', 'SPAR_LEDGER_DIR']) delete env[key];

const J = (answer, player, model, complete, cause) => JSON.stringify({ answer, player, model, complete, cause }) + '\n';
const claudeInit = t => ({ type: 'system', subtype: 'init', session_id: 's1', tools: [], mcp_servers: [], model: 'opus' });
const claudeText = t => ({ type: 'assistant', session_id: 's1', message: { role: 'assistant', model: 'opus', content: [{ type: 'text', text: t }] } });
const claudeGood = t => ({ type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: t });
const claudeFailure = () => ({ type: 'result', subtype: 'success', is_error: true, session_id: 's1', result: 'boom' });
const codexStart = () => ({ type: 'thread.started', thread_id: 't1' });
const codexText = t => ({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: t } });
const codexGood = () => ({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
const codexFailed = m => ({ type: 'turn.failed', error: { message: m } });
const live = (events, more) => ({ FAKE_LIVE: JSON.stringify({ events, ...more }) });

function run(args, extra = {}) {
  const state = fs.mkdtempSync(path.join(temp, 'state-'));
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: state, encoding: 'utf8', input: '', timeout: 60000,
    env: { ...env, ...extra, FAKE_STATE: state } });
  return { ...r, state };
}

// Launches = lines of <state>/configs.log whose second value is "play"; no file is 0.
function launchCount(state) {
  let text;
  try { text = fs.readFileSync(path.join(state, 'configs.log'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  let count = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (JSON.parse(line)[1] === 'play') count++;
  }
  return count;
}

const cases = [
  { name: '1 claude completes', args: ['--solo', 'claude', '--json', '--no-history', 'Q'],
    extra: live([claudeInit(), claudeText('OK'), claudeGood('OK')]),
    stdout: J('OK', 'claude', 'opus', true, null), status: 0, launches: 1, plainStatus: 0 },
  { name: '2 codex with a wanted model', args: ['--json', '--solo', 'codex', '--no-web', '--left-model', 'wanted', '--no-history', 'Q'],
    extra: live([codexStart(), codexText(' A\nVERDICT: YES\n'), codexGood()]),
    stdout: J('A\nVERDICT: YES', 'codex', null, true, null), status: 0, launches: 2, plainStatus: 0 },
  { name: '3 codex hits a usage limit', args: ['--solo', 'codex', '--no-web', '--json', '--no-history', 'Q'],
    extra: live([codexStart(), codexText('P'), codexFailed("You've hit your usage limit.")], { code: 1 }),
    stdout: J('P', 'codex', null, false, 'limit'), status: 40, launches: 1, plainStatus: 40 },
  { name: '4 claude cut off after text', args: ['--solo', 'claude', '--json', '--no-history', 'Q'],
    extra: live([claudeInit(), claudeText('P'), claudeFailure()], { code: 1 }),
    stdout: J('P', 'claude', 'opus', false, 'cut_off'), status: 43, launches: 1, plainStatus: 43 },
  { name: '5 codex signed out', args: ['--solo', 'codex', '--json', '--no-history', 'Q'], extra: { FAKE_SIGNED_OUT: 'codex' },
    stdout: J('', 'codex', null, false, 'sign_in'), status: 41, launches: 0, plainStatus: 41 },
  { name: '6 unknown player', args: ['--solo', 'missing', '--json', '--no-history', 'Q'], extra: {},
    stdout: J('', 'missing', null, false, 'unavailable'), status: 42, launches: 0 },
  { name: '6 unknown local player', args: ['--solo', 'local:missing', '--json', '--no-history', 'Q'], extra: {},
    stdout: J('', 'local:missing', null, false, 'unavailable'), status: 42, launches: 0 },
  { name: '7 unreadable file', args: ['--solo', 'codex', '-f', 'nope.txt', '--json', '--no-history', 'Q'], extra: {},
    stdout: J('', 'codex', null, false, 'other'), status: 2, launches: 0, plainStatus: 2 },
  { name: '8 --json without --solo', args: ['--json', '--no-history', 'Q'], extra: {},
    stdout: '', status: 2, launches: 0, stderr: '--json needs --solo <player>.' },
  { name: '8 --json with --stream', args: ['--json', '--stream', '--no-history', 'Q'], extra: {},
    stdout: '', status: 2, launches: 0, stderr: '--json needs --solo <player>.' },
  { name: '8 --json and --stream with --solo', args: ['--solo', 'codex', '--stream', '--json', '--no-history', 'Q'], extra: {},
    stdout: '', status: 2, launches: 0, stderr: '--json cannot be used with --stream.' },
];

let bad = 0;
try {
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  require('../private-folder')(path.join(home, '.spar'));

  // First assertion: the exact stdout of example 1.
  const first = run(cases[0].args, cases[0].extra);
  assert.equal(first.stdout, cases[0].stdout, first.stderr);
  assert.equal(first.status, cases[0].status, first.stderr);
  assert.equal(launchCount(first.state), cases[0].launches);

  for (const testCase of cases) {
    const r = run(testCase.args, testCase.extra);
    assert.equal(r.status, testCase.status, testCase.name + ': ' + r.stderr);
    assert.equal(r.stdout, testCase.stdout, testCase.name + ': ' + r.stderr);
    assert.equal(launchCount(r.state), testCase.launches, testCase.name);
    if (testCase.stderr) assert.ok(r.stderr.includes(testCase.stderr), testCase.name + ': ' + r.stderr);
    if (testCase.plainStatus !== undefined) {
      const plain = run(testCase.args.filter(a => a !== '--json'), testCase.extra);
      assert.equal(plain.status, testCase.plainStatus, testCase.name + ' without --json: ' + plain.stderr);
    }
  }
  console.log('ok  a2c: --json for one player');
} catch (error) {
  bad++;
  console.error(error);
} finally {
  for (const dir of [home, temp]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
process.exitCode = bad ? 1 : 0;
