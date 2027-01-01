'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const blocked = [
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
  'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_CREDENTIAL_HELPER',
  'GCM_INTERACTIVE', 'VSCODE_GIT_ASKPASS_NODE', 'GIT_CREDENTIAL_HELPER_SELECTOR', 'OTHER_API_KEY', 'Mixed_Api_Key', 'AWS_PROFILE',
  'AWS_SECRET_ACCESS_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'NPM_TOKEN', 'Gh_ToKeN',
  'GIT_CONFIG_PARAMETERS',
];
const fixture = {
  ...Object.fromEntries(blocked.map(key => [key, 'fixture'])),
  FAKE_CHECK_ENV: '1', GIT_TERMINAL_PROMPT: '1', GIT_CONFIG_COUNT: '3',
  CLAUDE_CODE_OAUTH_TOKEN: 'fixture', CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'fixture', CODEX_ACCESS_TOKEN: 'fixture',
  GIT_CONFIG_KEY_1: 'http.https://example.invalid.extraHeader', GIT_CONFIG_VALUE_1: 'fixture',
  GIT_CONFIG_KEY_2: 'remote.origin.url', GIT_CONFIG_VALUE_2: 'fixture',
  GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: 'fixture',
  GIT_CONFIG_PARAMETERS: "'credential.helper=other'",
};

// The parent creates the launch log independently of FAKE_CHECK_ENV. A swallowed
// probe error or a dropped flag leaves a launch without a matching success.
function launched(argv) {
  const state = process.env.FAKE_STATE;
  const log = state && path.join(state, 'env-launches');
  if (log && fs.existsSync(log)) fs.appendFileSync(log, JSON.stringify(argv) + '\n');
  if (process.env.FAKE_CHECK_ENV) check(argv);
}

function check(argv, bin = argv?.[0]) {
  const names = new Set(blocked.map(key => key.toUpperCase()));
  assert.deepEqual(Object.keys(process.env).filter(key => names.has(key.toUpperCase())), []);
  assert.equal(process.env.GIT_TERMINAL_PROMPT, '0');
  assert.ok(process.env.GIT_CONFIG_COUNT === '1' && process.env.GIT_CONFIG_KEY_0 === 'credential.helper' &&
    process.env.GIT_CONFIG_VALUE_0 === '' && !('GIT_CONFIG_VALUE_1' in process.env));
  const { CLAUDE_PROFILE_VARS, CODEX_PROFILE_VARS } = require('../lib/run');
  for (const key of Object.keys(process.env)) {
    if (bin !== 'claude') assert.ok(!CLAUDE_PROFILE_VARS.includes(key.toUpperCase()));
    if (bin !== 'codex') assert.ok(!CODEX_PROFILE_VARS.includes(key.toUpperCase()));
  }
  const helper = execFileSync('git', ['config', 'credential.helper'], { encoding: 'utf8' });
  assert.match(helper, /^\r?\n$/);
  if (argv) fs.appendFileSync(path.join(process.env.FAKE_STATE, 'env-checked'), JSON.stringify(argv) + '\n');
}

function track(state) {
  for (const name of ['launches', 'checked']) fs.writeFileSync(path.join(state, 'env-' + name), '');
}

function verified(state, start = 0) {
  const read = name => fs.readFileSync(path.join(state, 'env-' + name), 'utf8').split('\n').filter(Boolean);
  const launches = read('launches');
  assert.ok(launches.length > start, 'expected a new fake launch');
  assert.deepEqual(read('checked').sort(), launches.slice().sort(), 'every launch must pass the environment check');
  return launches.map(line => JSON.parse(line));
}

function profiles() {
  const { spawnPlan, agentEnv, CLAUDE_PROFILE_VARS, CODEX_PROFILE_VARS } = require('../lib/run');
  for (const win of [false, true]) for (const lower of win ? [false, true] : [false]) {
    const spell = key => lower ? key.toLowerCase() : key;
    const source = Object.fromEntries([...CLAUDE_PROFILE_VARS, ...CODEX_PROFILE_VARS].map(key => [spell(key), 'fixture']));
    for (const bin of ['claude', 'codex', 'agy', 'grok', 'git', 'npm', 'unknown', undefined]) {
      for (const keep of [false, true]) {
        const env = agentEnv(keep, null, {}, false, { source, win });
        const plan = spawnPlan({ command: bin, prefix: [] }, [], { bin, env, win });
        const result = plan.options.env;
        if (bin === 'claude') assert.ok(result[spell('CLAUDE_CODE_OAUTH_TOKEN')] === 'fixture');
        if (bin === 'codex') assert.ok(result[spell('CODEX_ACCESS_TOKEN')] === 'fixture');
        for (const key of Object.keys(source)) {
          if (bin === 'claude' && CLAUDE_PROFILE_VARS.includes(key.toUpperCase())) continue;
          if (bin === 'codex' && CODEX_PROFILE_VARS.includes(key.toUpperCase())) continue;
          assert.ok(!Object.hasOwn(result, key), 'foreign sign-in variable');
        }
      }
    }
  }
}

// In 2b6aaa0b code strips shell credentials, named accounts isolate their profile,
// and connector runs, probes, remote runs and image review all use connector filtering.
const claudeOAuth = {
  chat: true, code: false, named: false, connector: false, probe: false, remote: false, image: false,
};

function claudeKeys(state) {
  const file = path.join(state, 'keys-claude');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
}

function checkClaude(state, route, start = 0) {
  const calls = claudeKeys(state).slice(start);
  assert.ok(calls.length > 0, route + ' must launch Claude');
  for (const names of calls) assert.equal(names.includes('CLAUDE_CODE_OAUTH_TOKEN'), claudeOAuth[route], route);
}

function probeClaude(run) {
  const home = fs.mkdtempSync(path.join(__dirname, '.home-probe-'));
  try {
    const result = run(['runs', 'probe', 'claude'], { env: { ...fixture, HOME: home, USERPROFILE: home } });
    // The fake answers but cannot complete the probe's control tasks.
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /Lockdown probe failed/, result.stderr);
    assert.equal(verified(result.state).filter(([bin, flag]) => bin === 'claude' && flag === '-p').length, 4);
    checkClaude(result.state, 'probe');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

async function claudeChatControl() {
  const { runCli } = require('../lib/run');
  const state = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'spar-chat-env-'));
  const env = { ...process.env, ...fixture, FAKE_STATE: state };
  const launch = { command: process.execPath, prefix: [path.join(__dirname, 'fakes', 'fake.js'), 'claude'] };
  try {
    const control = await runCli('claude', ['auth', 'status'], { env, launch });
    assert.equal(control.code, 0, control.stderr);
    checkClaude(state, 'chat');
  } finally { fs.rmSync(state, { recursive: true, force: true }); }
}

const sandboxProfile = '(version 1) (allow default)';
const printNames = ['-e', 'console.log(JSON.stringify(Object.keys(process.env)))'];

// Two allowed pairs put the empty reset at 2. Keep all three sensitive pairs above it.
const sandboxFixture = {
  ...fixture, GIT_CONFIG_COUNT: '6',
  GIT_CONFIG_KEY_0: 'init.defaultBranch', GIT_CONFIG_VALUE_0: 'main',
  GIT_CONFIG_KEY_1: 'core.longPaths', GIT_CONFIG_VALUE_1: 'true',
  GIT_CONFIG_KEY_2: 'core.hooksPath', GIT_CONFIG_VALUE_2: 'disabled',
  GIT_CONFIG_KEY_3: fixture.GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_3: fixture.GIT_CONFIG_VALUE_0,
  GIT_CONFIG_KEY_4: fixture.GIT_CONFIG_KEY_1, GIT_CONFIG_VALUE_4: fixture.GIT_CONFIG_VALUE_1,
  GIT_CONFIG_KEY_5: fixture.GIT_CONFIG_KEY_2, GIT_CONFIG_VALUE_5: fixture.GIT_CONFIG_VALUE_2,
};

function checkSandbox(result) {
  assert.equal(result.code, 0, result.stderr || result.error || 'sandbox-exec failed');
  const names = JSON.parse(result.stdout);
  assert.ok(names.includes('FAKE_CHECK_ENV'), 'expected the fixture in the sandbox child');
  // In 2b6aaa0b the raw Claude and Codex sign-ins reached the child on this path.
  const forbidden = [...blocked, 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'CODEX_ACCESS_TOKEN', 'GIT_CONFIG_KEY_3', 'GIT_CONFIG_VALUE_3', 'GIT_CONFIG_KEY_4', 'GIT_CONFIG_VALUE_4',
    'GIT_CONFIG_KEY_5', 'GIT_CONFIG_VALUE_5'];
  assert.deepEqual(names.filter(name => forbidden.includes(name)), []);
}

async function sandboxGemini() {
  const { runCli } = require('../lib/run');
  const launch = { command: process.execPath, prefix: [] };
  for (const guarded of [false, true]) {
    const child = runCli('agy', printNames, { env: { ...sandboxFixture }, launch, guarded, sandboxProfile });
    if (process.platform === 'darwin') checkSandbox(await child);
    else await assert.rejects(child, /only supported on macOS/);
  }
}

function gitValues() {
  const { playerEnv } = require('../lib/run');
  const secret = 'https://user:fixture-secret@example.invalid';
  for (const [key, valid, invalid] of [
    ['core.longpaths', ['true', 'FALSE', 'On', 'off', 'yes', 'NO', '0', '1'], ['2', 'yes ', '']],
    ['init.defaultBranch', ['release/v1+hotfix', 'release/v1.2', '+patch', '版本/α', 'a./b', 'a/-b',
      'x!#$%&()=,;]{}', 'a'.repeat(100), '😀'.repeat(100)], ['', 'a'.repeat(101), '@', 'a@b', 'x://host', '/a',
      'a\x01', 'a\x7f', 'a\n', 'a\tb', 'x.lock', '.hidden', 'a b', 'a@{1}', '-start',
      'a..b', 'a/.hidden', 'a.lock/b', 'a//b', 'end.', 'a/', 'a:b', 'a?', 'a\\b', 'a*', 'a[', 'a^', 'a~', 'HEAD']],
    // An empty safe.directory clears the list an earlier config file built, so it has to reach the player.
    ['safe.directory', ['*', '', '/my repo', 'C:\\repo'], ['relative', '/token=fixture-secret', 'x://host', '/a\nb', '/a\x7f', '/user:pass@host/repo', '/' + secret]],
  ]) {
    for (const value of [...valid, ...invalid, secret]) {
      const expected = valid.includes(value);
      if (key === 'init.defaultBranch') {
        const git = spawnSync('git', ['check-ref-format', '--branch', value]);
        if (git.error?.code !== 'ENOENT') {
          assert.ifError(git.error);
          const ordinary = !value.includes('@') && [...value].length <= 100;
          assert.equal(git.status === 0 && ordinary, expected, JSON.stringify(value));
        }
      }
      const env = playerEnv({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: value,
        GIT_CONFIG_KEY_1: 'init.defaultBranch', GIT_CONFIG_VALUE_1: 'main' }, undefined, true);
      const index = Number(expected);
      assert.ok(env.GIT_CONFIG_COUNT === String(index + 2) && env['GIT_CONFIG_VALUE_' + index] === 'main' &&
        env['GIT_CONFIG_KEY_' + (index + 1)] === 'credential.helper', key + ' ' + JSON.stringify(value));
      assert.ok(expected ? env.GIT_CONFIG_VALUE_0 === value : !Object.values(env).includes(secret), key);
    }
  }
}

function regressions() {
  gitValues();
  const { playerEnv } = require('../lib/run');
  const paths = { GIT_CONFIG_SYSTEM: 'system', GIT_CONFIG_GLOBAL: 'global', GIT_CONFIG_NOSYSTEM: '1' };
  const source = { ...fixture, ...paths, GIT_CONFIG_COUNT: '2147483646',
    GIT_CONFIG_KEY_3: 'core.hooksPath', GIT_CONFIG_VALUE_3: 'disabled',
    GIT_CONFIG_KEY_4: 'safe.directory', GIT_CONFIG_VALUE_4: '/repo',
    GIT_CONFIG_KEY_6: 'init.defaultBranch', GIT_CONFIG_VALUE_6: 'main',
    GIT_CONFIG_VALUE_7: 'orphan', GIT_CONFIG_KEY_8: 'safe.directory',
    GIT_CONFIG_KEY_9: 'Core.LongPaths', GIT_CONFIG_VALUE_9: 'true' };
  for (const win of [false, true]) {
    const input = win ? Object.fromEntries(Object.entries(source).map(([k, v]) => [k.toLowerCase(), v])) : source;
    const env = playerEnv(input, undefined, win);
    assert.ok(env.GIT_CONFIG_COUNT === '4', 'only safe Git pairs and the reset survive');
    assert.deepEqual(env, { [win ? 'fake_check_env' : 'FAKE_CHECK_ENV']: '1', GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '/repo',
      GIT_CONFIG_KEY_1: 'init.defaultBranch', GIT_CONFIG_VALUE_1: 'main',
      GIT_CONFIG_KEY_2: 'Core.LongPaths', GIT_CONFIG_VALUE_2: 'true',
      GIT_CONFIG_KEY_3: 'credential.helper', GIT_CONFIG_VALUE_3: '' });
    assert.deepEqual(playerEnv(env, undefined, win), env);
    for (const value of ['', '/dev/null', ...(win ? ['NuL', '\\\\.\\nul'] : [])]) {
      const files = { GIT_CONFIG_SYSTEM: value, GIT_CONFIG_GLOBAL: value };
      assert.deepEqual(playerEnv(files, undefined, win), { ...playerEnv({}), ...files });
    }
  }
  for (const count of ['-1', '1x', ' 1', '1.5', '9999999999999999999', '0']) {
    assert.deepEqual(playerEnv({ GIT_CONFIG_COUNT: count, GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '/' }), playerEnv({}));
  }
  profiles();
  restrictedStarts();
}

function restrictedStarts() {
  const { spawnPlan, agentEnv, playerEnv } = require('../lib/run');
  const source = { CLAUDE_CODE_OAUTH_TOKEN: 'claude', CODEX_ACCESS_TOKEN: 'codex',
    ANTHROPIC_API_KEY: 'key', ANTHROPIC_AUTH_TOKEN: 'key', OPENAI_API_KEY: 'key', CODEX_API_KEY: 'key' };
  const env = agentEnv(true, null, {}, false, { source });
  for (const bin of ['claude', 'codex', 'agy']) {
    const launch = { command: bin, prefix: [] };
    const plan = options => spawnPlan(launch, [], { bin, env, ...options }).options.env;
    assert.deepEqual(plan({ guarded: true }), playerEnv({}));
    if (process.platform === 'darwin') {
      const sandboxProfile = '(version 1)';
      const own = bin === 'claude' ? { CLAUDE_CODE_OAUTH_TOKEN: 'claude' } : bin === 'codex' ? { CODEX_ACCESS_TOKEN: 'codex' } : {};
      assert.deepEqual(plan({ sandboxProfile }), { ...playerEnv({}), ...own });
      assert.deepEqual(plan({ sandboxProfile, guarded: true }), playerEnv({}));
    }
  }
}

function directProbe() {
  execFileSync(process.execPath, ['-e', `
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    require('child_process').spawnSync = (file, args, { env }) => {
      require('node:assert/strict').equal(env.GH_TOKEN, undefined);
      require('node:assert/strict').ok(!('CLAUDE_CODE_OAUTH_TOKEN' in env) && !('CODEX_ACCESS_TOKEN' in env));
      require('node:assert/strict').ok(env.GIT_CONFIG_COUNT === '1' && env.GIT_CONFIG_VALUE_0 === '');
      require('node:assert/strict').equal(env.GIT_TERMINAL_PROMPT, '0');
      return { status: 0 };
    };
    const result = require('./lib/run').runUnderProfile('profile', 'node', ['probe.js'], { env: require('./test/player-env').fixture });
    require('node:assert/strict').equal(result.code, 0);
  `], { cwd: path.join(__dirname, '..') });
  const probe = () => require('../lib/run').runUnderProfile(sandboxProfile, process.execPath, printNames, { env: { ...sandboxFixture } });
  if (process.platform === 'darwin') checkSandbox(probe());
  else assert.throws(probe, /only supported on macOS/);
}

function inventory(transform = source => source) {
  const expected = new Map();
  const modules = new Set();
  function classify(file, calls, kind, reason, options) {
    modules.add('lib/' + file + '.js');
    for (const call of calls.split(' ')) {
      const key = 'lib/' + file + '.js ' + call;
      if (!expected.has(key)) expected.set(key, []);
      expected.get(key).push({ kind, reason, options });
    }
  }
  const other = (file, calls, reason) => classify(file, calls, 'non-player', reason);
  const player = (file, calls, reason, options) => classify(file, calls, 'player', reason, options);
  // spar's own code in its own process, which keeps the whole environment. Its options are pinned.
  const own = (file, calls, reason, options) => classify(file, calls, 'own', reason, options);
  other('active', 'spawnSync:shell', 'PowerShell registry checks');
  other('active', "spawnSync:'/usr/sbin/sysctl'", 'Mac boot session id, with fixed arguments');
  other('agents', "spawnSync:'/bin/ps'", 'process inspection');
  other('api-key-store', "spawnSync:'/usr/bin/security'", 'Keychain');
  player('connector-child', 'spawn:file', 'supervised CLI',
    "file, args, { ...launchOptions, env: require('./run').playerEnv(), stdio: 'inherit', shell: false })");
  other('connector-probe', 'spawn:process.execPath spawn:process.execPath spawn:process.execPath', 'Node probe workers and start checks');
  other('gemini-code-probe', "spawnSync:file spawnSync:'git'", 'generated script tests OS utilities and Git under the profile');
  player('hub/acp-gemini', 'spawn:plan.command', 'agy capture',
    "plan.command, plan.args, { ...plan.options, stdio: ['pipe', 'pipe', 'ignore'] })");
  other('grok-keychain', "spawnSync:sandbox.SECURITY spawnSync:'/usr/bin/sandbox-exec'", 'Grok keychain through security, each with a fixed minimal environment');
  other('grok-launch', "spawn:'/usr/bin/log' spawnSync:'/bin/ps'", "the kernel's log and the process list for the Grok probe, both with spar's own environment");
  other('grok-launch', "spawn:'/usr/bin/sandbox-exec' spawn:process.execPath", 'a denied shell to calibrate the log with an empty environment, and a Node control process with one marker variable');
  other('grok-probe', "spawnSync:'/usr/bin/sandbox-exec' spawn:command", 'throwaway keychain and escape checks with an explicit environment');
  other('grok-probe', 'spawnSync:file', 'inside the generated escape script');
  other('hub/autocapture', "run:'/bin/launchctl' run:system(file", 'system scheduler');
  player('hub/capture-gemini', 'spawnSync:process.execPath', 'ACP helper',
    "process.execPath, [helper], { input: JSON.stringify({ launch, known, exclude, callMs, overallMs }), env: playerEnv(geminiEnv()), cwd: os.homedir(), encoding: 'utf8', shell: false, windowsHide: true, timeout: overallMs + 10000, killSignal: 'SIGTERM', maxBuffer: 256 * 1024 * 1024 })");
  other('hub/image-tool', "execFile:'/usr/bin/sips'", 'image conversion');
  // It masks the values of this environment's secret variables in what it returns, and SPAR_PLAYER decides
  // whose chats it shows, so a narrower environment would show more (test/search-apart.js).
  own('hub/search-process', 'fork:__filename', 'search child',
    "__filename, [], { execPath: settings.execPath, execArgv: [...flags, '--no-warnings', ...settings.execArgv], stdio: ['ignore', 'ignore', job.bridge ? 'ignore' : 'inherit', 'ipc'], serialization: 'advanced', windowsHide: true })");
  other('hub/mcp-front', 'spawn:file', 'MCP worker');
  other('hub/run-access', 'spawn:command', 'permission dialog');
  other('hub/run-keep', 'fork:__filename', 'Node clean-up worker');
  other('hub/runs', "spawn:'/usr/bin/osascript'", 'AppleScript');
  other('hub/sync-download', 'spawnSync:file', 'file attributes');
  other('hub/sync-keystore', "spawnSync:file spawnSync:file spawnSync:'/usr/bin/security' spawnSync:'/usr/bin/fdesetup' spawnSync:path.join(root", 'OS keystore and disk encryption checks');
  other('hub/sync', 'spawnSync:process.execPath fork:__filename', 'Node sync workers');
  other('output-watch', 'spawn:python', 'Python watching stdout on Linux, with an empty environment');
  other('reset-time', "run:'/bin/date'", 'the clock of the computer, with an environment of two time settings');
  other('players', 'spawnSync:file', 'System32 ACL utilities with an explicit minimal environment');
  other('ct6c/owner', 'spawnSync:command', 'CT-6c launcher through sudo; env is a fixed PATH and the root launcher builds the player env from nothing');
  other('ct6c/owner', "spawnSync:'git' spawnSync:'git' spawnSync:'git' spawnSync:'git'", "git on spar's own checkout for the setup command");
  other('remote/front', 'spawn:file', 'remote worker');
  other('remote/funnel', 'exec:file exec:file', 'Tailscale');
  other('remote/tunnel', "exec:'cloudflared' spawn:'cloudflared' spawn:file", 'Cloudflare tunnel');
  other('run', "spawn:taskkill spawnSync:taskkill", 'Windows process cleanup');
  other('run', "spawnSync:'/bin/ps'", 'group and state of running processes, with fixed arguments');
  player('run', 'spawnSync:nodeOnPath', 'Node launcher check',
    "nodeOnPath, ['-p', 'process.execPath'], { cwd: '/', env: Object.assign(stripLoaders(playerEnv()), top && { PATH: codePath(top) }), encoding: 'utf8', timeout: 20000 })");
  player('run', "spawnSync:'/usr/bin/sandbox-exec'", 'direct Gemini probe',
    "'/usr/bin/sandbox-exec', ['-p', profile, command, ...args], { cwd, env: playerEnv(env), encoding: 'utf8', timeout: timeoutMs })");
  player('run', 'spawnSync:plan.command', 'version',
    "plan.command, plan.args, { ...plan.options, detached: false, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL' })");
  player('run', 'spawn:plan.command', 'sign-in, probes and turns',
    "plan.command, plan.args, plan.options)");
  other('run', 'spawnSync:exe spawn:exe', 'gitBin for global config and Git commands');
  other('turn-processes', "spawnSync:'/bin/ps' execFile:'/bin/ps'", 'process list and turn ID, with an environment of two settings');
  other('websync-status', "spawn:'/usr/bin/osascript' spawn:exe spawn:electron", 'desktop notifications and sync');
  other('windows-connector-job', 'spawn:command', 'PowerShell job guard');
  function visit(dir) {
    for (const item of fs.readdirSync(path.join(__dirname, '..', dir), { withFileTypes: true })) {
      const file = dir + '/' + item.name;
      if (item.isDirectory()) visit(file);
      else if (/\.[cm]?js$/.test(file)) {
        const source = transform(fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).replace(/promisify\(execFile\)/g, 'execFile');
        if (!source.includes('child_process')) continue;
        assert.ok(modules.has(file), 'unclassified process module ' + file);
        // Include promisified execFile and the injected spawnSync alias of autocapture and reset-time.
        const calls = /\b(spawn(?:Sync)?|execFile(?:Sync)?|execSync|fork|(?<!\.)exec|(?:cp|child|childProcess)\.exec|run)\s*\(\s*([^,\s)]+)/g;
        for (const match of source.matchAll(calls)) {
          const [, name, arg] = match;
          if (name === 'run' && !['lib/hub/autocapture.js', 'lib/reset-time.js'].includes(file)) continue;
          const key = file + ' ' + name + ':' + arg;
          const site = expected.get(key)?.shift();
          assert.ok(site?.reason, 'unclassified spawn ' + key);
          if (site.kind === 'own') {
            const args = source.slice(match.index + match[0].length - arg.length);
            assert.ok(args.replace(/\s+/g, ' ').startsWith(site.options), 'own process options for ' + site.reason);
          }
          if (site.kind === 'player') {
            const args = source.slice(match.index + match[0].length - arg.length);
            // Pin the complete options so a later env or spread cannot override the filter.
            assert.ok(args.replace(/\s+/g, ' ').startsWith(site.options), 'player options for ' + site.reason);
            if (arg === 'plan.command') {
              assert.match(site.options, /\bplan\.options\b/);
              const before = source.slice(0, match.index);
              const scope = before.slice(before.lastIndexOf('\nfunction '));
              assert.match(scope, /plan = spawnPlan\(/, site.reason);
              if (file === 'lib/run.js' && name === 'spawn') {
                assert.match(scope, /\.\.\.options \} = plan\.options;[\s\S]*options: \{ \.\.\.options, stdio:/);
              }
            } else {
              assert.match(site.options, /\benv: [^,]*\bplayerEnv\(/, site.reason);
            }
          }
        }
      }
    }
  }
  visit('lib');
  visit('bin');
  for (const [key, remaining] of expected) assert.equal(remaining.length, 0, 'missing spawn ' + key);
}

module.exports = { checkClaude, claudeKeys, probeClaude, claudeChatControl, sandboxGemini, launched, fixture, check, inventory, track, verified, regressions, directProbe };

if (require.main === module) {
  directProbe();
  sandboxGemini().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
