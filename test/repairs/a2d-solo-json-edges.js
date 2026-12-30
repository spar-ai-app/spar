'use strict';
// Edge cases for --json with spar --solo. Runs alone: node test/repairs/a2d-solo-json-edges.js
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
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-a2d-home-'));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-a2d-'));
const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  SPAR_HUB_DIR: path.join(home, 'hub'), SPAR_ERROR_LOG: path.join(temp, 'mcp-errors.log'), SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
  SPAR_MANAGED_PATHS: '', NO_COLOR: '1', FAKE_PASS_AT: '99', PATH: path.join(__dirname, '..', 'fakes', 'bin') + path.delimiter + process.env.PATH };
for (const key of ['SPAR_PLAYER', 'SPAR_LEDGER_DIR']) delete env[key];

const J = (answer, player, model, complete, cause) => JSON.stringify({ answer, player, model, complete, cause }) + '\n';
const claudeInit = () => ({ type: 'system', subtype: 'init', session_id: 's1', tools: [], mcp_servers: [], model: 'opus' });
const claudeText = t => ({ type: 'assistant', session_id: 's1', message: { role: 'assistant', model: 'opus', content: [{ type: 'text', text: t }] } });
const claudeGood = t => ({ type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: t });
const codexStart = () => ({ type: 'thread.started', thread_id: 't1' });
const codexText = t => ({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: t } });
const codexGood = () => ({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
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
  { name: '1 fable refused when claude signed out', args: ['--solo', 'fable', '--no-history', '--json', 'Q'],
    extra: { FAKE_SIGNED_OUT: 'claude' },
    stdout: J('', 'fable', null, false, 'unavailable'), status: 42, launches: 0, plainStatus: 42, sameStderr: true },
  { name: '2 fable refused with --use-api-keys', args: ['--solo', 'fable', '--use-api-keys', '--no-history', '--json', 'Q'],
    extra: {},
    stdout: J('', 'fable', null, false, 'unavailable'), status: 42, launches: 0, plainStatus: 42, sameStderr: true },
  { name: '3 claude refused when CLI keeps history', args: ['--solo', 'claude', '--no-history', '--json', 'Q'],
    extra: { FAKE_KEEPS_HISTORY: '1' },
    stdout: J('', 'claude', null, false, 'history'), status: 44, launches: 0, plainStatus: 44 },
  { name: '4 claude completes with history on', args: ['--solo', 'claude', '--json', 'Q'],
    extra: live([claudeInit(), claudeText('OK'), claudeGood('OK')]),
    stdout: J('OK', 'claude', 'opus', true, null), status: 0, launches: 1 },
  { name: '5 --json after -- is prompt text', args: ['--solo', 'codex', '--no-web', '--no-history', '--', '--json'],
    extra: live([codexStart(), codexText('OK'), codexGood()]),
    stdout: 'OK\n', status: 0, launches: 1 },
  { name: '6 duplicate --solo with --json', args: ['--solo', 'codex', '--solo', 'claude', '--json', 'Q'],
    extra: {},
    stdout: '', status: 2, launches: 0, stderr: 'Use --solo once.' },
  { name: '7 --help with --json', args: ['--solo', 'codex', '--json', '--help'],
    extra: {}, sameAsPlain: true, status: 0, launches: 0 },
  { name: '7 --version with --json', args: ['--solo', 'codex', '--json', '--version'],
    extra: {}, sameAsPlain: true, status: 0, launches: 0 },
  { name: '8 ordinary --stream without --json', args: ['--solo', 'codex', '--no-web', '--no-history', '--stream', 'Q'],
    extra: live([codexStart(), codexText('OK'), codexGood()]),
    stdout: 'OK\n', status: 0, launches: 1 },
];

let bad = 0;
try {
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  require('../private-folder')(path.join(home, '.spar'));

  // First assertion: the exact stdout of example 1.
  for (const testCase of cases) {
    const r = run(testCase.args, testCase.extra);
    if (testCase.sameAsPlain) {
      const plain = run(testCase.args.filter(a => a !== '--json'), testCase.extra);
      assert.equal(r.stdout, plain.stdout, testCase.name + ': ' + r.stderr);
      assert.equal(r.stderr, plain.stderr, testCase.name + ' stderr without --json');
      assert.equal(r.status, plain.status, testCase.name + ' status without --json');
      assert.ok(r.stdout.length > 0 || r.stderr.length > 0, testCase.name + ': empty stdout and stderr');
      assert.equal(r.status, testCase.status, testCase.name + ': ' + r.stderr);
      assert.equal(plain.status, testCase.status, testCase.name + ' without --json: ' + plain.stderr);
      assert.equal(launchCount(r.state), testCase.launches, testCase.name);
      assert.equal(launchCount(plain.state), testCase.launches, testCase.name + ' without --json');
      continue;
    }
    assert.equal(r.stdout, testCase.stdout, testCase.name + ': ' + r.stderr);
    assert.equal(r.status, testCase.status, testCase.name + ': ' + r.stderr);
    assert.equal(launchCount(r.state), testCase.launches, testCase.name);
    if (testCase.stderr) assert.ok(r.stderr.includes(testCase.stderr), testCase.name + ': ' + r.stderr);
    if (testCase.plainStatus !== undefined) {
      const plain = run(testCase.args.filter(a => a !== '--json'), testCase.extra);
      assert.equal(plain.status, testCase.plainStatus, testCase.name + ' without --json: ' + plain.stderr);
      assert.equal(launchCount(plain.state), testCase.launches, testCase.name + ' without --json');
      if (testCase.sameStderr) {
        assert.equal(r.stderr, plain.stderr, testCase.name + ' stderr without --json');
        assert.ok(r.stderr.length > 0, testCase.name + ': empty stderr');
      }
    }
  }
} catch (error) {
  bad++;
  console.error(error);
} finally {
  for (const dir of [home, temp]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
process.exitCode = bad ? 1 : 0;
