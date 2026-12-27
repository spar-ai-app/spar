'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

if (process.platform !== 'darwin') {
  console.log('skipped: code matches with stand-in programs run on macOS');
  process.exit(0);
}

const SENTENCE = 'Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute.';
const MODEL = 'claude-opus-fixture';
const spar = path.resolve(__dirname, '..', '..', 'bin', 'spar.js');
const fakeSource = `'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.env.FAKE_CLAUDE_DIR;
const SENTENCE = ${JSON.stringify(SENTENCE)};
function note(kind, extra) {
  fs.appendFileSync(path.join(dir, 'calls'), kind + ' ' + Date.now() + (extra ? ' ' + extra : '') + '\\n');
}
function read(name, fallback) {
  const file = path.join(dir, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : fallback;
}
function nextPlan() {
  const lines = read('plan', '').split(/\\r?\\n/).map(s => s.trim()).filter(Boolean);
  const step = Number(read('step', '0')) || 0;
  fs.writeFileSync(path.join(dir, 'step'), String(step + 1));
  return lines[step] || 'ok';
}
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function init(tools) {
  emit({ type: 'system', subtype: 'init', model: ${JSON.stringify(MODEL)}, tools: tools || [], mcp_servers: [], permissionMode: 'dontAsk' });
}
function zeroUsage() {
  return { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
}
function renewResult() {
  return { type: 'result', subtype: 'error_during_execution', is_error: true, result: SENTENCE, usage: zeroUsage(), total_cost_usd: 0, session_id: 's' };
}
function replyPrompt(input) {
  const word = nextPlan();
  const good = 'The note is written.';
  if (word === 'renew0') {
    init();
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: SENTENCE }] } });
    emit(renewResult());
    process.exit(0);
  }
  init();
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: good }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: good, usage: { input_tokens: 2, output_tokens: 1 }, session_id: 's' });
  process.exit(0);
}
const args = process.argv.slice(2);
if (args[0] === 'auth') {
  note('auth');
  const mode = read('auth', 'ok').trim() || 'ok';
  if (mode.charAt(0) === '{') {
    process.stdout.write(mode + '\\n');
    process.exit(0);
  }
  if (mode === 'renew') {
    process.stderr.write(SENTENCE + '\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) + '\\n');
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  note('help');
  process.stdout.write('Usage: claude [options]\\n  --model <name>\\n  --output-format <fmt>\\n  --verbose\\n  -p, --print\\n');
  process.exit(0);
}
if (args.includes('--version') || args.includes('-v')) {
  note('version');
  process.stdout.write('2.1.336 (Claude Code)\\n');
  process.exit(0);
}
note('prompt', process.env.CLAUDE_CONFIG_DIR || '-');
let input = '';
let done = false;
function finish() {
  if (done) return;
  done = true;
  const fromArgs = args.filter(a => a !== '-p' && a !== '--print' && !a.startsWith('-')).join(' ');
  replyPrompt(input.trim() || fromArgs);
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', finish);
if (process.stdin.isTTY) finish();
`;

const home = fs.mkdtempSync(path.join(__dirname, '.home-rn-code-'));
const bin = path.join(home, 'bin');
const repo = path.join(home, 'repo');
const fakeDir = path.join(home, 'fake');
const state = path.join(home, 'state');
let child = null;

function alive(proc) {
  return proc && proc.exitCode === null && proc.signalCode === null;
}
function killChild() {
  if (alive(child)) child.kill('SIGKILL');
}
function callsText() {
  const file = path.join(fakeDir, 'calls');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}
function promptCount() {
  return callsText().split(/\n/).filter(line => line.startsWith('prompt')).length;
}
function fail(output) {
  console.log(callsText());
  console.log(output);
  killChild();
  process.exitCode = 1;
}
function makeEnv(renewMs) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: '1',
    SPAR_MANAGED_PATHS: '',
    FAKE_STATE: state,
    FAKE_CLAUDE_DIR: fakeDir,
    SPAR_TEST_DISABLE_AUTO_PROBE: '1',
    SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
    SPAR_TEST_CLAUDE_RENEWAL_MS: String(renewMs),
    PATH: bin + path.delimiter + path.join(__dirname, '..', 'fakes', 'bin') + path.delimiter + process.env.PATH
  };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  delete env.CLAUDE_CONFIG_DIR;
  return env;
}
function writePlan(words) {
  fs.writeFileSync(path.join(fakeDir, 'plan'), words.join('\n') + '\n');
  fs.writeFileSync(path.join(fakeDir, 'step'), '0');
  fs.writeFileSync(path.join(fakeDir, 'calls'), '');
}
function startMatch(env) {
  const args = ['--code', '--auto', '--no-history', '--no-anim', '--no-web', '--turns', '1', '--left', 'claude:claude-opus-fixture', '--right', 'codex', 'edit maple'];
  child = spawn(process.execPath, [spar, ...args], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  return { getOutput: () => output };
}
function waitClose(ms) {
  return new Promise(resolve => {
    if (!alive(child)) return resolve(child.exitCode);
    const timer = setTimeout(() => resolve(null), ms);
    child.on('close', code => { clearTimeout(timer); resolve(code); });
  });
}
function waitFor(getOutput, text, ms) {
  return new Promise(resolve => {
    const start = Date.now();
    const tick = () => {
      if (getOutput().includes(text) || !alive(child) || Date.now() - start > ms) return resolve();
      setTimeout(tick, 50);
    };
    tick();
  });
}

async function main() {
  fs.mkdirSync(bin);
  fs.mkdirSync(repo);
  fs.mkdirSync(fakeDir);
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/usr/bin/env node\n' + fakeSource);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  fs.writeFileSync(path.join(fakeDir, 'auth'), 'ok\n');
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args], { cwd: repo });
    if (result.status !== 0) throw new Error('git failed');
  };
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'edit'), 'edit');
  git('add', '.');
  git('commit', '-qm', 'base');

  writePlan(['ok', 'renew0', 'ok']);
  let env = makeEnv(600);
  let run = startMatch(env);
  let code = await waitClose(40000);
  let output = run.getOutput();
  if (code === null || promptCount() !== 3 || !output.includes('Claude is renewing its sign-in') || !output.includes('The note is written.')) {
    fail(output);
    return;
  }
  console.log('ok case 1 renewing code match');

  writePlan(['ok', 'renew0']);
  env = makeEnv(20000);
  run = startMatch(env);
  await waitFor(run.getOutput, 'asks again', 35000);
  output = run.getOutput();
  if (!output.includes('asks again')) {
    fail(output);
    return;
  }
  spawnSync(process.execPath, [spar, 'stop', '--reason', 'test'], { cwd: repo, env, encoding: 'utf8' });
  code = await waitClose(6000);
  output = run.getOutput();
  if (code === null || code === 0 || !output.includes('spar is stopped') || promptCount() !== 2) {
    fail(output);
    return;
  }
  console.log('ok case 2 stop while renewing');
}

main().catch(err => {
  console.log(String(err && err.stack || err));
  fail(callsText());
}).finally(() => {
  killChild();
  fs.rmSync(home, { recursive: true, force: true });
});
