'use strict';

// SI-1b: a paused chat sync reaches the owner on every surface. Runs in its own process (test/test.js), with
// its own HOME, a fake ~/.spar/websync-state.json and a fake notifier.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

process.env.TZ = 'UTC';
const home = path.join(__dirname, `.home-${process.pid}-websync`);
fs.mkdirSync(home, { recursive: true });
Object.assign(process.env, { HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub') });
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const status = require('../lib/websync-status');
const spar = path.join(home, '.spar');
const stateFile = path.join(spar, 'websync-state.json');
const notifiedFile = path.join(spar, 'websync-notified.json');
const win = process.platform === 'win32';
const now = new Date('2026-12-18T12:00:00Z');
// Fields spar must never read out or print.
const secret = 'SECRET-COOKIE-9f3a';
const rawReason = 'raw-reason-sessionexpired-7781';
const paused = { label: 'ChatGPT A', provider: 'chatgpt', enabled: true, paused: true, paused_reason: rawReason,
  paused_at: '2026-12-16T08:30:00Z', paused_code: 401, last_run_at: '2026-12-16T08:30:00Z',
  token: secret, cookie: secret, session: { id: secret }, cookies: [secret] };
const stale = { label: 'Gemini A', provider: 'gemini', enabled: true, paused: false, last_run_at: '2026-12-18T07:15:00Z', session_token: secret };
const fresh = { label: 'Claude A', provider: 'claude', enabled: true, paused: false, last_run_at: '2026-12-18T11:30:00Z', cookie: secret };
const disabled = { label: 'ChatGPT B', provider: 'chatgpt', enabled: false, paused: true, paused_code: 401, paused_at: '2026-12-10T00:00:00Z' };
const pausedText = 'ChatGPT A chat sync paused since 16 Dec (chatgpt.com asked to sign in again). Run spar sync signin chatgpt "ChatGPT A" to resume.';
// Windows names the UTC offset, since it cannot ask the computer for the time.
const staleText = `Gemini A chat sync has not run since 18 Dec 07:15${win ? ' (UTC+00:00)' : ''}.`;

function writeState(accounts, { mode = 0o600, raw } = {}) {
  if (win && !fs.existsSync(spar)) require('../lib/players').privateWindowsStorage(spar);
  fs.mkdirSync(spar, { recursive: true, mode: 0o700 });
  fs.rmSync(stateFile, { force: true });
  fs.writeFileSync(stateFile, raw ?? JSON.stringify({ version: 1, accounts }), { mode });
  if (!win) fs.chmodSync(stateFile, mode);
}
// The CLI and connector checks run on the real clock, so their state is relative to now.
const ago = ms => new Date(Date.now() - ms).toISOString();
function writeLiveState() {
  writeState([{ ...paused, paused_code: 'HTTP_401', paused_at: ago(2 * 86400_000) }, { ...stale, last_run_at: ago(4 * 3600_000) },
    { ...fresh, last_run_at: ago(10 * 60_000) }]);
  const live = status.websyncNotices();
  assert.equal(live.length, 2);
  assert.match(live[0], /^ChatGPT A chat sync paused since \d{1,2} [A-Z][a-z]{2}( \d{4})? \(chatgpt\.com asked to sign in again\)\. Run spar sync signin chatgpt "ChatGPT A" to resume\.$/);
  assert.match(live[1], win ? /^Gemini A chat sync has not run since \d{1,2} [A-Z][a-z]{2}( \d{4})? \d{2}:\d{2} \(UTC\+00:00\)\.$/
    : /^Gemini A chat sync has not run since \d{1,2} [A-Z][a-z]{2}( \d{4})? \d{2}:\d{2}\.$/);
  return live;
}
const noSecrets = (text, where) => {
  assert.ok(!text.includes(secret), `${where} printed a secret field`);
  assert.ok(!text.includes(rawReason), `${where} printed the raw pause reason`);
  assert.ok(!text.includes(home), `${where} printed a path`);
};

let passed = 0;
const ok = name => { passed++; console.log('  ok  ' + name); };

// 1. Reading the state file safely.
assert.deepEqual(status.websyncNotices({ now }), []);
ok('no state file: no notice');
writeState(null, { raw: '{"accounts": [' });
assert.deepEqual(status.websyncNotices({ now }), []);
ok('corrupt state file: no notice');
writeState(null, { raw: JSON.stringify({ accounts: 'nope' }) });
assert.deepEqual(status.websyncNotices({ now }), []);
writeState(null, { raw: JSON.stringify({ accounts: [paused] }) + ' '.repeat(status.maxStateBytes) });
assert.deepEqual(status.websyncNotices({ now }), []);
ok('a state file over the size cap gives no notice');
if (!win) {
  writeState([paused], { mode: 0o644 });
  assert.deepEqual(status.websyncNotices({ now }), []);
  ok('a state file others can read gives no notice');
  const outside = path.join(home, 'outside-state.json');
  fs.writeFileSync(outside, JSON.stringify({ accounts: [paused] }), { mode: 0o600 });
  fs.rmSync(stateFile, { force: true });
  fs.symlinkSync(outside, stateFile);
  assert.deepEqual(status.websyncNotices({ now }), []);
  const within = path.join(spar, 'real-state.json');
  fs.writeFileSync(within, JSON.stringify({ accounts: [paused] }), { mode: 0o600 });
  fs.rmSync(stateFile);
  fs.symlinkSync(within, stateFile);
  assert.deepEqual(status.websyncNotices({ now }), [pausedText]);
  fs.rmSync(stateFile);
  fs.rmSync(within);
  ok('a symlink out of ~/.spar is not followed, one inside it is');
}

writeState([paused]);
{
  const players = require('../lib/players');
  const check = players.privateWindowsAcl;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    players.privateWindowsAcl = () => { throw new Error('public ACL'); };
    assert.deepEqual(status.websyncNotices({ now }), [], 'refuse public Windows state');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    players.privateWindowsAcl = check;
  }
}

// 2. The notice text.
writeState([paused, stale, fresh, disabled]);
const notices = status.websyncNotices({ now });
assert.deepEqual(notices, [pausedText, staleText]);
noSecrets(JSON.stringify(notices), 'notices');
ok('paused and stale enabled accounts get plain notices, disabled and fresh ones none');
for (const paused_code of ['HTTP_401', 'HTTP_403', 'SIGN_IN_CHALLENGE', 'SIGNIN_CHALLENGE', 'CHALLENGE', '403']) {
  writeState([{ ...paused, paused_code }]);
  assert.deepEqual(status.websyncNotices({ now }), [pausedText], paused_code);
}
for (const paused_code of ['HTTP_429', 'RATE_LIMITED', '429']) {
  for (const fields of [{ auto_resume: true }, { resume_at: '2026-12-19' }, { paused_until: '2026-12-19' }, { auto_resume: false }]) {
    writeState([{ ...paused, paused_code, ...fields }]);
    const hint = fields.auto_resume !== false ? '' : ' Run spar sync resume "ChatGPT A" to resume.';
    assert.deepEqual(status.websyncNotices({ now }), [
      'ChatGPT A chat sync paused since 16 Dec (rate limited; it resumes on its own).' + hint]);
  }
}
for (const paused_reason of ['Session expired', 'Bearer abcdef', 'cookie secret', rawReason, 'bad\ntext', 'https://example.org', 'a'.repeat(65)]) {
  writeState([{ ...paused, paused_code: 'OTHER', paused_reason }]);
  const expected = paused_reason === 'Session expired' ? paused_reason : 'it needs your attention';
  assert.deepEqual(status.websyncNotices({ now }), [pausedText.replace('chatgpt.com asked to sign in again', expected)]);
}
ok('named pause codes, automatic resume and safe fallback phrases');
writeState([{ ...paused, paused_code: 429, label: 'ChatGPT C' }, { ...paused, label: 'bad"; rm -rf ~', paused_code: 403 }]);
assert.deepEqual(status.websyncNotices({ now }), [
  'ChatGPT C chat sync paused since 16 Dec (rate limited; it resumes on its own). Run spar sync resume "ChatGPT C" to resume.',
  'A ChatGPT account chat sync paused since 16 Dec (chatgpt.com asked to sign in again). Run spar sync signin chatgpt to resume.']);
ok('a rate limit says resume, and an unsafe label is never echoed');
writeState(Array.from({ length: 6 }, (_, index) => ({ ...paused, label: `ChatGPT ${index}` })));
const capped = status.websyncNotices({ now });
assert.equal(capped.length, 3);
assert.equal(capped[2], '4 more chat sync accounts need attention. Run spar doctor to see them.');
assert.equal(status.websyncNotices({ now, limit: Infinity }).length, 6);
ok('a three-notice limit summarizes overflow, the terminal shows all');

// Exercise independent failure modes with the same private fixture.
writeState([...Array(50).fill(disabled), paused]);
assert.deepEqual(status.websyncNotices({ now }), [pausedText], 'disabled entries must not hide later pauses');
writeState([{ ...paused, paused_code: { toString: null }, paused_at: 1e30 }]);
assert.doesNotThrow(() => status.notify({ notifier: () => true }), 'malformed fields must not crash notify');
writeState([paused]);
status.notify({ notifier: () => true });
writeState(null, { raw: '{' });
assert.equal(status.notify({ notifier: () => true }), 0);
writeState([paused]);
assert.equal(status.notify({ notifier: () => true }), 0, 'a corrupt read must not reset a pause');
writeState([{ ...paused, paused_code: 403 }]);
assert.equal(status.notify({ notifier: () => true }), 0, 'a changed code is still the same pause');
writeState(['東京', 'Montréal'].map(label => ({ ...paused, label })));
assert.equal(status.notify({ notifier: () => true }), 2, 'distinct international labels are separate accounts');
assert.equal(status.websyncNotices({ now }).length, 2);
if (!win) {
  const target = path.join(home, 'untouched');
  fs.writeFileSync(target, 'unchanged');
  const temp = notifiedFile + '.' + process.pid + '.tmp';
  fs.symlinkSync(target, temp);
  writeState([paused]);
  status.notify({ notifier: () => true });
  assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged', 'never write through a temporary symlink');
  fs.rmSync(temp, { force: true });
}
writeState([{ ...paused, label: 'Concurrent' }]);
let sent = 0;
status.notify({ notifier: () => {
  sent++;
  status.notify({ notifier: () => { sent++; return true; } });
  return true;
} });
assert.equal(sent, 1, 'overlapping ticks must not deliver twice');
fs.rmSync(notifiedFile, { force: true });
ok('all accounts, malformed fields, safe dedupe writes and overlapping ticks');

// 3. spar sync notify: one notification per newly paused account per pause, through a fake notifier.
writeState([paused, stale, fresh]);
const posted = [];
const printed = [];
const fake = text => { posted.push(text); return true; };
assert.equal(status.notify({ now, notifier: fake, print: line => printed.push(line) }), 1);
assert.deepEqual(posted, [pausedText]);
if (!win) assert.equal(fs.statSync(notifiedFile).mode & 0o777, 0o600);
noSecrets(fs.readFileSync(notifiedFile, 'utf8'), 'the dedupe file');
assert.ok(!fs.readFileSync(notifiedFile, 'utf8').includes('ChatGPT A'), 'the dedupe file keeps hashes only');
assert.equal(status.notify({ now, notifier: fake }), 0);
assert.equal(posted.length, 1);
ok('notify posts once per pause and dedupes through a private file');
writeState([{ ...paused, paused_at: '2026-12-18T11:00:00Z' }]);
assert.equal(status.notify({ now, notifier: fake }), 1);
assert.equal(posted.length, 2);
ok('a new pause of the same account is posted again');
writeState([paused, paused]);
let attempts = 0;
const retry = text => { attempts++; return attempts > 1 && fake(text); };
assert.equal(status.notify({ now, notifier: retry, print: () => {} }), 0);
assert.equal(attempts, 1);
assert.equal(status.notify({ now, notifier: retry }), 1);
assert.equal(status.notify({ now, notifier: retry }), 0);
assert.equal(attempts, 2);
assert.deepEqual(posted.slice(2), [pausedText]);
ok('a failed notification retries once next run and success ends retries');

const stuck = { ...paused, label: 'Stuck' };
writeState([stuck, stuck, paused]);
let failures = 0;
const fail = () => { failures++; throw new Error('timeout'); };
for (let run = 1; run <= 13; run++) {
  assert.equal(status.notify({ now, notifier: fail, print: () => {} }), 0);
  assert.equal(failures, Math.min(run, 12));
  const [notice, other] = status.websyncNotices({ now });
  assert.equal(notice.includes('notification could not be shown; see spar doctor'), run >= 12);
  assert.equal(other, pausedText);
}
writeState([{ ...stuck, paused_at: now }]);
assert.equal(status.notify({ now, notifier: fake }), 1);
assert.doesNotMatch(status.websyncNotices({ now })[0], /could not be shown/);
ok('twelve failed runs stop delivery only for that pause and leave a visible note');

writeState([{ ...paused, label: 'ChatGPT Z' }]);
assert.equal(status.notify({ now, notifier: null, print: line => printed.push(line) }), 1);
assert.deepEqual(printed, [pausedText.replaceAll('ChatGPT A', 'ChatGPT Z')]);
assert.equal(status.notify({ now, notifier: null, print: line => printed.push(line) }), 0);
ok('with no working notifier the notice is printed, once');
fs.writeFileSync(notifiedFile, 'not json');
writeState([]);
assert.equal(status.notify({ now, notifier: fake }), 0);
ok('a corrupt dedupe file does not break notify');

// 4. The desktop notifier: fixed script, the text as its own argument, never a shell.
{
  const calls = [];
  const spawnFake = (file, args, options) => { calls.push({ file, args, options }); return { status: 0 }; };
  const hostile = 'x" & do shell script "touch /tmp/pwned" & "';
  assert.equal(status.desktopNotifier({ platform: 'darwin', spawn: spawnFake })(hostile), true);
  assert.equal(calls[0].file, '/usr/bin/osascript');
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].args.at(-1), hostile);
  assert.ok(calls[0].args.slice(0, -1).every(arg => !arg.includes(hostile)), 'the script text stays fixed');
  assert.equal(status.desktopNotifier({ platform: 'win32', spawn: spawnFake, env: { SystemRoot: 'C:\\Windows' } })(hostile), true);
  assert.match(calls[1].file, /powershell\.exe$/);
  assert.equal(calls[1].options.shell, false);
  assert.equal(calls[1].options.env.SPAR_NOTICE_TEXT, hostile);
  assert.ok(calls[1].args.every(arg => !arg.includes(hostile)), 'the PowerShell script stays fixed');
  assert.equal(status.desktopNotifier({ platform: 'linux', spawn: spawnFake }), null);
  assert.equal(status.desktopNotifier({ platform: 'darwin', spawn: () => ({ status: 1 }) })('x'), false);
  ok('the Mac and Windows notifiers pass the text as data and never use a shell; elsewhere notify prints');
}

// 5. spar sync signin and resume: checked against the state file, spawned with an argument array.
{
  writeState([paused, stale]);
  const app = path.join(home, 'spar app');
  const electron = status.electronPath(app);
  fs.mkdirSync(path.dirname(electron), { recursive: true });
  fs.mkdirSync(path.join(app, 'tools'), { recursive: true });
  fs.writeFileSync(electron, '');
  fs.writeFileSync(path.join(app, 'tools', 'spar-websync.js'), '');
  const calls = [];
  const lines = [];
  const options = { env: { SPAR_APP_DIR: app }, spawn: (file, args, opts) => { calls.push({ file, args, opts }); return { status: 0 }; },
    print: line => lines.push(line) };
  assert.equal(status.runSync(['signin', 'chatgpt', 'ChatGPT A'], options), 0);
  assert.deepEqual(calls[0].args, [path.join(app, 'tools', 'spar-websync.js'), 'signin', 'chatgpt', 'ChatGPT A']);
  assert.equal(calls[0].file, electron);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(status.runSync(['resume', 'Gemini A'], options), 0);
  assert.deepEqual(calls[1].args, [path.join(app, 'tools', 'spar-websync.js'), 'resume', 'Gemini A']);
  assert.equal(status.runSync(['signin', 'chatgpt'], options), 0);
  assert.deepEqual(calls[2].args.slice(1), ['signin', 'chatgpt', 'ChatGPT A']);
  for (const bad of [['signin', 'chatgpt', 'ChatGPT B'], ['signin', 'gemini', 'ChatGPT A'], ['signin', 'chatgpt', '--inspect'],
    ['resume', '"; rm -rf ~'], ['resume'], ['signin', 'chatgpt', 'ChatGPT A', 'extra'], ['wipe']]) {
    assert.throws(() => status.runSync(bad, options), Error, bad.join(' '));
  }
  assert.equal(calls.length, 3, 'nothing was spawned for a refused request');
  assert.match(lines[0], /^Run: .*spar-websync\.js"? signin chatgpt "ChatGPT A"$/);
  const missing = [];
  assert.equal(status.runSync(['signin', 'chatgpt', 'ChatGPT A'], { ...options, env: { SPAR_APP_DIR: path.join(home, 'nope') }, print: line => missing.push(line) }), 1);
  assert.match(missing.at(-1), /spar-app was not found/);
  assert.equal(calls.length, 3);
  const fallback = status.sparAppDir({}, home);
  assert.equal(fallback, path.join(home, '.local', 'share', 'spar-app'));
  ok('spar sync signin and resume check the state file and spawn spar-app with an argument array');
}

// 6. Terminal: spar players list and spar sync notify print the notices; spar doctor and the match header call the same code.
Object.assign(process.env, {
  PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH,
  SPAR_TEST_DISABLE_AUTO_PROBE: '1', FAKE_STATE: home, FAKE_PASS_AT: '2', SPAR_MANAGED_PATHS: '', SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
  CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex')
});
const sqliteArgs = process.execArgv.filter(arg => arg === '--experimental-sqlite');
const cli = (...args) => spawnSync(process.execPath, [...sqliteArgs, path.join(__dirname, '..', 'bin', 'spar.js'), ...args],
  { env: { ...process.env, NO_COLOR: '1' }, encoding: 'utf8', timeout: 60000 });
{
  const live = writeLiveState();
  const listed = cli('players', 'list');
  const shownText = listed.stdout + listed.stderr;
  assert.ok(shownText.includes('! ' + live[0]), shownText);
  assert.ok(shownText.includes('! ' + live[1]));
  assert.ok(!shownText.includes(secret) && !shownText.includes(rawReason), 'spar players list leaked a state field');
  ok('spar players list prints the notices');
  // Marked as shown first, so the command below posts no real desktop notification during the test.
  status.notify({ now, notifier: () => true });
  const notified = cli('sync', 'notify');
  assert.equal(notified.status, 0, notified.stderr);
  noSecrets(notified.stdout + notified.stderr, 'spar sync notify');
  const refused = cli('sync', 'signin', 'chatgpt', 'Nobody');
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /No chat sync account matches/);
  ok('spar sync is a command, and refuses an unknown account');
  for (const args of [['doctor'], ['--auto', '--turns', '2', 'Check a fixture']]) {
    const result = cli(...args);
    const output = result.stdout + result.stderr;
    for (const notice of live) assert.ok(output.includes(notice), output);
    assert.ok(!output.includes(secret) && !output.includes(rawReason));
  }
  const originalNotify = status.notify;
  const delivered = [];
  fs.rmSync(notifiedFile, { force: true });
  try {
    status.notify = () => originalNotify({ notifier: text => { delivered.push(text); return true; } });
    const { captureTick } = require('../lib/hub/autocapture');
    captureTick(() => 0);
    captureTick(() => 0);
    assert.deepEqual(delivered, [live[0]]);
  } finally { status.notify = originalNotify; }
  const source = fs.readFileSync(path.join(__dirname, '..', 'bin', 'spar.js'), 'utf8');
  const doctor = source.slice(source.indexOf('async function doctor()'), source.indexOf('\n}\n', source.indexOf('async function doctor()')));
  assert.match(doctor, /websyncNotices\(\{ limit: Infinity \}\)/);
  const match = fs.readFileSync(path.join(__dirname, '..', 'lib', 'match.js'), 'utf8');
  assert.match(match, /ui\.banner\([^\n]+\n[^\n]*\n\s*if \(!quiet\) for \(const notice of require\('\.\/websync-status'\)\.websyncNotices\(\{ limit: Infinity \}\)\)/);
  const capture = fs.readFileSync(path.join(__dirname, '..', 'lib', 'hub', 'autocapture.js'), 'utf8');
  assert.match(capture, /require\('\.\.\/websync-status'\)\.notify\(\)/);
  ok('spar doctor, the match header and the capture runner use the same notices');
}

// 7. Connector replies over local stdio (spar mcp) and the remote bridge (PRIVATE and RUNS).
async function connectors() {
  const { openHub, addAccount, addProject, grant } = require('../lib/hub/store');
  const { initialize, runScope, historyScope } = require('../lib/hub/runs');
  const { addSyncNotices, syncNoticeTools } = require('../lib/hub/mcp-tools');
  const { createMcpHandler } = require('../lib/remote/bridge');
  writeLiveState();
  const fixture = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const allAccounts = [...fixture.accounts, ...Array.from({ length: 4 }, (_, i) => ({ ...paused, label: 'Work ' + i }))];
  writeState(allAccounts);
  for (let run = 0; run < 12; run++) status.notify({ notifier: text => !text.startsWith('Work 0 ') });
  const expected = status.websyncNotices({ limit: Infinity });
  assert.equal(expected.length, 6);
  assert.match(expected[1], /notification could not be shown; see spar doctor/);
  const doctor = cli('doctor');
  assert.ok((doctor.stdout + doctor.stderr).includes(expected[1]));

  // The wrapper: a run reply carries the notices when it starts or has finished, never while running.
  const fakeTools = new Map([...syncNoticeTools].map(name => [name, { run: args => args.result }]));
  fakeTools.set('spar_list_projects', { run: () => ({ items: [] }) });
  const wrapped = addSyncNotices(fakeTools, () => expected);
  assert.deepEqual(wrapped.get('spar_get_run').run({ result: { status: 'running' } }), { status: 'running' });
  assert.deepEqual(wrapped.get('spar_get_run').run({ result: { status: 'completed', notices: ['Run note.'] } }),
    { status: 'completed', notices: ['Run note.', ...expected] });
  assert.deepEqual(await wrapped.get('spar_start_run').run({ result: Promise.resolve({ status: 'running', run_id: 'r' }) }),
    { status: 'running', run_id: 'r', notices: expected });
  assert.deepEqual(wrapped.get('spar_list_projects').run(), { items: [] });
  assert.deepEqual(addSyncNotices(new Map([['spar_run', { run: () => ({ ok: 1 }) }]]), () => { throw new Error('x'); }).get('spar_run').run(), { ok: 1 });
  ok('run replies carry notices at start and when finished, other tools are unchanged, a failing read never breaks a reply');

  const db = openHub(process.env.SPAR_HUB_DIR);
  initialize(db);
  const project = addProject(db, 'Garden');
  db.exec(`CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (account_id TEXT NOT NULL REFERENCES provider_accounts(id),
    project_id TEXT NOT NULL REFERENCES projects(id), PRIMARY KEY(account_id, project_id))`);
  // Keep runs paused until the fake player and approval-only plans are ready.
  db.exec("INSERT INTO connector_run_settings VALUES ('paused')");
  const permit = account => {
    for (const scope of [runScope, historyScope]) db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, scope);
    grant(db, account, project);
  };
  const localAccount = addAccount(db, 'test', 'Caller');
  permit(localAccount);
  const remoteIds = { PRIVATE: '00000000-0000-4000-8000-0000000000a1', RUNS: '00000000-0000-4000-8000-0000000000b2' };
  for (const id of Object.values(remoteIds)) {
    addAccount(db, 'remote', 'Phone ' + id.slice(-2), undefined, id);
    permit(id);
  }
  // Every run tool of a real tool map is wrapped: spar_run and spar_consult and spar_start_run (start
  // replies) and spar_get_run (finished replies), as checked on the wrapper above.
  {
    const { createTools, noticed } = require('../lib/hub/mcp-tools');
    const caller = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(localAccount);
    const real = createTools(db, caller, { local: true, connector: { stops: new Set() }, syncNotices: () => expected });
    for (const name of syncNoticeTools) assert.equal(real.get(name)?.[noticed], true, name);
    assert.equal(real.get('spar_list_projects')[noticed], undefined);
    const bounded = real.get('spar_resume_context').run({ project: 'Garden', budget_chars: 1000 });
    assert.ok(JSON.stringify(bounded).length <= 1000, 'resume exceeded budget');
    assert.ok(bounded.notices.includes(expected[0]));
    // A remote reply near the bridge's byte limit for run waits (main's fitsWait, 36,500 escaped bytes)
    // keeps fitting: the notices that fit go in and the last one summarizes the rest.
    const { fitsWait } = require('../lib/hub/run-status');
    const page = status.withNotices({ reply: 'x'.repeat(35400) }, [...expected, ...expected.map(text => 'Other ' + text)], Infinity, true);
    assert.ok(JSON.stringify(JSON.stringify(page)).length < 40000);
    assert.ok(fitsWait(page), 'notices pushed a remote reply past the bridge byte limit');
    assert.match(page.notices.at(-1), /more chat sync accounts/);
    // Bytes, not characters: multi-byte text must not slip past the limit.
    const wide = status.withNotices({ reply: '東'.repeat(11800) }, expected, Infinity, true);
    assert.ok(fitsWait(wide), 'multi-byte reply with notices exceeds the bridge byte limit');
    const bare = createTools(db, caller, { local: true, connector: { stops: new Set() } });
    assert.ok([...bare.values()].every(tool => !tool[noticed]), 'only spar mcp and the bridge add notices (not recall)');
    ok('spar_run, spar_consult, spar_start_run, spar_get_run, spar_list_players, spar_save_conversation and spar_resume_context are wrapped');
  }
  const { recipes, probeFile } = require('../lib/connector-recipes');
  fs.writeFileSync(probeFile(), JSON.stringify([{ provider: 'claude', platform: process.platform,
    recipe: recipes.claude.id, version: 'fake-claude 1.0', passed: true }]), { mode: 0o600 });
  const { startMatch, saveMatch } = require('../lib/hub/matches');
  const runs = new Map();
  const longRuns = new Map();
  for (const account of [localAccount, ...Object.values(remoteIds)]) {
    const stamp = new Date().toISOString();
    const players = ['claude'];
    const match = startMatch({ players, files: [], models: {}, efforts: {} }, 'Sync check', false);
    const plan = JSON.stringify({ players, task: 'Sync check', turns: 1, web: false, routes: [null] });
    const planId = require('node:crypto').randomUUID();
    const insert = db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run(planId, account, project, plan, stamp, null);
    insert.run(match.id, account, project, plan, stamp, stamp);
    Object.assign(match, { connector_project: project, connector_account: account, status: 'finished', ended_at: stamp,
      turns: [{ turn: 1, sequence: 1, round: 1, side: match.players[0].side,
        attempts: [{ prompt: 'Sync check', started_at: stamp, ended_at: stamp, reply: 'Done' }] }],
      outcome: { ended_reason: 'limit', completed_turns: 1 } });
    delete match.writer;
    saveMatch(db, match);
    const longId = require('node:crypto').randomUUID();
    insert.run(longId, account, project, plan, stamp, stamp);
    match.turns[0].attempts[0].reply = '😀'.repeat(15000);
    saveMatch(db, { ...match, id: longId });
    longRuns.set(account, longId);
    runs.set(account, [['spar_get_run', { run_id: match.id }], ['spar_start_run', { plan_id: planId }]]);
  }
  db.exec("DELETE FROM connector_run_settings WHERE key = 'paused'; INSERT INTO connector_run_settings VALUES ('approval')");
  db.close();

  const calls = [
    ['spar_list_players', { project: 'Garden' }],
    ['spar_run', { project: 'Garden', players: ['claude'], task: 'Check', turns: 1, mode: 'relay' }],
    ['spar_consult', { project: 'Garden', player: 'claude', question: 'Check' }],
    ['spar_save_conversation', { project: 'Garden', chat_id: 'chat-1', messages: [{ id: 'm1', role: 'user', content: 'hello'.repeat(1000) }] }],
    ['spar_resume_context', { project: 'Garden', budget_chars: 3000 }],
  ];
  const check = (surface, name, reply) => {
    if (name === 'spar_get_run') assert.equal(reply.status, 'completed');
    if (name === 'spar_start_run') assert.equal(reply.status, 'approval_required');
    assert.ok(Array.isArray(reply.notices), `${surface} ${name} has no notices: ${JSON.stringify(reply).slice(0, 400)}`);
    if (name === 'spar_resume_context') assert.ok(JSON.stringify(reply).length <= 3000, 'resume exceeded budget');
    for (const notice of expected) assert.ok(reply.notices.includes(notice), `${surface} ${name} misses a notice`);
    noSecrets(JSON.stringify(reply.notices), `${surface} ${name} notices`);
    const whole = JSON.stringify(reply);
    assert.ok(!whole.includes(secret) && !whole.includes(rawReason), `${surface} ${name} leaked a state field`);
  };

  // Remote bridge, PRIVATE and RUNS.
  const live = openHub(process.env.SPAR_HUB_DIR);
  try {
    for (const mode of ['PRIVATE', 'RUNS']) {
      const activation = { mode, run: 'fixture', dir: home, port: 1, pid: process.pid };
      const client = { id: remoteIds[mode], name: 'Phone', images: false, approved: true, last_used: new Date().toISOString() };
      const store = { lock: work => work(), state: () => activation, config: () => ({ clients: [client] }), audit: () => {}, saveConfig: () => {} };
      const handler = createMcpHandler({ activation, db: live, store, checkPrivate: () => {}, checkRuns: () => {} });
      const rpc = (name, args) => new Promise((resolve, reject) => {
        let out;
        const answered = (status, body) => { out = typeof body === 'string' ? JSON.parse(body) : body; };
        const pending = handler.handle(client, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
          { clients: [client] }, answered, answered, undefined, undefined, undefined, () => ({}));
        Promise.resolve(pending?.afterLock?.()).then(() => {
          if (out.error || out.result.isError) return reject(new Error(`${mode} ${name}: ${JSON.stringify(out)}`));
          resolve(JSON.parse(out.result.content[0].text));
        }, reject);
      });
      for (const [name, args] of [...calls, ...runs.get(client.id)]) {
        // Runs mode has no history reads, so no spar_resume_context.
        if (mode === 'RUNS' && name === 'spar_resume_context') continue;
        check(`remote ${mode}`, name, await rpc(name, args));
      }
      for (const options of [{}, { progress: true }]) {
        const reply = await rpc('spar_get_run', { run_id: longRuns.get(client.id), ...options });
        check(mode, 'spar_get_run', reply);
        assert.ok(require('../lib/hub/run-status').fitsWait(reply));
        assert.ok(reply.result.next_offset > 0);
        assert.equal(reply.result.reply, '😀'.repeat(reply.result.next_offset));
      }
      if (mode === 'PRIVATE') {
        const wideProject = addProject(live, 'Wide');
        grant(live, client.id, wideProject);
        live.prepare('UPDATE projects SET instructions = ? WHERE id = ?').run('東'.repeat(13000), wideProject);
        const resume = () => rpc('spar_resume_context', { project: 'Wide', budget_chars: 16000 });
        writeState([]);
        assert.equal((await resume()).instructions.length, 13000);
        writeState(allAccounts);
        const resumed = await resume();
        assert.ok(expected.every(line => resumed.notices.includes(line)));
        assert.ok(resumed.instructions.length > 11000 && JSON.stringify(resumed).length <= 16000);
      }
      ok(`remote ${mode} replies carry the notices`);
    }
  } finally { live.close(); }

  // Local stdio: spar mcp.
  const env = { ...process.env, SPAR_MCP_CHECK_MS: '0' };
  delete env.SPAR_MCP_NO_RELOAD;
  const child = spawn(process.execPath, [...sqliteArgs, path.join(__dirname, '..', 'bin', 'spar.js'), 'mcp', '--as', 'Caller'], { env });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const received = new Map();
  const waiting = new Map();
  let partial = '';
  child.stdout.setEncoding('utf8').on('data', text => {
    const lines = (partial + text).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      if (message.id === undefined) continue;
      received.set(message.id, message);
      waiting.get(message.id)?.();
    }
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve, reject) => {
    const mine = ++id;
    const timer = setTimeout(() => reject(new Error(`stdio ${method} timed out. stderr: ${stderr}`)), 30000);
    waiting.set(mine, () => { clearTimeout(timer); resolve(received.get(mine)); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) + '\n');
  });
  try {
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'websync-test', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    for (const [name, args] of [...calls, ...runs.get(localAccount)]) {
      const answer = await request('tools/call', { name, arguments: args });
      assert.ok(answer.result && !answer.result.isError, `stdio ${name}: ${JSON.stringify(answer)}`);
      check('stdio', name, JSON.parse(answer.result.content[0].text));
    }
    ok('local stdio replies carry the notices');
  } finally {
    child.stdin.end();
    child.kill();
  }
}

const { sqlite } = require('../lib/hub/store');
(sqlite() ? connectors() : Promise.resolve(console.log('  skip connector surfaces: node:sqlite is unavailable')))
  .then(() => console.log(`websync-status: ${passed} checks passed`))
  .catch(error => { console.error(error); process.exitCode = 1; });
