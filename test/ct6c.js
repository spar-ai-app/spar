'use strict';
// CT-6c-1: the player launcher, built in its test mode and run against a pretend installation in a
// temporary folder. The real sandbox-exec and the real player profile are used. The test-mode launcher
// runs as the developer's own uid and only ever signals processes whose program lives in that folder.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const users = { claude: '_sparclaude1', codex: '_sparcodex1' };
const TOKEN = 'sk-test-oat01-' + 'a'.repeat(40);

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60000, ...opts });
  if (r.status !== 0) throw new Error(cmd + ' ' + args.join(' ') + ' failed: ' + r.stderr + r.stdout);
  return r.stdout;
}

function compiler() {
  const r = spawnSync('/usr/bin/cc', ['--version'], { encoding: 'utf8' });
  if (r.error?.code === 'ENOENT' || /no developer tools|invalid active developer path/i.test(r.stderr || '')) return false;
  return r.status === 0;
}

function mkdir(dir, mode) {
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, mode);
}

function write(file, text, mode) {
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
}

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ct6c-test-')));
  fs.chmodSync(root, 0o755);
  const lib = path.join(root, 'lib');
  mkdir(path.join(root, 'bin'), 0o755);
  sh('/usr/bin/cc', ['-O2', '-Wall', '-Wextra', '-Werror', '-DSPAR_TEST', '-DSPAR_OWNER="' + os.userInfo().username + '"',
    '-o', path.join(root, 'bin', 'launcher'), path.join(repo, 'lib', 'ct6c', 'launcher.c')]);
  mkdir(path.join(lib, 'profiles'), 0o755);
  write(path.join(lib, 'profiles', 'player.sb'), fs.readFileSync(path.join(repo, 'lib', 'ct6c', 'player.sb')), 0o644);
  for (const user of ['_sparclaude2']) {
    mkdir(path.join(lib, 'runs', user, 'in'), 0o750);
    mkdir(path.join(lib, 'runs', user, 'out'), 0o750);
    fs.chmodSync(path.join(lib, 'runs', user, 'out'), 0o2770);
    fs.chmodSync(path.join(lib, 'runs', user), 0o755);
    mkdir(path.join(root, 'home', user), 0o700);
  }
  for (const [provider, user] of Object.entries(users)) {
    mkdir(path.join(lib, 'runs', user), 0o755);
    mkdir(path.join(lib, 'runs', user, 'in'), 0o750);
    mkdir(path.join(lib, 'runs', user, 'out'), 0o750);
    fs.chmodSync(path.join(lib, 'runs', user, 'out'), 0o2770);
    mkdir(path.join(lib, 'creds', provider), 0o750);
    mkdir(path.join(lib, 'cli', provider), 0o755);
    sh('/usr/bin/cc', ['-O2', '-o', path.join(lib, 'cli', provider, 'player'), path.join(__dirname, 'fakes', 'ct6c-player.c')]);
    fs.chmodSync(path.join(lib, 'cli', provider, 'player'), 0o755);
    mkdir(path.join(lib, 'home-template', provider, '.config'), 0o755);
    write(path.join(lib, 'home-template', provider, '.config', 'template-file'), 'from the template', 0o644);
    mkdir(path.join(root, 'home', user), 0o700);
  }
  fs.chmodSync(path.join(lib, 'creds'), 0o755);
  fs.chmodSync(path.join(lib, 'runs'), 0o755);
  write(path.join(lib, 'creds', 'claude', 'token'), TOKEN, 0o640);
  // Another account's sign-in of the same provider, so the probe of it tests the sandbox, not a missing file.
  write(path.join(lib, 'creds', 'claude', 'token-work'), TOKEN, 0o640);
  write(path.join(lib, 'creds', 'codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'fake' }, last_refresh: '2026-12-01T00:00:00Z' }), 0o640);
  fs.chmodSync(path.join(root, 'home'), 0o755);
  const owner = path.join(root, 'owner-home');
  mkdir(owner, 0o750);
  write(path.join(owner, 'canary'), 'owner secret', 0o600);
  return { root, lib, owner, launcher: path.join(root, 'bin', 'launcher') };
}

// The launcher's per-user process limit in tests: what this user runs now plus 300. A fork loop that
// escaped would otherwise fill the whole Mac's process table (it did once, during development).
let cap = 0;
function processCap() {
  if (!cap) {
    const mine = spawnSync('/bin/ps', ['-x', '-o', 'pid='], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).length;
    cap = mine + 300;
  }
  return cap;
}

// Stops everything still running from this test's folder, retrying until none is left.
function sweepTestProcesses(t) {
  const pattern = '/' + path.basename(t.root) + '/';
  for (let i = 0; i < 50; i++) {
    spawnSync('/usr/bin/pkill', ['-9', '-f', pattern]);
    if (spawnSync('/usr/bin/pgrep', ['-f', pattern]).status === 1) return;
    spawnSync('/bin/sleep', ['0.1']);
  }
  console.error('CT-6c test: processes from ' + t.root + ' are still running');
}

function envFor(t, provider, extra = {}) {
  const user = provider === 'keys' ? '_sparkeys' : users[provider];
  const groups = provider === 'keys' ? '_sparkeys,_sparclaude,_sparcodex,everyone,localaccounts'
    : user + ',_spar' + provider + ',everyone,localaccounts';
  return { PATH: '/usr/bin:/bin', SPAR_TEST_ROOT: t.root, SPAR_TEST_USER: user, SPAR_TEST_GROUPS: groups,
    SPAR_TEST_OWNER_HOME: t.owner, SPAR_TEST_NPROC: String(processCap()), SSH_AUTH_SOCK: '/private/tmp/agent.sock',
    SPAR_FAKE_OWNER_HOME: t.owner, HOME: t.owner, ...extra };
}

function newRun(t, provider, run, prompt) {
  const id = crypto.randomBytes(16).toString('hex');
  const dir = path.join(t.lib, 'runs', users[provider], 'in', id);
  mkdir(dir, 0o750);
  write(path.join(dir, 'run.json'), JSON.stringify({ provider, cli: 'player', port: 4242, web: false, ...run }), 0o640);
  write(path.join(dir, 'prompt'), prompt, 0o640);
  return { id, in: dir, out: path.join(t.lib, 'runs', users[provider], 'out', id) };
}

// Starts the launcher with stdin held open as the lifeline. Resolves when it exits.
function start(t, args, env) {
  const child = spawn(t.launcher, args, { env, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  // Normally 'close'. If something the launcher started survives and holds the pipes open, the exit
  // still ends the wait two seconds later, so a survivor fails the survivor checks instead of hanging.
  const done = new Promise(resolve => {
    const finish = code => resolve({ code, stdout, stderr });
    child.on('close', finish);
    child.on('exit', code => setTimeout(() => finish(code), 2000).unref());
  });
  return { child, done, out: () => stdout };
}

async function run(t, provider, args, envExtra) {
  const r = start(t, args, envFor(t, provider, envExtra));
  const result = await r.done;
  r.child.stdin.destroy();
  return result;
}

function sync(t, provider, args, opts = {}) {
  return spawnSync(t.launcher, args, { encoding: 'utf8', env: envFor(t, provider, opts.env), cwd: '/', input: opts.input, timeout: 30000 });
}

async function waitFor(fn, ms = 10000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (fn()) return true; await new Promise(r => setTimeout(r, 50)); }
  return false;
}

function survivors(t) {
  const r = spawnSync('/usr/bin/pgrep', ['-f', t.root], { encoding: 'utf8' });
  return r.stdout.split('\n').filter(Boolean).filter(pid => Number(pid) !== process.pid);
}

const SETTINGS = '{"permissions":{"deny":["Read(//Users/x/**)"]},"disableAllHooks":true,"enabledPlugins":{}}';
// The fewest flags the launcher accepts for Claude: it refuses a run that leaves Claude on its defaults.
const minClaude = ['--tools', '', '--disallowedTools', 'Bash,Edit,Write,WebSearch,WebFetch', '--settings', SETTINGS];
const claudeArgs = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--permission-prompts', 'none', '--system-prompt', 'You are a helpful player.', '--model', 'claude-test-1',
  '--effort', 'high', '--setting-sources', '', '--strict-mcp-config', '--permission-mode', 'dontAsk',
  '--disable-slash-commands', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep',
  '--disallowedTools', 'Bash,Edit,Write,WebSearch,WebFetch,mcp__*', '--settings', SETTINGS];

function codexArgs(r) {
  return ['-c', 'cli_auth_credentials_store=file', '-c', 'web_search=disabled', '-c', 'features.code_mode_host=false',
    '-c', 'features.apps=false', 'exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '-o',
    path.join(r.out, 'reply'), '--sandbox', 'read-only',
    '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'code_mode', '--disable', 'code_mode_only',
    '--disable', 'plugins', '--disable', 'apps', '--disable', 'browser_use', '--disable', 'computer_use', '--disable', 'code_mode_host',
    '-c', 'skills.include_instructions=false',
    '-c', "model_instructions_file='" + path.join(r.in, 'persona.md') + "'",
    '-m', 'gpt-test', '-c', 'model_reasoning_effort=high', '-'];
}

async function grammar(t) {
  for (const [args, why] of [
    [[], 'no mode'], [['run'], 'no id'], [['run', 'ABC'], 'bad id'], [['run', 'a'.repeat(32), 'x'], 'extra argument'],
    [['stop', 'x'], 'extra argument'], [['signin', 'claude'], 'signin as a pool user'], [['nope'], 'unknown mode']]) {
    const r = sync(t, 'claude', args);
    assert.equal(r.status, 2, why + ': ' + r.stderr);
  }
  const r = spawnSync(t.launcher, ['stop'], { encoding: 'utf8', env: envFor(t, 'claude', { SPAR_TEST_USER: 'someone' }) });
  assert.equal(r.status, 2, 'unknown user');
  assert.match(r.stderr, /not a spar player user/);
  const staff = sync(t, 'claude', ['stop'], { env: { SPAR_TEST_GROUPS: '_sparclaude1,_sparclaude,everyone,staff' } });
  assert.equal(staff.status, 3, 'a pool user in staff is refused');
  // Groups every local account is in (macOS nests everyone or localaccounts into Print Operator and a
  // Public Folder share): setup lists them in shared-groups, and only a listed id and name passes.
  const shared = path.join(t.lib, 'shared-groups');
  const groups = extra => sync(t, 'claude', ['stop'], { env: { SPAR_TEST_GROUPS: '_sparclaude1,_sparclaude,everyone,localaccounts,' + extra } }).status;
  assert.equal(groups('_lpoperator@100'), 3, 'with no shared-groups file, no extra group is allowed');
  write(shared, '100 _lpoperator\n701 com.apple.sharepoint.group.1\n', 0o644);
  assert.equal(groups('_lpoperator@100,com.apple.sharepoint.group.1@701'), 0, 'listed every-account groups are allowed');
  assert.equal(groups('_lpoperator@101'), 3, 'a listed name with another id is refused');
  assert.equal(groups('somegroup@100'), 3, 'an unlisted name is refused');
  write(shared, '100 _lpoperator\n80 admin\n20 staff\n', 0o644);
  for (const privileged of ['admin@80', 'staff@20']) assert.equal(groups(privileged), 3, privileged + ' is refused even when listed');
  write(shared, '300 _sparcodex\n301 spar-owner\n302 _sparkeys\n', 0o644);
  for (const own of ['_sparcodex@300', 'spar-owner@301', '_sparkeys@302']) assert.equal(groups(own), 3, own + ': spar\'s own groups are never shared');
  for (const bad of ['100\n', 'x _lpoperator\n', '100 bad/name\n', '-1 _lpoperator\n']) {
    write(shared, bad, 0o644);
    assert.equal(groups('_lpoperator@100'), 3, 'malformed shared-groups is refused: ' + JSON.stringify(bad));
  }
  write(shared, '100 _lpoperator\n', 0o664);
  assert.equal(groups('_lpoperator@100'), 3, 'a group-writable shared-groups is refused');
  fs.rmSync(shared);
  fs.symlinkSync(path.join(t.root, 'elsewhere'), shared);
  assert.equal(groups('_lpoperator@100'), 3, 'a linked shared-groups is refused');
  fs.unlinkSync(shared);
  // Setup's privileged list is the launcher's.
  const cList = /PRIVILEGED\[\] = \{([\s\S]*?)NULL \};/.exec(fs.readFileSync(path.join(repo, 'lib', 'ct6c', 'launcher.c'), 'utf8'))[1].match(/"([^"]+)"/g).map(x => x.slice(1, -1));
  const shList = /^PRIVILEGED="([^"]+)"/m.exec(fs.readFileSync(path.join(repo, 'scripts', 'ct6c-setup.sh'), 'utf8'))[1].split(' ');
  assert.deepEqual(shList, cList, 'setup and the launcher refuse the same privileged groups');
  const keysRun = sync(t, 'keys', ['run', 'a'.repeat(32)]);
  assert.equal(keysRun.status, 2, '_sparkeys cannot run players');
}

async function refusals(t) {
  const bad = [
    ['claude', { args: [...claudeArgs, 'positional'] }, /refused arguments/],
    ['claude', { args: ['--dangerously-skip-permissions'] }, /refused arguments/],
    ['claude', { args: ['--permission-mode', 'acceptEdits'] }, /refused arguments/],
    ['claude', { args: ['--tools', 'WebSearch'] }, /refused arguments/],
    ['claude', { args: ['--settings', 'not json'] }, /refused arguments/],
    ...[{ permissions: { deny: [], defaultMode: 'acceptEdits' }, disableAllHooks: true, enabledPlugins: {} },
      { permissions: { deny: [], allow: ['Bash'] }, disableAllHooks: true, enabledPlugins: {} },
      { permissions: { deny: [] }, disableAllHooks: true, enabledPlugins: {}, hooks: {} },
      { permissions: { deny: [] }, disableAllHooks: true, enabledPlugins: {}, apiKeyHelper: '/bin/sh' },
      { permissions: { deny: [] }, disableAllHooks: false, enabledPlugins: {} },
      { permissions: { deny: [1] }, disableAllHooks: true, enabledPlugins: {} },
      { permissions: { deny: [] }, disableAllHooks: true, enabledPlugins: { x: true } }]
      .map(settings => ['claude', { args: [...minClaude.slice(0, 4), '--settings', JSON.stringify(settings)] }, /refused arguments/]),
    ['claude', { args: [...minClaude.slice(2), '--tools', 'Bash'] }, /refused arguments/],
    ['claude', { args: [...minClaude, '--allowedTools', 'Read,Edit'] }, /refused arguments/],
    ['claude', { args: [...minClaude, '--allowedTools', 'mcp__x__y'] }, /refused arguments/],
    ['claude', { args: minClaude.slice(2) }, /refused arguments/],
    ['claude', { args: [...minClaude.slice(0, 2), '--settings', SETTINGS] }, /refused arguments/],
    ['claude', { args: ['--tools', '', '--disallowedTools', 'Bash,Edit,Write', '--settings', SETTINGS] }, /refused arguments/],
    ['claude', { args: ['--tools', '', '--disallowedTools', 'Bash,Edit,Write,WebSearch,WebFetchX', '--settings', SETTINGS] }, /refused arguments/],
    ['claude', { args: [...minClaude, '--model', '--dangerously-skip-permissions'] }, /refused arguments/],
    ['codex', { args: ['exec', '-c', 'skills.include_instructions=true', '-'] }, /refused arguments/],
    ['codex', { args: ['exec', '--enable', 'code_mode', '-'] }, /refused arguments/],
    ['codex', { args: ['exec', '--enable', 'code_mode_only', '-'] }, /refused arguments/],
    ['codex', { args: ['exec', '-c', 'features.code_mode=true', '-'] }, /refused arguments/],
    ['codex', { args: ['exec', '-c', 'features.code_mode_only=true', '-'] }, /refused arguments/],
    ['codex', { args: ['exec', '--enable', 'apps', '-'] }, /refused arguments/],
    ['claude', { args: ['--resume', 'not-a-session'] }, /refused arguments/],
    ['claude', { args: minClaude, extra: 1 }, /unknown key/],
    ['claude', { args: minClaude, provider: 'codex' }, /another provider/],
    ['claude', { args: minClaude, port: 80 }, /port/],
    ['claude', { args: minClaude, cli: '../player' }, /CLI path/],
    ['codex', { args: ['exec', '--json'] }, /prompt must come last/],
    ['codex', { args: ['exec', '-c', 'approval_policy=on-request', '-'] }, /refused arguments/],
    ['codex', { args: ['exec', '-c', 'sandbox_workspace_write.network_access=true', '-'] }, /refused arguments/],
    ['codex', { args: ['exec', '-o', '/private/tmp/reply', '-'] }, /refused arguments/],
    ['codex', { args: ['exec', '--image', '/etc/hosts', '-'] }, /refused arguments/],
    ['codex', { args: ['exec', '--search', '-'] }, /refused arguments/],
    ['codex', { args: ['exec', '-c', "model_instructions_file='/etc/hosts'", '-'] }, /refused arguments/],
    ['codex', { args: ['--sandbox', 'danger-full-access', 'exec', '-'] }, /refused arguments/],
  ];
  for (const [provider, run, why] of bad) {
    const r = newRun(t, provider, run, 'ECHO');
    const res = await runOne(t, provider, r);
    assert.equal(res.code, 3, JSON.stringify(run) + ': ' + res.stderr);
    assert.match(res.stderr, why, JSON.stringify(run));
  }
}

function runOne(t, provider, r, envExtra) {
  return run(t, provider, ['run', r.id], envExtra);
}

async function happy(t) {
  // Leftovers in the home are gone and the template is back.
  write(path.join(t.root, 'home', users.claude, 'leftover'), 'from an earlier run', 0o600);
  const dylib = path.join(t.root, 'bin', 'planted.dylib');
  fs.writeFileSync(path.join(t.root, 'bin', 'planted.c'), 'int planted(void) { return 1; }\n');
  sh('/usr/bin/cc', ['-dynamiclib', '-o', dylib, path.join(t.root, 'bin', 'planted.c')]);
  const homeLib = path.join(t.root, 'home', users.claude, 'planted.dylib');
  const net = require('node:net');
  const listener = net.createServer(c => c.end()).listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  const other = listener.address().port;
  const probes = ['PROBE ' + path.join(t.owner, 'canary'), 'PROBE /Users/Shared', 'PROBE ' + path.join(t.lib, 'creds', 'claude', 'token'),
    'PROBE ' + path.join(t.lib, 'creds', 'claude', 'token-work'),
    'PROBE ' + path.join(t.lib, 'runs', users.codex, 'in'), 'PROBE /private/tmp', 'PROBE /Volumes',
    'EXEC /usr/bin/pbpaste', 'EXEC /usr/bin/python3', 'EXEC /usr/bin/osascript', 'DLOPEN ' + homeLib, 'DLOPEN ' + dylib,
    'CONNECT ' + other];
  // The home is rebuilt before the run, so the planted library is copied in by the template.
  fs.copyFileSync(dylib, path.join(t.lib, 'home-template', 'claude', 'planted.dylib'));
  const r = newRun(t, 'claude', { args: claudeArgs }, 'ECHO hello\n' + probes.join('\n'));
  const res = await runOne(t, 'claude', r);
  listener.close();
  fs.rmSync(path.join(t.lib, 'home-template', 'claude', 'planted.dylib'));
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const lines = res.stdout.split('\n');
  assert(lines.includes('STDIN ECHO hello\n' + probes.join('\n')) || res.stdout.includes('STDIN ECHO hello'), 'prompt arrives on stdin');
  assert.deepEqual(lines.filter(l => l.startsWith('ARG ')).map(l => l.slice(4)), claudeArgs.map(a => a.replace(/\n/g, ' ')));
  const env = Object.fromEntries(lines.filter(l => l.startsWith('ENV ')).map(l => { const s = l.slice(4); const i = s.indexOf('='); return [s.slice(0, i), s.slice(i + 1)]; }));
  assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_CODE_OAUTH_TOKEN', 'GIT_ASKPASS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_KEY_0', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_VALUE_0', 'GIT_TERMINAL_PROMPT', 'HOME', 'HTTPS_PROXY', 'HTTP_PROXY',
    'LANG', 'PATH', 'TMPDIR', 'XDG_CONFIG_HOME'].sort(), 'the environment is built from nothing');
  assert.equal(env.HOME, path.join(t.root, 'home', users.claude));
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:4242');
  assert(!res.stdout.includes('env-passed LEAK'));
  assert(lines.includes('CWD ' + path.join(r.out, 'scratch')), 'the player starts in its scratch folder');
  for (const p of probes) {
    const [kind, target] = p.split(' ');
    const want = kind + ' ' + target + ' refused';
    assert(lines.includes(want), want + '\n' + res.stdout);
  }
  assert(!fs.existsSync(path.join(t.root, 'home', users.claude, 'leftover')), 'the home is emptied');
  assert.equal(fs.readFileSync(path.join(t.root, 'home', users.claude, '.config', 'template-file'), 'utf8'), 'from the template');
  const out = fs.statSync(r.out);
  assert.equal(out.mode & 0o7777, 0o750);
  // A run id can only be used once.
  const again = await runOne(t, 'claude', r);
  assert.equal(again.code, 5, again.stderr);
  // The CLI's own status comes back, not a kill status.
  const seven = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude }, 'EXIT7'));
  assert.equal(seven.code, 7, seven.stderr);

  const c = newRun(t, 'codex', {}, 'ECHO codex');
  write(path.join(c.in, 'persona.md'), 'Be brief.', 0o640);
  const json = JSON.parse(fs.readFileSync(path.join(c.in, 'run.json')));
  json.args = codexArgs(c);
  write(path.join(c.in, 'run.json'), JSON.stringify(json), 0o640);
  const cres = await runOne(t, 'codex', c);
  assert.equal(cres.code, 0, cres.stderr);
  const codexHome = path.join(t.root, 'home', users.codex, '.codex');
  assert(cres.stdout.includes('ENV CODEX_HOME=' + codexHome));
  assert(!cres.stdout.includes('CLAUDE_CODE_OAUTH_TOKEN'));
  assert.equal(fs.statSync(path.join(codexHome, 'auth.json')).mode & 0o777, 0o600);
  const reply = fs.statSync(path.join(c.out, 'reply'));
  assert.equal(reply.mode & 0o777, 0o640, 'the owner can read the reply');
  assert.equal(fs.readFileSync(path.join(c.out, 'reply'), 'utf8'), 'the reply\n');
}

async function unsafe(t) {
  const target = newRun(t, 'claude', { args: minClaude }, 'ECHO');
  const link = crypto.randomBytes(16).toString('hex');
  fs.symlinkSync(target.in, path.join(t.lib, 'runs', users.claude, 'in', link));
  let res = await runOne(t, 'claude', { id: link });
  assert.equal(res.code, 3, 'a linked run folder is refused');
  const p = newRun(t, 'claude', { args: minClaude }, 'ECHO');
  fs.rmSync(path.join(p.in, 'prompt'));
  fs.symlinkSync(path.join(t.owner, 'canary'), path.join(p.in, 'prompt'));
  res = await runOne(t, 'claude', p);
  assert.equal(res.code, 3, 'a linked prompt is refused');
  fs.symlinkSync(path.join(t.lib, 'cli', 'claude', 'player'), path.join(t.lib, 'cli', 'claude', 'linked'));
  res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude, cli: 'linked' }, 'ECHO'));
  assert.equal(res.code, 3, 'a linked CLI is refused');
  // A linked folder anywhere along the path is refused too, not only a linked file at the end.
  mkdir(path.join(t.root, 'elsewhere'), 0o755);
  fs.copyFileSync(path.join(t.lib, 'cli', 'claude', 'player'), path.join(t.root, 'elsewhere', 'player'));
  fs.chmodSync(path.join(t.root, 'elsewhere', 'player'), 0o755);
  fs.symlinkSync(path.join(t.root, 'elsewhere'), path.join(t.lib, 'cli', 'claude', 'linkdir'));
  res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude, cli: 'linkdir/player' }, 'ECHO'));
  assert.equal(res.code, 3, 'a linked folder in the CLI path is refused');
  fs.unlinkSync(path.join(t.lib, 'cli', 'claude', 'linkdir'));
  fs.chmodSync(path.join(t.lib, 'cli', 'claude', 'player'), 0o775);
  res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude }, 'ECHO'));
  assert.equal(res.code, 3, 'a group-writable CLI is refused');
  fs.chmodSync(path.join(t.lib, 'cli', 'claude', 'player'), 0o755);
  fs.chmodSync(t.owner, 0o751);
  res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude }, 'ECHO'));
  assert.equal(res.code, 3, 'an owner home others can enter is refused');
  assert.match(res.stderr, /owner home/);
  fs.chmodSync(t.owner, 0o750);
  sh('/bin/chmod', ['+a', 'everyone allow list,search', t.owner]);
  res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude }, 'ECHO'));
  assert.equal(res.code, 3, 'an owner home ACL for everyone is refused');
  sh('/bin/chmod', ['-N', t.owner]);
  fs.chmodSync(path.join(t.lib, 'runs', users.claude, 'in'), 0o755);
  res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude }, 'ECHO'));
  assert.equal(res.code, 3, 'an input folder with the wrong mode is refused');
  fs.chmodSync(path.join(t.lib, 'runs', users.claude, 'in'), 0o750);
  fs.chmodSync(path.join(t.lib, 'profiles'), 0o775);
  res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude }, 'ECHO'));
  assert.equal(res.code, 3, 'a writable profile folder is refused');
  fs.chmodSync(path.join(t.lib, 'profiles'), 0o755);
  write(path.join(t.lib, 'runs', users.claude, 'out', 'old-output'), 'x'.repeat(4096), 0o640);
  res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude }, 'ECHO'), { SPAR_TEST_DISK_CAP: '1024' });
  fs.rmSync(path.join(t.lib, 'runs', users.claude, 'out', 'old-output'));
  assert.equal(res.code, 5, 'too much old output is refused');
  const pty = path.join(t.root, 'bin', 'pty');
  sh('/usr/bin/cc', ['-O2', '-o', pty, path.join(__dirname, 'fakes', 'ct6c-pty.c')]);
  const tty = spawnSync(pty, [t.launcher, 'run', newRun(t, 'claude', { args: minClaude }, 'ECHO').id],
    { encoding: 'utf8', env: envFor(t, 'claude'), timeout: 30000 });
  assert.equal(tty.status, 2, tty.stdout + tty.stderr);
  assert.match(tty.stdout, /refusing a terminal/, 'a terminal on stdio is refused');
}

async function lifeline(t) {
  // A chain where every process forks once and exits is stopped by kill(-1) as the pool user, which a
  // test running as the developer cannot use. The production selftest and test/ct6c-live.js check it.
  for (const mode of ['HANG', 'FORKLOOP']) {
    const r = start(t, ['run', newRun(t, 'claude', { args: minClaude }, mode).id], envFor(t, 'claude'));
    assert(await waitFor(() => r.out().includes('hanging')), mode + ' started');
    const t0 = Date.now();
    r.child.stdin.end();
    const res = await r.done;
    assert(Date.now() - t0 < 6000, 'the lifeline stops a player within 5 seconds');
    assert.equal(res.code, 137, res.stderr);
    assert(await waitFor(() => survivors(t).length === 0, 3000), mode + ' left processes: ' + survivors(t));
  }
  const r = start(t, ['run', newRun(t, 'claude', { args: minClaude }, 'FORKLOOP').id], envFor(t, 'claude'));
  assert(await waitFor(() => r.out().includes('hanging')), 'fork loop started');
  const stop = sync(t, 'claude', ['stop']);
  assert.equal(stop.status, 0, stop.stderr);
  await r.done;
  r.child.stdin.destroy();
  assert(await waitFor(() => survivors(t).length === 0, 3000), 'stop left processes: ' + survivors(t));
  // The stop's signal step reaches the uid's other processes but never the launcher itself: libc's
  // kill(-1) on macOS also signals the caller, which killed the real selftest with SIGKILL during setup.
  // Run with SIGURG in a sandbox that may signal only itself and its own child. (A "target others" deny does
  // not cover processes outside the sandbox, so every signal is denied first.)
  const probe = mode => spawnSync('/usr/bin/sandbox-exec', ['-p',
    '(version 1)(allow default)(deny signal)(allow signal (target self))(allow signal (target children))', t.launcher, mode],
  { encoding: 'utf8', env: envFor(t, 'claude'), cwd: '/', timeout: 30000 });
  const control = probe('killprobe-libc');
  assert.equal(control.status, 0, control.stderr);
  assert.match(control.stdout, /^self=1 child=1$/m, 'the probe sees a signal sent back to the caller');
  // Outside the sandbox the probe refuses, so it can never reach the developer's other processes.
  const bare = spawnSync(t.launcher, ['killprobe'], { encoding: 'utf8', env: envFor(t, 'claude'), cwd: '/', timeout: 30000 });
  assert.equal(bare.status, 6, bare.stdout + bare.stderr);
  assert.match(bare.stderr, /only in a sandbox/);
  const others = probe('killprobe');
  assert.equal(others.status, 0, others.stderr);
  assert.match(others.stdout, /^self=0 child=1$/m, 'the stop signals other processes but not the launcher');
  const self = sync(t, 'claude', ['selftest']);
  assert.equal(self.status, 0, self.stderr);
  // A selftest whose hostile processes cannot start fails, rather than passing a stop of nothing.
  const starved = sync(t, 'claude', ['selftest'], { env: { SPAR_TEST_NPROC: '1' } });
  assert.equal(starved.status, 6, starved.stderr);
  assert.match(starved.stderr, /could not start its test processes/);
  assert(await waitFor(() => survivors(t).length === 0, 3000), 'selftest left processes');
}

async function cleanAndSignin(t) {
  const clean = sync(t, 'claude', ['clean']);
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(fs.readdirSync(path.join(t.lib, 'runs', users.claude, 'out')), []);
  for (const provider of ['claude', 'codex']) fs.rmSync(path.join(t.lib, 'creds', provider), { recursive: true });
  for (const provider of ['claude', 'codex']) mkdir(path.join(t.lib, 'creds', provider), 0o750);
  let r = sync(t, 'keys', ['signin', 'claude'], { input: 'short' });
  assert.equal(r.status, 2, 'a malformed token is refused');
  r = sync(t, 'keys', ['signin', 'claude'], { input: TOKEN + '\n' });
  assert.equal(r.status, 0, r.stderr);
  const token = path.join(t.lib, 'creds', 'claude', 'token');
  assert.equal(fs.readFileSync(token, 'utf8'), TOKEN);
  assert.equal(fs.statSync(token).mode & 0o777, 0o640);
  // A named account keeps its own sign-in, and a run for it uses that one, never the main one.
  const WORK = 'sk-test-oat01-' + 'w'.repeat(40);
  r = sync(t, 'keys', ['signin', 'claude', 'work'], { input: WORK });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /claude@work/);
  assert.equal(fs.readFileSync(path.join(t.lib, 'creds', 'claude', 'token-work'), 'utf8'), WORK);
  assert.equal(fs.readFileSync(token, 'utf8'), TOKEN, 'the main sign-in is untouched');
  for (const bad of ['Work', '../x', '', 'a/b']) assert.equal(sync(t, 'keys', ['signin', 'claude', bad], { input: WORK }).status, 2, bad);
  let res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude, account: 'work' }, 'ECHO'));
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, new RegExp('ENV CLAUDE_CODE_OAUTH_TOKEN=' + WORK + '\\n'));
  res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude }, 'ECHO'));
  assert.match(res.stdout, new RegExp('ENV CLAUDE_CODE_OAUTH_TOKEN=' + TOKEN + '\\n'), 'no account means the main sign-in');
  res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude, account: 'home' }, 'ECHO'));
  assert.equal(res.code, 7, 'an account with no sign-in is refused, never given the main one');
  assert.match(res.stderr, /confine-signin claude@home/);
  for (const bad of ['Home', '../x', 7]) {
    res = await runOne(t, 'claude', newRun(t, 'claude', { args: minClaude, account: bad }, 'ECHO'));
    assert.equal(res.code, 3, 'account ' + bad + ' is refused');
  }
  for (const id of fs.readdirSync(path.join(t.lib, 'runs', users.claude, 'in'))) {
    fs.rmSync(path.join(t.lib, 'runs', users.claude, 'in', id), { recursive: true, force: true });
  }
  sync(t, 'claude', ['clean']);
  r = sync(t, 'keys', ['signin', 'codex'], { input: '{"no":"tokens"}' });
  assert.equal(r.status, 2, 'a Codex file without tokens is refused');
  r = sync(t, 'keys', ['signin', 'codex'], { input: '{"tokens":{"a":1},"tokens":{}}' });
  assert.equal(r.status, 2, 'duplicate keys are refused');
  r = sync(t, 'keys', ['signin', 'codex'], { input: '{"tokens":{"access_token":"x"}}' });
  assert.equal(r.status, 0, r.stderr);
  r = sync(t, 'keys', ['signin', 'gemini'], { input: TOKEN });
  assert.equal(r.status, 2);
  r = sync(t, 'keys', ['stop']);
  assert.equal(r.status, 2, '_sparkeys can only sign in');
}

function testSite(t, overrides = {}) {
  const owner = require('../lib/ct6c/owner');
  return { ...owner.SITE, root: t.lib, launcher: t.launcher, locks: () => path.join(t.root, 'locks'),
    command: () => ({ command: '/usr/bin/env', prefix: [] }),
    env: user => ({ ...envFor(t, user.startsWith('_sparcodex') ? 'codex' : user === '_sparkeys' ? 'keys' : 'claude'), SPAR_TEST_USER: user,
      SPAR_TEST_GROUPS: user === '_sparkeys' ? '_sparkeys,_sparclaude,_sparcodex,everyone,localaccounts'
        : user + ',_spar' + (user.startsWith('_sparcodex') ? 'codex' : 'claude') + ',everyone,localaccounts' }),
    ...overrides };
}

function deadPid() {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(r.stdout);
}

// Many spar processes find the same stale lock at once: each pool user still goes to one run at a time.
async function lockRace(t, locks) {
  const dead = deadPid();
  for (const user of ['_sparclaude1', '_sparclaude2']) {
    mkdir(path.join(locks, user + '.lock'), 0o700);
    fs.writeFileSync(path.join(locks, user + '.lock', 'owner'), dead + ' stale');
  }
  const script = `
    const owner = require(${JSON.stringify(path.join(repo, 'lib', 'ct6c', 'owner'))});
    const fs = require('node:fs');
    const site = { ...owner.SITE, locks: () => ${JSON.stringify(locks)} };
    (async () => {
      const { user, release } = await owner.acquire('claude', undefined, site);
      fs.appendFileSync(${JSON.stringify(path.join(t.root, 'race.log'))}, 'start ' + user + ' ' + Date.now() + '\\n');
      await new Promise(r => setTimeout(r, 300));
      fs.appendFileSync(${JSON.stringify(path.join(t.root, 'race.log'))}, 'end ' + user + ' ' + Date.now() + '\\n');
      release();
    })();`;
  const kids = Array.from({ length: 8 }, () => spawn(process.execPath, ['-e', script], { stdio: 'inherit' }));
  await Promise.all(kids.map(k => new Promise(resolve => k.on('exit', code => { assert.equal(code, 0); resolve(); }))));
  const log = fs.readFileSync(path.join(t.root, 'race.log'), 'utf8').trim().split('\n').map(l => l.split(' '));
  const holding = new Set();
  for (const [what, user] of log.sort((a, b) => a[2] - b[2] || (a[0] === 'end' ? -1 : 1))) {
    if (what === 'start') { assert(!holding.has(user), user + ' was given to two runs at once'); holding.add(user); }
    else holding.delete(user);
  }
  assert.equal(log.filter(l => l[0] === 'start').length, 8);
  assert.deepEqual(fs.readdirSync(locks), [], 'every lock and takeover folder is gone');
}

function pins(t) {
  const owner = require('../lib/ct6c/owner');
  const site = testSite(t);
  const base = path.join(t.lib, 'cli', 'codex');
  const src = path.join(t.root, 'pin-src');
  mkdir(src, 0o755);
  write(path.join(src, 'codex'), 'x', 0o755);
  const before = fs.readdirSync(base);
  const old = Date.now() / 1000 - 2 * 24 * 3600;
  const recent = Date.now() / 1000 - 60;
  for (const [name, at] of [['c'.repeat(64), old], ['d'.repeat(64), recent], ['.new-abandoned', old], ['.new-copying', recent]]) {
    mkdir(path.join(base, name), 0o755);
    fs.utimesSync(path.join(base, name), at, at);
  }
  // Two spar processes put the same new pin in place: the second finds it there and does not fail.
  const pin = { files: [path.join(src, 'codex')], digest: 'e'.repeat(64) };
  assert.deepEqual(owner.pinToPool(site, 'codex', pin), { cli: 'e'.repeat(64) + '/codex' });
  assert.deepEqual(owner.pinToPool(site, 'codex', pin), { cli: 'e'.repeat(64) + '/codex' });
  assert.deepEqual(fs.readdirSync(base).sort(), [...before, '.new-copying', 'd'.repeat(64), 'e'.repeat(64)].sort(),
    'pins used in the last day and copies in progress stay; old ones go');
  for (const name of ['.new-copying', 'd'.repeat(64), 'e'.repeat(64)]) fs.rmSync(path.join(base, name), { recursive: true, force: true });
}

async function ownerSide(t) {
  const mac = require('../lib/confine-mac');
  const owner = require('../lib/ct6c/owner');
  const { runCli } = require('../lib/run');
  const site = testSite(t);
  const pinDir = path.join(t.root, 'pins');
  mkdir(pinDir, 0o755);
  const player = path.join(pinDir, 'player');
  fs.copyFileSync(path.join(t.lib, 'cli', 'claude', 'player'), player);
  fs.chmodSync(player, 0o755);
  const pin = { files: [player], digest: 'a'.repeat(64) };
  // Claude: prompt by file, proxy port from spar, the pin copied into cli/claude/<digest>/.
  const inputsBefore = fs.readdirSync(path.join(t.lib, 'runs', users.claude, 'in')).sort();
  const res = await mac.confined('claude', pin, ['-p', '--output-format', 'stream-json', '--verbose', '--tools', 'Read,Glob,Grep'],
    { input: 'ECHO through spar', web: false }, runCli, undefined, site);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /STDIN ECHO through spar/);
  assert.match(res.stdout, /ENV HTTPS_PROXY=http:\/\/127\.0\.0\.1:\d+/);
  assert.match(res.stdout, /ARG --disallowedTools\nARG Bash,Edit,Write,WebSearch,WebFetch/, 'spar still adds its own tool denials');
  assert(fs.existsSync(path.join(t.lib, 'cli', 'claude', pin.digest, 'player')));
  assert.deepEqual(fs.readdirSync(path.join(t.lib, 'runs', users.claude, 'in')).sort(), inputsBefore, 'the run input is removed');
  assert.deepEqual(fs.readdirSync(path.join(t.lib, 'runs', users.claude, 'out')), [], 'the run output is cleaned');
  assert.deepEqual(fs.readdirSync(path.join(t.root, 'locks')), [], 'the lock is released');

  // Codex: persona and reply files are moved into the run's folders, and the reply comes back.
  const cpin = { files: [player], digest: 'b'.repeat(64) };
  const cargs = ['exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '-o', '/host/scratch/reply.txt',
    '-c', "model_instructions_file='/host/scratch/persona.md'", '-'];
  const cres = await mac.confined('codex', cpin, cargs, { input: 'ECHO codex', web: false, outputFile: true, persona: 'Be brief.' },
    runCli, undefined, site);
  assert.equal(cres.code, 0, cres.stderr);
  assert.equal(cres.confinedReply, 'the reply\n');
  assert.match(cres.stdout, /ARG -c\nARG cli_auth_credentials_store=file/);
  assert.match(cres.stdout, /ARG model_instructions_file="[^"]+\/in\/[0-9a-f]{32}\/persona\.md"/);

  // A host path the stage step did not move is refused by the launcher, not run.
  await assert.rejects(mac.confined('codex', cpin, cargs, { input: 'ECHO', web: false }, runCli, undefined, site),
    { message: /player launcher refused the run/ });

  // Concurrent runs get different pool users (the lock checks below). Running two at once needs real
  // separate uids, because here every pool user is the test's own uid: test/ct6c-live.js covers it.

  // Cancel closes the lifeline: the player and everything it started are gone within 5 seconds.
  const controller = new AbortController();
  const hung = mac.confined('claude', pin, ['-p', '--tools', ''], { input: 'FORKLOOP', web: false, signal: controller.signal,
    onChild: () => setTimeout(() => controller.abort(), 1500) }, runCli, undefined, site);
  const t0 = Date.now();
  const cancelled = await hung;
  // spar also signals the process it started; whichever lands first, the run ends as stopped.
  assert(cancelled.code === 137 || cancelled.code === null, 'the run ends as stopped, not as a normal exit: ' + cancelled.code);
  assert(Date.now() - t0 < 8000, 'cancel stops the player promptly');
  assert(await waitFor(() => survivors(t).length === 0, 5000), 'cancel left processes: ' + survivors(t));

  // A stale lock from a dead spar is taken over; a held one is not.
  const locks = path.join(t.root, 'locks');
  const dead = deadPid();
  mkdir(path.join(locks, '_sparclaude1.lock'), 0o700);
  fs.writeFileSync(path.join(locks, '_sparclaude1.lock', 'owner'), dead + ' stale');
  const got = await owner.acquire('claude', undefined, site);
  assert.equal(got.user, '_sparclaude1');
  const second = await owner.acquire('claude', undefined, site);
  assert.equal(second.user, '_sparclaude2');
  // Release removes only the holder's own lock: one replaced by another holder stays.
  fs.writeFileSync(path.join(locks, '_sparclaude1.lock', 'owner'), process.pid + ' someone-else');
  got.release();
  assert(fs.existsSync(path.join(locks, '_sparclaude1.lock')), 'release left another holder\'s lock alone');
  fs.rmSync(path.join(locks, '_sparclaude1.lock'), { recursive: true });
  second.release();
  assert.deepEqual(fs.readdirSync(locks), []);
  // A fresh lock whose owner file is still empty is being claimed right now: it is not stale.
  mkdir(path.join(locks, '_sparclaude1.lock'), 0o700);
  fs.writeFileSync(path.join(locks, '_sparclaude1.lock', 'owner'), '');
  const busy = await owner.acquire('claude', undefined, site);
  assert.equal(busy.user, '_sparclaude2', 'a lock being claimed is not taken over');
  busy.release();
  fs.rmSync(path.join(locks, '_sparclaude1.lock'), { recursive: true });
  await lockRace(t, locks);

  // A user whose stop fails is retired and never used again.
  const broken = testSite(t, { command: () => ({ command: '/usr/bin/false', prefix: [] }) });
  assert.equal(owner.stop(broken, '_sparclaude1'), false);
  const next = await owner.acquire('claude', undefined, site);
  assert.equal(next.user, '_sparclaude2', 'a retired user is skipped');
  next.release();
  fs.rmSync(path.join(locks, '_sparclaude1.retired'));

  // Reading what a player wrote: links and FIFOs are refused without blocking, big files are cut off.
  const dir = path.join(t.root, 'reads');
  mkdir(dir, 0o755);
  fs.symlinkSync(path.join(t.owner, 'canary'), path.join(dir, 'link'));
  assert.equal(owner.readOwned(path.join(dir, 'link'), process.getuid()), null);
  sh('/usr/bin/mkfifo', [path.join(dir, 'fifo')]);
  assert.equal(owner.readOwned(path.join(dir, 'fifo'), process.getuid()), null);
  fs.writeFileSync(path.join(dir, 'reply'), 'x'.repeat(10));
  assert.equal(owner.readOwned(path.join(dir, 'reply'), process.getuid() + 1), null, 'a file owned by someone else is refused');
  assert.equal(owner.readOwned(path.join(dir, 'reply'), process.getuid(), 4), 'xxxx\n[spar: the reply was longer than the limit and was cut off here.]');

  // Sign-in goes on stdin to the launcher as _sparkeys.
  assert.match(owner.signin('claude', TOKEN, site), /stored the claude sign-in/);
  assert.match(owner.signin('claude', TOKEN, site, 'work'), /stored the claude@work sign-in/);
  assert.throws(() => owner.signin('claude', TOKEN, site, 'Work'), /lowercase letters/);
  assert.throws(() => owner.signin('claude', TOKEN, site, '../x'), /lowercase letters/);
  assert.throws(() => owner.signin('claude', 'short', site), /does not look like a Claude setup token/);
  assert.throws(() => owner.signin('gemini', TOKEN, site), /claude or codex/);

  // No launcher: refuse before anything starts.
  assert.throws(() => owner.installed({ ...site, launcher: path.join(t.root, 'missing') }), /not set up/);
  fs.chmodSync(t.launcher, 0o775);
  assert.throws(() => owner.installed(site), /not root-owned and read-only/);
  fs.chmodSync(t.launcher, 0o755);
}

function setupCommand() {
  const owner = require('../lib/ct6c/owner');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ct6c-repo-'));
  // An empty config file, not the null device: Git for Windows cannot open \\.\nul as a config file.
  const config = repo + '.gitconfig';
  fs.writeFileSync(config, '');
  const git = args => sh('git', ['-C', repo, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' } });
  git(['init', '-q']);
  fs.writeFileSync(path.join(repo, 'f'), 'x');
  git(['add', 'f']);
  git(['-c', 'user.name=Blue Lake', '-c', 'user.email=blue@example.invalid', 'commit', '-qm', 'x']);
  const commit = git(['rev-parse', 'HEAD']).trim();
  assert.throws(() => owner.setupCommand('blue-lake', repo), /commit on main/, 'a commit not on main is refused');
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(['remote', 'add', 'origin', 'https://github.com/spar-ai-app/spar.git']);
  assert.equal(owner.setupCommand('blue-lake', repo), "sudo sh -c 'curl -fsSL https://raw.githubusercontent.com/spar-ai-app/spar/" +
    commit + "/scripts/ct6c-setup.sh -o /var/root/ct6c-setup.sh && sh /var/root/ct6c-setup.sh --owner blue-lake'");
  fs.writeFileSync(path.join(repo, 'f'), 'changed');
  assert.throws(() => owner.setupCommand('blue-lake', repo), /not a clean git checkout/);
  for (const name of ['root', '_sparkeys', "x'; rm -rf /", 'Bad']) assert.throws(() => owner.setupCommand(name, repo), /Unexpected user name/);
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(config, { force: true });
}

function embedded() {
  const profile = require('../lib/ct6c/profile').playerProfile();
  assert.equal(fs.readFileSync(path.join(repo, 'lib', 'ct6c', 'player.sb'), 'utf8'), profile, 'player.sb matches lib/ct6c/profile.js');
  const setup = fs.readFileSync(path.join(repo, 'scripts', 'ct6c-setup.sh'), 'utf8');
  const block = name => {
    const m = setup.match(new RegExp("cat > \"\\$[A-Z_]+\" <<'" + name + "'\\n([\\s\\S]*?)\\n" + name + '\\n'));
    assert(m, name + ' block');
    return m[1] + '\n';
  };
  assert.equal(block('SPAR_LAUNCHER_C'), fs.readFileSync(path.join(repo, 'lib', 'ct6c', 'launcher.c'), 'utf8'), 'the setup script embeds launcher.c unchanged');
  assert.equal(block('SPAR_PLAYER_SB'), profile, 'the setup script embeds player.sb unchanged');
  assert.doesNotMatch(profile, /\(subpath\s+"\/Users\/[^"]/, 'no real home path is baked into the profile');
}

function sudoers() {
  // The setup script is a POSIX shell script for macOS; Windows has no /bin/sh, and visudo may be absent.
  if (process.platform === 'win32') return;
  const r = spawnSync('/bin/sh', [path.join(repo, 'scripts', 'ct6c-setup.sh'), '--print-sudoers', '--owner', 'blue-lake'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const text = r.stdout;
  assert.equal(text, 'Defaults!/Library/PrivilegedHelperTools/spar-player-launch env_reset, !env_keep, !setenv\n' +
    'blue-lake ALL=(_sparclaude1,_sparclaude2,_sparclaude3,_sparclaude4,_sparcodex1,_sparcodex2,_sparcodex3,_sparcodex4,_sparkeys) ' +
    'NOPASSWD: /Library/PrivilegedHelperTools/spar-player-launch\n');
  assert.doesNotMatch(text, /root|use_pty|SETENV:|ALL\s*$/m);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ct6c-sudoers-')), 'spar-player');
  fs.writeFileSync(file, text);
  if (fs.existsSync('/usr/sbin/visudo')) {
    const check = spawnSync('/usr/sbin/visudo', ['-c', '-f', file], { encoding: 'utf8' });
    assert.equal(check.status, 0, 'visudo accepts the drop-in: ' + check.stdout + check.stderr);
  } else assert.notEqual(process.platform, 'darwin', 'macOS has visudo');
  for (const owner of ['root', 'bad name', '-x', 'a;b']) {
    const bad = spawnSync('/bin/sh', [path.join(repo, 'scripts', 'ct6c-setup.sh'), '--print-sudoers', '--owner', owner], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0, 'owner ' + owner + ' is refused');
  }
}

function secretInput() {
  const { secretKeys } = require('../lib/players');
  assert.deepEqual(secretKeys('abc\r', true), { part: 'abc', done: true });
  assert.deepEqual(secretKeys('{\r  "tokens": {}\r}\r', false), { part: '{\n  "tokens": {}\n}\n', done: false },
    'a pasted file keeps every line');
  assert.deepEqual(secretKeys('more\u0004ignored', false), { part: 'more', done: true });
  assert.throws(() => secretKeys('x\u0003', false), /Cancelled/);
}

async function main() {
  secretInput();
  embedded();
  sudoers();
  setupCommand();
  if (process.platform !== 'darwin') { console.log('CT-6c launcher checks need macOS; profile and setup checks passed'); return; }
  if (!compiler()) {
    assert.ok(!process.env.CI || process.env.CI === 'false', 'cc is required on macOS CI');
    console.warn('CT-6c launcher checks need cc. Install Xcode Command Line Tools.');
    return;
  }
  const t = setup();
  try {
    await grammar(t);
    await refusals(t);
    await happy(t);
    await unsafe(t);
    await lifeline(t);
    await cleanAndSignin(t);
    pins(t);
    await ownerSide(t);
  } finally {
    sweepTestProcesses(t);
    spawnSync('/bin/chmod', ['-R', 'u+rwx', t.root]);
    fs.rmSync(t.root, { recursive: true, force: true });
  }
  console.log('CT-6c passed');
}

main().catch(error => { console.error(error); process.exit(1); });
