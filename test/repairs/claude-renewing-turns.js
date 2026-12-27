'use strict';
// F17: Claude renewing its sign-in. Made-up claude, real bin/spar.js and lib.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SENTENCE = 'Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute.';
const MODEL = 'claude-opus-fixture';
const CHECK_PROMPT = 'Reply only with OK.';
const RENEWING_LINE = 'Claude is renewing its sign-in. spar asks again in about a minute.';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-home-'));
const before = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  PATH: process.env.PATH,
  SPAR_TEST_DISABLE_AUTO_PROBE: process.env.SPAR_TEST_DISABLE_AUTO_PROBE,
  SPAR_TEST_DISABLE_API_KEYCHAIN: process.env.SPAR_TEST_DISABLE_API_KEYCHAIN,
  SPAR_TEST_CLAUDE_RENEWAL_MS: process.env.SPAR_TEST_CLAUDE_RENEWAL_MS,
  FAKE_CLAUDE_DIR: process.env.FAKE_CLAUDE_DIR,
};

process.env.HOME = process.env.USERPROFILE = home;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.SPAR_TEST_DISABLE_AUTO_PROBE = '1';
process.env.SPAR_TEST_DISABLE_API_KEYCHAIN = '1';
process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = '400';

const answers = path.join(home, 'answers');
const bin = path.join(home, 'bin');
const work = path.join(home, 'work');
const profile = path.join(home, '.claude');
const creds = path.join(profile, '.credentials.json');
const lockDir = path.join(profile, '.oauth_refresh.lock');
const noteFile = path.join(home, '.spar', 'claude-renewing.json');
const spar = path.join(__dirname, '..', '..', 'bin', 'spar.js');
const planFile = path.join(answers, 'plan');
const authFile = path.join(answers, 'auth');
const stepFile = path.join(answers, 'step');
const callsFile = path.join(answers, 'calls');
const fakePath = path.join(answers, 'fake-claude.js');

fs.mkdirSync(answers, { recursive: true });
fs.mkdirSync(bin, { recursive: true });
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
fs.writeFileSync(creds, '{"claudeAiOauth":{"note":"made up"}}');

const fakeSource = `'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.env.FAKE_CLAUDE_DIR;
const SENTENCE = ${JSON.stringify(SENTENCE)};
const CHECK_PROMPT = ${JSON.stringify(CHECK_PROMPT)};
function note(kind) {
  fs.appendFileSync(path.join(dir, 'calls'), kind + ' ' + Date.now() + '\\n');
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
function init() {
  emit({ type: 'system', subtype: 'init', model: ${JSON.stringify(MODEL)}, tools: [], mcp_servers: [], permissionMode: 'dontAsk' });
}
function zeroUsage() {
  return { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
}
function replyPrompt(input) {
  const word = nextPlan();
  const check = String(input).trim() === CHECK_PROMPT;
  const good = check ? 'OK' : 'The note is written.';
  if (word === 'renew0' || word === 'renew1') {
    init();
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: SENTENCE }] } });
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: SENTENCE, usage: zeroUsage(), total_cost_usd: 0, session_id: 's' });
    process.exit(word === 'renew1' ? 1 : 0);
  }
  if (word === 'stderr') {
    process.stderr.write(SENTENCE + '\\n');
    process.exit(1);
  }
  if (word === 'text') {
    init();
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }] } });
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: SENTENCE }] } });
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: SENTENCE, usage: zeroUsage(), total_cost_usd: 0, session_id: 's' });
    process.exit(1);
  }
  if (word === 'tokens') {
    init();
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: SENTENCE, usage: { input_tokens: 12, output_tokens: 4 }, total_cost_usd: 0, session_id: 's' });
    process.exit(1);
  }
  if (word === 'tool') {
    init();
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'true' } }] } });
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: SENTENCE, usage: zeroUsage(), total_cost_usd: 0, session_id: 's' });
    process.exit(1);
  }
  if (word === 'quote') {
    const text = 'A log line said: ' + SENTENCE + ' Then the work finished.';
    init();
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    emit({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 3, output_tokens: 8 }, session_id: 's' });
    process.exit(0);
  }
  if (word === 'limit') {
    init();
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Claude usage limit reached. Try again later.', usage: zeroUsage(), session_id: 's' });
    process.exit(1);
  }
  if (word === 'signedout') {
    process.stderr.write('Not logged in · Please run /login\\n');
    process.exit(1);
  }
  if (word === 'q') {
    init();
    emit({ type: 'error', message: SENTENCE });
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: good }] } });
    emit({ type: 'result', subtype: 'success', is_error: false, result: good, usage: { input_tokens: 2, output_tokens: 1 }, session_id: 's' });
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
  if (mode === 'renew') {
    process.stderr.write(SENTENCE + '\\n');
    process.exit(1);
  }
  if (mode === 'signedout') {
    process.stdout.write(JSON.stringify({ loggedIn: false, authMethod: 'none' }) + '\\n');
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
note('prompt');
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

fs.writeFileSync(fakePath, fakeSource);
process.env.FAKE_CLAUDE_DIR = answers;

if (process.platform === 'win32') {
  // A hard link to the running program cannot be deleted at the end on Node 18 and 20.
  fs.copyFileSync(process.execPath, path.join(bin, 'node.exe'));
  const cliDir = path.join(bin, 'node_modules', '@anthropic-ai', 'claude-code');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.copyFileSync(fakePath, path.join(cliDir, 'cli.js'));
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@"%~dp0\\node.exe" "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n');
} else {
  fs.writeFileSync(path.join(bin, 'claude'), '#!' + process.execPath + '\n' + fakeSource, { mode: 0o755 });
}

process.env.PATH = [bin, process.env.PATH || (process.platform === 'win32' ? '' : '/usr/bin:/bin')].filter(Boolean).join(path.delimiter);

function restoreEnv() {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
process.on('exit', () => {
  restoreEnv();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const { AGENTS } = require('../../lib/agents');
const { checkModel, connectorRefusal, probeFile, recipes } = require('../../lib/connector-recipes');

function writeLockdownPass() {
  const file = probeFile();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const pass = {
    passed: true,
    provider: 'claude',
    platform: process.platform,
    recipe: recipes.claude.id,
    version: '2.1.336 (Claude Code)',
  };
  fs.writeFileSync(file, JSON.stringify([pass]), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function reset(plan, auth) {
  fs.writeFileSync(planFile, (plan || ['ok']).join('\n') + '\n');
  fs.writeFileSync(authFile, (auth || 'ok') + '\n');
  fs.writeFileSync(stepFile, '0');
  fs.writeFileSync(callsFile, '');
  try { fs.unlinkSync(noteFile); } catch {}
  try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
}

function callLines() {
  if (!fs.existsSync(callsFile)) return [];
  return fs.readFileSync(callsFile, 'utf8').split(/\r?\n/).filter(Boolean).map(line => {
    const [kind, time] = line.split(' ');
    return { kind, time: Number(time) };
  });
}
function kinds() { return callLines().map(row => row.kind); }
function promptCount() { return kinds().filter(kind => kind === 'prompt').length; }
function helpCount() { return kinds().filter(kind => kind === 'help').length; }

function betweenPromptsQuiet() {
  const list = kinds();
  const first = list.indexOf('prompt');
  const second = list.indexOf('prompt', first + 1);
  assert.ok(first >= 0 && second > first, 'expected two prompt calls, got ' + list.join(','));
  const mid = list.slice(first + 1, second).filter((k) => k !== 'version');
  assert.deepEqual(mid, [], 'claude started ' + mid.join(',') + ' between the two calls');
}

function textOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  return String(value.message || '');
}

async function capture(fn) {
  try {
    const value = await fn();
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error, value: error };
  }
}

function playClaude(prompt, extra) {
  return AGENTS.claude.play(Object.assign({
    prompt,
    cwd: work,
    model: MODEL,
    web: false,
    connector: false,
  }, extra || {}));
}

function snapshot(file) {
  if (!fs.existsSync(file)) return null;
  const st = fs.lstatSync(file);
  const body = st.isDirectory() ? '' : fs.readFileSync(file);
  return { mtimeMs: st.mtimeMs, size: st.size, body: Buffer.isBuffer(body) ? body.toString('utf8') : body, mode: st.mode };
}
function assertSame(file, beforeSnap, label) {
  const now = snapshot(file);
  assert.ok(beforeSnap && now, label + ' missing');
  assert.equal(now.mtimeMs, beforeSnap.mtimeMs, label + ' time changed');
  assert.equal(now.body, beforeSnap.body, label + ' content changed');
}

function childEnv() {
  return {
    HOME: home,
    USERPROFILE: home,
    PATH: process.env.PATH,
    TMPDIR: os.tmpdir(),
    FAKE_CLAUDE_DIR: answers,
    SPAR_TEST_DISABLE_AUTO_PROBE: '1',
    SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
    SPAR_TEST_CLAUDE_RENEWAL_MS: '400',
  };
}

function runSpar(args) {
  return spawnSync(process.execPath, [spar, ...args], {
    cwd: work,
    env: childEnv(),
    encoding: 'utf8',
    timeout: 30000,
  });
}

function parseList(stdout) {
  const text = String(stdout || '').trim();
  const start = text.indexOf('{') >= 0 && (text.indexOf('[') < 0 || text.indexOf('{') < text.indexOf('[')) ? text.indexOf('{') : text.indexOf('[');
  const json = JSON.parse(start >= 0 ? text.slice(start) : text);
  const rows = Array.isArray(json) ? json : json.players || json.list || json.rows || [];
  return rows.find(row => row && (row.id === 'claude' || row.name === 'claude' || row.player === 'claude' || row.agent === 'claude'));
}

function assertNoAuth() {
  assert.equal(kinds().includes('auth'), false, 'checkModel called auth: ' + kinds().join(','));
}

async function checkOnce(connector) {
  return checkModel(AGENTS.claude, MODEL, { connector: !!connector });
}

function assertCheckOk(got) {
  assert.equal(got.ok, true, textOf(got.error));
  assert.equal(got.value, MODEL);
  assertNoAuth();
}

function watchPlay() {
  const texts = [];
  const renewing = [];
  return {
    texts,
    renewing,
    onText(chunk) {
      texts.push({ text: String(chunk), prompts: promptCount() });
    },
    onRenewing(line) {
      renewing.push(String(line));
    },
  };
}

function assertCaseC(got, watch) {
  assert.equal(got.ok, true, textOf(got.error));
  assert.match(String(got.value && got.value.text || ''), /note is written/);
  assert.doesNotMatch(String(got.value && got.value.text || ''), /another Claude Code process is refreshing it|exited mid-refresh/i);
  assert.deepEqual(watch.renewing, [RENEWING_LINE]);
  for (const row of watch.texts) {
    if (row.prompts >= 2) {
      assert.equal(row.text.includes(SENTENCE), false, 'onText after the second call held the sentence');
    }
  }
  assert.equal(promptCount(), 2, kinds().join(','));
  betweenPromptsQuiet();
}

let cases = 0;
function ok(name) {
  cases += 1;
  console.log('ok ' + name);
}

(async () => {
  writeLockdownPass();
  assert.equal(connectorRefusal('claude'), null);

  reset(['renew0', 'ok']);
  {
    const got = await capture(() => checkOnce(false));
    assertCheckOk(got);
    assert.equal(promptCount(), 2, kinds().join(','));
    betweenPromptsQuiet();
    assert.equal(helpCount(), 1, 'help calls: ' + helpCount());
    ok('a-exit0-terminal');
  }

  reset(['renew1', 'ok']);
  {
    const got = await capture(() => checkOnce(false));
    assertCheckOk(got);
    assert.equal(promptCount(), 2, kinds().join(','));
    betweenPromptsQuiet();
    assert.equal(helpCount(), 1, 'help calls: ' + helpCount());
    ok('a-exit1-terminal');
  }

  reset(['renew0', 'ok']);
  {
    const got = await capture(() => checkOnce(true));
    assertCheckOk(got);
    assert.equal(promptCount(), 2, kinds().join(','));
    betweenPromptsQuiet();
    ok('a-exit0-connector');
  }

  reset(['renew1', 'ok']);
  {
    const got = await capture(() => checkOnce(true));
    assertCheckOk(got);
    assert.equal(promptCount(), 2, kinds().join(','));
    betweenPromptsQuiet();
    ok('a-exit1-connector');
  }

  reset(['renew0', 'renew1']);
  {
    const got = await capture(() => checkOnce(false));
    assert.equal(got.ok, false, 'second failure should not pass');
    const said = textOf(got.error);
    assert.match(said, /still renewing its sign-in/);
    assert.match(said, /was not checked/);
    assert.doesNotMatch(said, /could not verify/i);
    assert.equal(got.error.runFailure, 'sign_in_renewing');
    assert.equal(promptCount(), 2, kinds().join(','));
    assertNoAuth();
    ok('b');
  }

  reset(['renew0', 'ok']);
  {
    const watch = watchPlay();
    const got = await capture(() => playClaude('Write a short note.', { onText: watch.onText, onRenewing: watch.onRenewing }));
    assertCaseC(got, watch);
    ok('c-chat');
  }

  reset(['renew1', 'ok']);
  {
    const watch = watchPlay();
    const got = await capture(() => playClaude('Work alone on a note.', { solo: true, onText: watch.onText, onRenewing: watch.onRenewing }));
    assertCaseC(got, watch);
    ok('c-alone');
  }

  reset(['renew0', 'ok']);
  {
    const watch = watchPlay();
    const got = await capture(() => playClaude('Write a short note.', { connector: true, onText: watch.onText, onRenewing: watch.onRenewing }));
    assertCaseC(got, watch);
    ok('c-connector');
  }

  for (const [name, word, begun] of [
    ['d-text', 'text', true],
    ['d-tool', 'tool', true],
    ['d-tokens', 'tokens', true],
    ['d-stderr', 'stderr', false],
  ]) {
    reset([word, 'ok']);
    const got = await capture(() => playClaude('Write a short note.', { onText() {} }));
    assert.equal(got.ok, false, name + ' should not succeed');
    assert.equal(promptCount(), 1, name + ' started a second call: ' + kinds().join(','));
    const said = textOf(got.error);
    if (begun) assert.match(said, /renewal interrupted this turn|did not ask again/);
    else assert.match(said, /is renewing its sign-in/);
    ok(name);
  }

  reset(['renew0', 'ok']);
  {
    const ac = new AbortController();
    const pending = capture(() => checkModel(AGENTS.claude, MODEL, { connector: false, signal: ac.signal }));
    for (const end = Date.now() + 8000; promptCount() < 1 && Date.now() < end;) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(promptCount() >= 1, true, 'first check call never started');
    await new Promise(resolve => setTimeout(resolve, 40));
    ac.abort();
    const abortAt = Date.now();
    const got = await pending;
    assert.equal(got.ok, false);
    assert.ok(Date.now() - abortAt < 1000, 'abort took too long');
    assert.equal(promptCount(), 1, 'second call ran after abort: ' + kinds().join(','));
    assertNoAuth();
    ok('e');
  }

  reset(['quote']);
  {
    const got = await capture(() => playClaude('Quote the log.', { onText() {} }));
    assert.equal(got.ok, true, textOf(got.error));
    assert.match(String(got.value && got.value.text || ''), /another Claude Code process is refreshing it|exited mid-refresh/i);
    assert.equal(promptCount(), 1, kinds().join(','));
    ok('g');
  }

  const credsBefore = snapshot(creds);
  reset(['renew0', 'renew1']);
  {
    const failed = await capture(() => checkOnce(false));
    assert.equal(failed.ok, false);
    const listed = runSpar(['players', 'list', '--json']);
    assert.equal(listed.status, 0, listed.stderr || listed.stdout);
    const row = parseList(listed.stdout);
    assert.ok(row, listed.stdout);
    assert.equal(row.state, 'renewing');
    assert.equal(row.signed_in, true);
    ok('i-after-failure');
  }

  reset(['ok']);
  {
    await capture(() => checkOnce(false));
    fs.mkdirSync(lockDir, { recursive: true });
    const lockBefore = snapshot(lockDir);
    const listed = runSpar(['players', 'list', '--json']);
    assert.equal(listed.status, 0, listed.stderr || listed.stdout);
    const row = parseList(listed.stdout);
    assert.ok(row, listed.stdout);
    assert.equal(row.state, 'renewing');
    assert.equal(row.signed_in, true);
    assertSame(lockDir, lockBefore, 'fresh lock');
    ok('i-fresh-lock');

    const old = (Date.now() - 61000) / 1000;
    fs.utimesSync(lockDir, old, old);
    const aged = snapshot(lockDir);
    const listedOld = runSpar(['players', 'list', '--json']);
    assert.equal(listedOld.status, 0, listedOld.stderr || listedOld.stdout);
    const rowOld = parseList(listedOld.stdout);
    assert.ok(rowOld, listedOld.stdout);
    assert.notEqual(rowOld.state, 'renewing');
    assertSame(lockDir, aged, 'old lock');
    ok('i-lock-61s');
  }

  reset(['renew0', 'ok']);
  {
    const good = await capture(() => checkOnce(false));
    assertCheckOk(good);
    const listed = runSpar(['players', 'list', '--json']);
    assert.equal(listed.status, 0, listed.stderr || listed.stdout);
    const row = parseList(listed.stdout);
    assert.ok(row, listed.stdout);
    assert.notEqual(row.state, 'renewing');
    ok('i-after-good');
  }

  for (const step of ['home', 'profiles', 'listing']) {
    reset(['ok']);
    fs.rmSync(noteFile, { force: true });
    fs.mkdirSync(path.join(home, '.spar', 'profiles'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(authFile, 'renew');
    const run = spawnSync(process.execPath, ['-r', require.resolve('../fakes/vanishing-profiles'), spar, 'players', 'list'], { cwd: work, env: { ...childEnv(), SPAR_TEST_VANISH: step }, encoding: 'utf8', timeout: 30000 });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /"failed":true,"reads":\[\]/, step + '\n' + run.stderr);
    assert.match(run.stderr, /^claude \| .*renewing its sign-in, try again in about a minute/m, step + '\n' + run.stderr);
    assert.equal(fs.existsSync(noteFile), false, step);
  }
  fs.rmSync(authFile, { force: true });
  ok('i-closed-folder');

  {
    assertSame(creds, credsBefore, 'credentials');
    if (fs.existsSync(lockDir)) {
      const now = snapshot(lockDir);
      assert.equal(now.body, '');
    }
    ok('i-unchanged');
  }

  reset(['ok'], 'renew');
  {
    let method;
    const signed = await AGENTS.claude.signedIn(false, work, undefined, m => { method = m; }, false);
    assert.equal(signed, true);
    assert.equal(method, 'subscription');
    ok('k');
  }

  reset(['ok'], 'signedout');
  {
    const signed = await AGENTS.claude.signedIn(false, work, undefined, () => {}, false);
    assert.equal(signed, false);
    ok('k-signedout');
  }

  reset(['limit']);
  {
    const got = await capture(() => checkOnce(false));
    assert.equal(got.ok, false);
    const said = textOf(got.error);
    assert.doesNotMatch(said, /renewing its sign-in/);
    assert.match(said, /limit|usage/i);
    assert.equal(got.error.runFailure, 'usage_limit');
    assert.equal(promptCount(), 1);
    assertNoAuth();
    ok('l-limit');
  }

  reset(['signedout']);
  {
    const got = await capture(() => checkOnce(false));
    assert.equal(got.ok, false);
    const said = textOf(got.error);
    assert.doesNotMatch(said, /renewing its sign-in/);
    assert.match(said, /sign-in has expired or is missing/);
    assert.equal(got.error.runFailure, 'sign_in_required');
    assertNoAuth();
    ok('l-signedout');
  }

  reset(['q']);
  {
    const got = await capture(() => playClaude('Write a short note.', { onText() {} }));
    assert.equal(got.ok, true, textOf(got.error));
    assert.match(String(got.value && got.value.text || ''), /note is written/);
    assert.equal(promptCount(), 1, kinds().join(','));
    ok('q');
  }

  reset(['renew1', 'ok', 'ok']);
  {
    const run = runSpar(['--solo', 'claude:' + MODEL, '--no-web', '--no-anim', 'Write a short note.']);
    const out = (run.stdout || '') + (run.stderr || '');
    assert.equal(run.status, 0, out);
    assert.equal(out.split('is renewing its sign-in').length - 1, 1, out);
    assert.match(out, /The note is written\./);
    assert.equal(promptCount(), 3, kinds().join(',') + '\n' + out);
    const list = kinds();
    const firstPrompt = list.indexOf('prompt');
    assert.ok(firstPrompt >= 0, 'no prompt call: ' + list.join(','));
    assert.equal(list.slice(firstPrompt).includes('auth'), false, 'auth after the first prompt: ' + list.join(','));
    ok('solo-match');
  }

  console.log('claude-renewing-turns: ok (' + cases + ' cases)');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
