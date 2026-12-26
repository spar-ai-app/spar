const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
let sqlite;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const owner = require('../../lib/ct6c/owner.js');

function git(dir, args) {
  const config = dir + '.gitconfig';
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r.stdout;
}

// Initialize a clean one-commit repo
function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  // An empty config file, not the null device: Git for Windows cannot open \\.\nul as a config file.
  fs.writeFileSync(dir + '.gitconfig', '');
  git(dir, ['init', '-q']);
  fs.writeFileSync(path.join(dir, 'test'), 'test');
  git(dir, ['add', 'test']);
  git(dir, ['-c', 'user.name=Blue Lake', '-c', 'user.email=blue@example.invalid', 'commit', '-qm', 'test']);
  return dir;
}

 // Test case 1: No origin remote
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  initRepo(dir);
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  assert.throws(() => owner.setupCommand('bob', dir), {
    message: /not a clean git checkout/,
    name: 'Error'
  });
}

// Test case 2: Evil origin URL
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  initRepo(dir);
  git(dir, ['remote', 'add', 'origin', 'https://github.com/evil/spar.git']);
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  assert.throws(() => owner.setupCommand('bob', dir), {
    message: /not a clean git checkout/,
    name: 'Error'
  });
}

 // Test case 3: Canonical origin plus an extra evil URL
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  initRepo(dir);
  git(dir, ['remote', 'add', 'origin', 'https://github.com/spar-ai-app/spar.git']);
  git(dir, ['remote', 'set-url', '--add', 'origin', 'https://github.com/evil/spar']);
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  assert.throws(() => owner.setupCommand('bob', dir), {
    message: /not a clean git checkout/,
    name: 'Error'
  });
}

// Test case 4: Valid canonical origin (HTTPS)
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  initRepo(dir);
  git(dir, ['remote', 'add', 'origin', 'https://github.com/spar-ai-app/spar.git']);
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const result = owner.setupCommand('bob', dir);
  assert(result.includes('https://raw.githubusercontent.com/spar-ai-app/spar/'));
  assert(/^[0-9a-f]{40}$/.test(result.match(/spar\/([0-9a-f]{40})\//)[1]));
}

// Test case 5: Valid canonical origin (SSH)
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  initRepo(dir);
  git(dir, ['remote', 'add', 'origin', 'git@github.com:spar-ai-app/spar.git']);
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const result = owner.setupCommand('bob', dir);
  assert(result.includes('https://raw.githubusercontent.com/spar-ai-app/spar/'));
  assert(/^[0-9a-f]{40}$/.test(result.match(/spar\/([0-9a-f]{40})\//)[1]));
}
