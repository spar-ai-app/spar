'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const blocked = [
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
  'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_CREDENTIAL_HELPER',
  'GCM_INTERACTIVE', 'VSCODE_GIT_ASKPASS_NODE', 'GIT_CREDENTIAL_HELPER_SELECTOR', 'OTHER_API_KEY', 'Mixed_Api_Key', 'AWS_PROFILE',
  'AWS_SECRET_ACCESS_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'NPM_TOKEN', 'Gh_ToKeN',
  'GIT_CONFIG_PARAMETERS',
];
const fixture = {
  ...Object.fromEntries(blocked.map(key => [key, 'fixture'])),
  FAKE_CHECK_ENV: '1', GIT_TERMINAL_PROMPT: '1', GIT_CONFIG_COUNT: '1',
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

function check(argv) {
  const names = new Set(blocked.map(key => key.toUpperCase()));
  assert.deepEqual(Object.keys(process.env).filter(key => names.has(key.toUpperCase())), []);
  assert.equal(process.env.GIT_TERMINAL_PROMPT, '0');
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

function regressions() {
  const { playerEnv } = require('../lib/run');
  const paths = { GIT_CONFIG_SYSTEM: 'system', GIT_CONFIG_GLOBAL: 'global', GIT_CONFIG_NOSYSTEM: '1' };
  const env = playerEnv({ ...fixture, ...paths, GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: 'disabled' });
  assert.deepEqual(env, { ...paths, FAKE_CHECK_ENV: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: 'fixture',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: 'disabled',
    GIT_CONFIG_KEY_2: 'credential.helper', GIT_CONFIG_VALUE_2: '' });
  for (const count of ['-1', '1x', ' 1', '1.5', '9999999999999999999']) {
    assert.deepEqual(playerEnv({ GIT_CONFIG_COUNT: count }), playerEnv({}));
  }
}

function directProbe() {
  execFileSync(process.execPath, ['-e', `
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    require('child_process').spawnSync = (file, args, { env }) => {
      require('node:assert/strict').equal(env.GH_TOKEN, undefined);
      require('node:assert/strict').equal(env.GIT_TERMINAL_PROMPT, '0');
      return { status: 0 };
    };
    const result = require('./lib/run').runUnderProfile('profile', 'node', ['probe.js'], { env: { GH_TOKEN: 'fixture' } });
    require('node:assert/strict').equal(result.code, 0);
  `], { cwd: path.join(__dirname, '..') });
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
  other('active', 'spawnSync:shell', 'PowerShell registry checks');
  other('agents', "spawnSync:'/bin/ps'", 'process inspection');
  other('api-key-store', "spawnSync:'/usr/bin/security'", 'Keychain');
  player('connector-child', 'spawn:file', 'supervised CLI',
    "file, args, { ...launchOptions, env: require('./run').playerEnv(), stdio: 'inherit', shell: false })");
  other('connector-probe', 'spawn:process.execPath', 'Node probe worker');
  other('gemini-code-probe', "spawnSync:file spawnSync:'git'", 'generated script tests OS utilities and Git under the profile');
  player('hub/acp-gemini', 'spawn:plan.command', 'agy capture',
    "plan.command, plan.args, { ...plan.options, stdio: ['pipe', 'pipe', 'ignore'] })");
  other('hub/autocapture', "run:'/bin/launchctl' run:system(file", 'system scheduler');
  player('hub/capture-gemini', 'spawnSync:process.execPath', 'ACP helper',
    "process.execPath, [helper], { input: JSON.stringify({ launch, known, exclude, callMs, overallMs }), env: playerEnv(geminiEnv()), cwd: os.homedir(), encoding: 'utf8', shell: false, windowsHide: true, timeout: overallMs + 10000, killSignal: 'SIGTERM', maxBuffer: 256 * 1024 * 1024 })");
  other('hub/image-tool', "execFile:'/usr/bin/sips'", 'image conversion');
  other('hub/mcp-front', 'spawn:file', 'MCP worker');
  other('hub/run-access', 'spawn:command', 'permission dialog');
  other('hub/runs', "spawn:'/usr/bin/osascript'", 'AppleScript');
  other('hub/sync-download', 'spawnSync:file', 'file attributes');
  other('hub/sync-keystore', "spawnSync:file spawnSync:file spawnSync:'/usr/bin/security' spawnSync:'/usr/bin/fdesetup' spawnSync:path.join(root", 'OS keystore and disk encryption checks');
  other('hub/sync', 'spawnSync:process.execPath fork:__filename', 'Node sync workers');
  other('players', 'spawnSync:file', 'System32 ACL utilities with an explicit minimal environment');
  other('ct6c/owner', 'spawnSync:command', 'CT-6c launcher through sudo; env is a fixed PATH and the root launcher builds the player env from nothing');
  other('ct6c/owner', "spawnSync:'git' spawnSync:'git' spawnSync:'git'", "git on spar's own checkout for the setup command");
  other('remote/front', 'spawn:file', 'remote worker');
  other('remote/funnel', 'exec:file exec:file', 'Tailscale');
  other('remote/tunnel', "exec:'cloudflared' spawn:'cloudflared' spawn:file", 'Cloudflare tunnel');
  other('run', "spawn:'taskkill' spawnSync:'taskkill'", 'Windows process cleanup');
  player('run', 'spawnSync:nodeOnPath', 'Node launcher check',
    "nodeOnPath, ['-p', 'process.execPath'], { cwd: '/', env: stripLoaders(playerEnv()), encoding: 'utf8', timeout: 20000 })");
  player('run', "spawnSync:'/usr/bin/sandbox-exec'", 'direct Gemini probe',
    "'/usr/bin/sandbox-exec', ['-p', profile, command, ...args], { cwd, env: playerEnv(env), encoding: 'utf8', timeout: timeoutMs })");
  player('run', 'spawnSync:plan.command', 'version',
    "plan.command, plan.args, { ...plan.options, detached: false, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL' })");
  player('run', 'spawn:plan.command', 'sign-in, probes and turns',
    "plan.command, plan.args, plan.options)");
  other('run', 'spawnSync:exe spawn:exe', 'gitBin for global config and Git commands');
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
        // Include promisified execFile and autocapture's injected spawnSync alias.
        const calls = /\b(spawn(?:Sync)?|execFile(?:Sync)?|execSync|fork|(?<!\.)exec|(?:cp|child|childProcess)\.exec|run)\s*\(\s*([^,\s)]+)/g;
        for (const match of source.matchAll(calls)) {
          const [, name, arg] = match;
          if (name === 'run' && file !== 'lib/hub/autocapture.js') continue;
          const key = file + ' ' + name + ':' + arg;
          const site = expected.get(key)?.shift();
          assert.ok(site?.reason, 'unclassified spawn ' + key);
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

module.exports = { launched, fixture, check, inventory, track, verified, regressions, directProbe };
