'use strict';
// Claude sign-in renewal in callers. Made-up claude, real lib and bin/spar.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const SENTENCE = 'Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute.';
const MODEL = 'claude-opus-fixture';
const CHECK_PROMPT = 'Reply only with OK.';
const CLEAN = 'The note is written.';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-call-'));
const before = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  PATH: process.env.PATH,
  SPAR_TEST_DISABLE_AUTO_PROBE: process.env.SPAR_TEST_DISABLE_AUTO_PROBE,
  SPAR_TEST_DISABLE_API_KEYCHAIN: process.env.SPAR_TEST_DISABLE_API_KEYCHAIN,
  SPAR_TEST_CLAUDE_RENEWAL_MS: process.env.SPAR_TEST_CLAUDE_RENEWAL_MS,
  SPAR_HUB_DIR: process.env.SPAR_HUB_DIR,
  FAKE_CLAUDE_DIR: process.env.FAKE_CLAUDE_DIR,
};

process.env.HOME = process.env.USERPROFILE = home;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.SPAR_TEST_DISABLE_AUTO_PROBE = '1';
process.env.SPAR_TEST_DISABLE_API_KEYCHAIN = '1';
process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = '600';
process.env.SPAR_HUB_DIR = path.join(home, 'hub');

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
const secondDir = path.join(home, 'claude-second');

fs.mkdirSync(answers, { recursive: true });
fs.mkdirSync(bin, { recursive: true });
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
fs.mkdirSync(path.join(home, '.spar'), { recursive: true, mode: 0o700 });
fs.mkdirSync(secondDir, { recursive: true });
fs.mkdirSync(process.env.SPAR_HUB_DIR, { recursive: true, mode: 0o700 });
fs.writeFileSync(creds, '{"claudeAiOauth":{"note":"made up"}}');
fs.writeFileSync(path.join(secondDir, '.credentials.json'), '{"claudeAiOauth":{"note":"made up"}}');

const fakeSource = `'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.env.FAKE_CLAUDE_DIR;
const SENTENCE = ${JSON.stringify(SENTENCE)};
const CHECK_PROMPT = ${JSON.stringify(CHECK_PROMPT)};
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
  const check = String(input).trim() === CHECK_PROMPT;
  const good = check ? 'OK' : 'The note is written.';
  if (word === 'renew0') {
    init();
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: SENTENCE }] } });
    emit(renewResult());
    process.exit(0);
  }
  if (word === 'early') {
    emit(renewResult());
    process.exit(0);
  }
  if (word === 'noresult') {
    init();
    emit({ type: 'error', message: SENTENCE });
    process.exit(1);
  }
  if (word === 'assistanttokens') {
    init();
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: SENTENCE }], usage: { input_tokens: 9, output_tokens: 1 } } });
    emit(renewResult());
    process.exit(0);
  }
  if (word === 'servertool') {
    init();
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'server_tool_use', id: 'st1', name: 'web_search', input: {} }] } });
    emit(renewResult());
    process.exit(0);
  }
  if (word === 'breach') {
    init(['Bash']);
    setTimeout(() => process.exit(0), 5000);
    return;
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
process.chdir(work);

function restoreEnv() {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
process.on('exit', () => {
  restoreEnv();
  process.chdir(os.tmpdir());
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const watchdog = setTimeout(() => {
  console.error(fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8') : '');
  process.exit(1);
}, 90000);
watchdog.unref();

const { AGENTS } = require('../../lib/agents');
const { checkModel, claudeRenewHit, probeFile, recipes } = require('../../lib/connector-recipes');
const renewing = require('../../lib/claude-renewing');

function writeLockdownPass() {
  const file = probeFile();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const pass = { passed: true, provider: 'claude', platform: process.platform, recipe: recipes.claude.id, version: '2.1.336 (Claude Code)' };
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
    const parts = line.split(' ');
    return { kind: parts[0], time: Number(parts[1]), dir: parts.slice(2).join(' ') };
  });
}
function kinds() { return callLines().map(row => row.kind); }
function promptCount() { return kinds().filter(kind => kind === 'prompt').length; }
function callsText() { return fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8') : ''; }
function dump(extra) {
  console.error(callsText());
  if (extra) console.error(typeof extra === 'string' ? extra : JSON.stringify(extra));
}
function textOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Error) return String(value.message || value);
  return [value.message, value.error, value.reason, value.text, value.rawText, value.answer, JSON.stringify(value)].filter(Boolean).join(' ');
}
async function until(fn, ms, message) {
  const end = Date.now() + ms;
  while (Date.now() <= end) {
    const value = await fn();
    if (value) return value;
    await delay(50);
  }
  assert.fail(message);
}
function noteHasNext() {
  try {
    const data = JSON.parse(fs.readFileSync(noteFile, 'utf8'));
    if (data && data.next) return true;
    return Object.values(data || {}).some(v => v && typeof v === 'object' && v.next);
  } catch { return false; }
}
function profileKey(note) {
  if (note && typeof note.key === 'string') return note.key;
  return Object.keys(note || {}).find(k => k !== 'next') || '';
}
async function runCheck() {
  try { return await checkModel(AGENTS.claude, MODEL, {}); }
  catch (err) { return err; }
}

async function main() {
  writeLockdownPass();

  try {
    for (const word of ['noresult', 'assistanttokens', 'servertool']) {
      reset([word]);
      const result = word === 'servertool'
        ? await (async () => {
            try {
              return await AGENTS.claude.play({ prompt: 'Write a short note.', cwd: work, model: MODEL, web: false });
            } catch (err) {
              return err;
            }
          })()
        : await runCheck();
      const message = textOf(result);
      assert.equal(promptCount(), 1, word + ' prompts ' + promptCount());
      if (word === 'noresult') assert.ok(message.includes('is renewing its sign-in'), message);
      else assert.ok(message.includes('interrupted'), message);
    }
    for (const extra of [
      { usage: { cache_creation: { ephemeral_5m_input_tokens: 7 } } },
      { usage: { server_tool_use: { web_search_requests: 1 } } },
    ]) {
      const hit = claudeRenewHit({ code: 1, stderr: '', stdout: JSON.stringify({ type: 'result', is_error: true, result: SENTENCE, ...extra }) });
      assert.deepEqual(hit, { begun: true, sure: true });
    }
    {
      const stdout = [
        JSON.stringify({ type: 'error', message: SENTENCE }),
        JSON.stringify({ type: 'result', is_error: false, result: 'An answer.' }),
      ].join('\n');
      const hit = claudeRenewHit({ code: 1, stderr: '', stdout });
      assert.deepEqual(hit, { begun: true, sure: true });
    }
    {
      const hit = claudeRenewHit({ code: 1, stderr: '', stdout: JSON.stringify({ type: 'result', is_error: true, result: SENTENCE }) });
      assert.deepEqual(hit, { begun: false, sure: true });
    }
    console.log('ok checks');
  } catch (err) { dump(err); throw err; }

  try {
    reset(['renew0'], JSON.stringify({ loggedIn: true, authMethod: 'api_key' }));
    await AGENTS.claude.signedIn(false, work);
    const result = await runCheck();
    const message = textOf(result);
    assert.equal(promptCount(), 1, 'api key prompts ' + promptCount());
    assert.ok(message.includes('is renewing its sign-in, so model'), message);
    reset(['ok'], 'ok');
    await AGENTS.claude.signedIn(false, work);
    console.log('ok api key');
  } catch (err) { dump(err); throw err; }

  try {
    const second = Object.assign(Object.create(AGENTS.claude), { id: 'claude@second', configDir: secondDir });
    const plays = [
      { agent: AGENTS.claude, opts: { recall: { server: 'madeup-recall', key: 'madeup-recall', command: process.execPath, args: ['-e', 'process.exit(0)'], tools: ['lookup'] } } },
      { agent: AGENTS.claude, opts: { noTools: true, connector: true } },
      { agent: second, opts: {}, folder: secondDir, wait: 'claude@second is renewing its sign-in' },
    ];
    for (const item of plays) {
      reset(['renew0', 'ok']);
      const said = [];
      const say = line => { said.push(String(line)); };
      const result = await item.agent.play({ prompt: 'Write a short note.', cwd: work, model: MODEL, web: false, onRenewing: say, ...item.opts });
      assert.equal(promptCount(), 2, 'play prompts ' + promptCount() + ' ' + callsText());
      assert.ok(textOf(result).includes(CLEAN), textOf(result));
      if (item.folder) {
        const prompts = callLines().filter(row => row.kind === 'prompt');
        assert.ok(prompts.every(row => row.dir && path.resolve(row.dir) === path.resolve(item.folder)), callsText());
        assert.ok(said.some(line => line.startsWith(item.wait)), said.join('\n'));
      }
    }
    console.log('ok turns');
  } catch (err) { dump(err); throw err; }

  try {
    reset(['renew0', 'ok']);
    const result = await AGENTS.claude.reviewImage({ prompt: 'Look', bytes: Buffer.from('x'), mime: 'image/png', cwd: work });
    assert.equal(promptCount(), 2, 'image prompts ' + promptCount());
    assert.equal(result.rawText, CLEAN);
    console.log('ok image');
  } catch (err) { dump(err); throw err; }

  try {
    reset(['ok']);
    const a = renewing.reserve(AGENTS.claude);
    const b = renewing.reserve(AGENTS.claude);
    renewing.markSeen(AGENTS.claude);
    assert.equal(renewing.state(AGENTS.claude).renewing, true);
    await renewing.twice(AGENTS.claude, {}, async () => 1);
    const st = renewing.state(AGENTS.claude);
    assert.equal(st.waiting, true);
    assert.equal(st.renewing, false);
    assert.ok(b - a >= 3000, 'gap ' + (b - a));
    console.log('ok overlapping');
  } catch (err) { dump(err); throw err; }

  try {
    reset(['renew0', 'ok']);
    const checking = runCheck();
    await until(noteHasNext, 5000, 'note next missing');
    const said = [];
    await AGENTS.claude.signedIn(false, work, undefined, () => {}, false, undefined, { renewal: { say: line => said.push(String(line)) } });
    await checking;
    const rows = callLines();
    const prompts = rows.filter(row => row.kind === 'prompt');
    assert.ok(prompts.length >= 2, callsText());
    const secondAt = prompts[1].time;
    assert.equal(rows.filter(row => row.kind === 'auth' && row.time < secondAt).length, 0, callsText());
    assert.equal(said.length, 1, said.join('\n'));
    console.log('ok quiet second run');
  } catch (err) { dump(err); throw err; }

  try {
    reset(['ok']);
    renewing.reserve(AGENTS.claude);
    const note = JSON.parse(fs.readFileSync(noteFile, 'utf8'));
    const key = profileKey(note);
    assert.ok(key, JSON.stringify(note));
    fs.writeFileSync(callsFile, '');
    fs.writeFileSync(noteFile, JSON.stringify({ [key]: { next: Date.now() + 10 * 60000 } }));
    let rejected = null;
    try { await renewing.queue(AGENTS.claude, {}); }
    catch (err) { rejected = err; }
    assert.ok(rejected, 'queue should reject');
    assert.equal(rejected.runFailure, 'sign_in_renewing');
    assert.equal(callLines().length, 0, callsText());
    try { fs.unlinkSync(noteFile); } catch {}
    console.log('ok queue at the cap');
  } catch (err) { dump(err); throw err; }

  try {
    reset(['ok'], 'renew');
    const signed = await AGENTS.claude.signedIn(false, work);
    assert.equal(signed, true);
    assert.equal(renewing.state(AGENTS.claude).renewing, true);
    console.log('ok auth status that fails with the sentence');
  } catch (err) { dump(err); throw err; }

  try {
    reset(['renew0']);
    writeLockdownPass();
    const stopHome = path.join(home, 'stop-home');
    fs.mkdirSync(path.join(stopHome, '.spar'), { recursive: true, mode: 0o700 });
    const childEnv = { ...process.env, HOME: stopHome, USERPROFILE: stopHome, SPAR_HUB_DIR: path.join(stopHome, 'hub'), SPAR_TEST_CLAUDE_RENEWAL_MS: '20000' };
    const child = spawn(process.execPath, [spar, '--solo', 'claude:' + MODEL, '--no-web', '--no-anim', 'Write a short note.'], {
      cwd: work, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const ended = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
    await until(() => output.includes('asks again'), 15000, 'no asks again: ' + output);
    spawnSync(process.execPath, [spar, 'stop', '--reason', 'test'], { cwd: work, env: childEnv, encoding: 'utf8' });
    const finished = await Promise.race([
      ended,
      delay(5000).then(() => null),
    ]);
    if (!finished) {
      try { child.kill(); } catch {}
      dump(output);
      assert.fail('spar did not end within 5 s');
    }
    assert.notEqual(finished.code, 0, output);
    assert.equal(promptCount(), 1, callsText());
    console.log('ok spar stop');
  } catch (err) { dump(err); throw err; }

  let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
  if (!sqlite) { console.log('skipped: hub runs, this Node has no node:sqlite'); return; }
  let db = null;
  try {
    writeLockdownPass();
    if (process.platform !== 'win32') require('../../lib/api-key-store').newRef = () => 'file';
    require('../fakes/windows-dpapi');
    const local = require('../../lib/local-player'); const makePlayer = local.makePlayer; let otherAt = 0;
    local.makePlayer = alias => ({ ...makePlayer(alias), reachable: () => ({ done: Promise.resolve(true), ok: true }), play: async () => { otherAt = Date.now(); return { text: 'From the lake.' }; } });
    require('../../lib/api-keys').add('local', 'qwen', 'fixture-local-key', { url: 'http://127.0.0.1:9', model: 'fixture-qwen', displayName: 'Qwen', contextTokens: 8192, auto: false });
    const { openHub, addProject, addAccount, grant } = require('../../lib/hub/store');
    const { initialize, runScope } = require('../../lib/hub/runs');
    const { createMcpHandler } = require('../../lib/remote/bridge');
    const opened = openHub(process.env.SPAR_HUB_DIR);
    db = opened && opened.db ? opened.db : opened;
    initialize(db);
    const project = addProject(db, 'Lake');
    const id = addAccount(db, 'remote', 'Phone');
    grant(db, id, project);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(id, project, runScope);
    const client = { id: id, approved: true, last_used: new Date().toISOString() };
    const bridge = mode => createMcpHandler({
      activation: { mode: mode }, db: db, checkPrivate() {}, checkRuns() {},
      store: { state: () => ({ mode: mode }), config: () => ({ clients: [client] }), audit() {} },
    });
    const runs = bridge('RUNS');
    async function call(name, args) {
      const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spar_' + name, arguments: args } });
      const send = (status, body) => { assert.equal(status, 200); return JSON.parse(body).result; };
      const response = runs.handle(client, raw, {}, send, undefined, undefined, undefined, undefined, () => ({}));
      const result = response.afterLock ? await response.afterLock() : response;
      const text = result.content[0].text;
      return result.isError ? { error: text } : JSON.parse(text);
    }
    function recordOf(runId) {
      const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(runId);
      return row ? row.raw_json : '';
    }
    function doneRun(run) {
      if (!run || run.error) return false;
      const status = String(run.status || run.state || '');
      return run.finished === true || !!run.ended_at || ['completed', 'failed', 'finished', 'cancelled', 'error'].includes(status);
    }
    let hubRuns = 0;

    async function hubOnce(plan, more = { turns: 1 }, players = ['claude:' + MODEL], ready = () => {}) {
      reset(plan);
      ready();
      const planned = await call('plan_run', { project, players, task: 'Write a short note, number ' + (++hubRuns) + '.', recall: false, ...more });
      assert.equal(planned.error, undefined, JSON.stringify(planned));
      const started = await call('start_run', { plan_id: planned.plan_id, wait_seconds: 0, progress: false });
      assert.equal(started.error, undefined, JSON.stringify(started));
      const run = await until(async () => {
        const got = await call('get_run', { run_id: started.run_id });
        return doneRun(got) ? got : null;
      }, 20000, 'run did not finish');
      return { run, raw: recordOf(started.run_id), blob: JSON.stringify(run) + recordOf(started.run_id) };
    }

    const a = await hubOnce(['ok', 'renew0', 'ok']);
    assert.ok(String(a.run.status || a.run.state || '').includes('complet') || a.blob.includes('The note is written.'), a.blob);
    assert.ok(a.blob.includes(CLEAN), a.blob);
    assert.ok(a.blob.includes('Claude is renewing its sign-in'), a.blob);
    assert.equal(promptCount(), 3, callsText());

    const b = await hubOnce(['ok', 'early', 'ok']);
    assert.ok(b.blob.includes(CLEAN), b.blob);
    assert.ok(b.blob.includes('Claude is renewing its sign-in'), b.blob);
    assert.equal(promptCount(), 3, callsText());

    const c = await hubOnce(['ok', 'renew0', 'renew0']);
    assert.ok(String(c.run.status || c.run.state || '').includes('fail') || c.blob.includes('is still renewing its sign-in'), c.blob);
    assert.ok(c.blob.includes('is still renewing its sign-in'), c.blob);
    assert.equal(promptCount(), 3, callsText());
    const outcome = JSON.parse(c.raw).outcome;
    assert.equal(outcome.error_code, 'sign_in_renewing');
    assert.equal(outcome.completed_turns, 0);
    const d = await hubOnce(['renew0', 'renew0', 'ok'], { mode: 'fast', closer: false }, ['claude:' + MODEL, 'local:qwen']);
    const prompts = callLines().filter(row => row.kind === 'prompt');
    assert.equal(prompts.length, 3, d.blob);
    assert.deepEqual(d.run.turns.map(turn => turn.state), ['completed', 'completed'], d.blob);
    assert.equal(d.run.turns[0].chars, CLEAN.length, d.blob);
    assert.ok(otherAt > 0, d.blob);
    assert.ok(otherAt < prompts[2].time, d.blob);
    assert.equal(JSON.parse(d.raw).outcome.error_code, undefined, d.blob);
    assert.equal(JSON.parse(d.raw).outcome.completed_turns, 2, d.raw);
    otherAt = 0;
    const begunE = Date.now();
    const e = await hubOnce(['ok', 'ok'], { mode: 'fast', closer: false }, ['claude:' + MODEL, 'local:qwen'], () => {
      renewing.reserve(AGENTS.claude);
      const note = JSON.parse(fs.readFileSync(noteFile, 'utf8'));
      const [key] = Object.keys(note);
      note[key].next = Date.now() + 2500;
      fs.writeFileSync(noteFile, JSON.stringify(note), { mode: 0o600 });
    });
    assert.ok(otherAt > 0, e.blob);
    assert.ok(otherAt - begunE < 2400, e.blob);
    assert.ok(otherAt < callLines().find(row => row.kind === 'auth').time, e.blob);
    assert.deepEqual(e.run.turns.map(turn => turn.state), ['completed', 'completed'], e.blob);
    process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = '600';
    otherAt = 0;
    const begunF = Date.now();
    const savedRandom = Math.random;
    Math.random = () => 0;
    let f;
    try {
      f = await hubOnce(['ok', 'ok'], { mode: 'fast', closer: false }, ['claude:' + MODEL, 'local:qwen'], () => {
        fs.writeFileSync(noteFile, '{not json', { mode: 0o600 });
        fs.mkdirSync(lockDir, { recursive: true });
      });
    } finally {
      Math.random = savedRandom;
    }
    assert.ok(otherAt > 0, f.blob);
    assert.ok(otherAt - begunF < 2400, f.blob);
    assert.ok(otherAt < callLines().find(row => row.kind === 'auth').time, f.blob);
    assert.deepEqual(f.run.turns.map(turn => turn.state), ['completed', 'completed'], f.blob);
    // Run g: the sign-in look itself fails with the sentence. It never waits. Order: look, model check, the other player's start, Claude's turn, the wait, its one repetition.
    const waitG = 3000;
    process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = String(waitG);
    otherAt = 0;
    const g = await hubOnce(['renew0', 'renew0', 'ok'], { mode: 'fast', closer: false }, ['claude:' + MODEL, 'local:qwen'], () => fs.writeFileSync(authFile, 'renew\n'));
    const rows = callLines();
    const looks = rows.filter(row => row.kind === 'auth');
    const asked = rows.filter(row => row.kind === 'prompt');
    assert.ok(looks.length >= 2, g.blob + callsText());
    assert.equal(asked.length, 3, g.blob + callsText());
    assert.ok(otherAt > 0, g.blob + callsText());
    assert.ok(looks[0].time <= asked[0].time, g.blob + callsText());
    assert.ok(asked[0].time <= otherAt, g.blob + callsText());
    assert.ok(otherAt <= asked[1].time, g.blob + callsText());
    assert.ok(otherAt - asked[0].time < waitG, g.blob + callsText());
    assert.ok(asked[1].time - asked[0].time < waitG, g.blob + callsText());
    assert.ok(asked[2].time - asked[1].time >= waitG, g.blob + callsText());
    assert.ok(g.blob.includes('Claude is renewing its sign-in'), g.blob + callsText());
    assert.deepEqual(g.run.turns.map(turn => turn.state), ['completed', 'completed'], g.blob + callsText());
    process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = '600';
    console.log('ok hub runs');
  } catch (err) { dump(err); throw err; }
  finally {
    if (db && typeof db.close === 'function') {
      try { db.close(); } catch {}
    }
  }
}

main().then(() => process.exit(0)).catch(err => {
  dump(err);
  console.error(err);
  process.exit(1);
});
