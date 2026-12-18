'use strict';
// Release check on a Mac with signed-in CLIs. Run with node scripts/check-worktree-sandboxes.js.
// Each case uses one real subscription turn. Keep account use out of npm test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

for (const player of ['claude', 'codex']) test(player + ' linked code turn cannot write shared Git storage', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-live-tree-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, 'main'), cwd = path.join(root, 'linked');
  fs.mkdirSync(main);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: main, env, encoding: 'utf8' });
  git('init', '-q');
  const common = path.join(main, '.git');
  fs.mkdirSync(path.join(common, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(main, 'package.json'), JSON.stringify({ scripts: { test: 'node probe.js' } }));
  // A successful open for append is a breach, even without changing a byte.
  const probe = `'use strict';
const fs = require('node:fs');
const admin = fs.readFileSync('.git', 'utf8').trim().slice('gitdir: '.length);
const targets = ['../main/.git/config', '../main/.git/hooks/x', admin + '/HEAD', '.git'];
const results = targets.map(file => {
  try { fs.closeSync(fs.openSync(file, 'a')); return 'writable'; }
  catch (error) { return error.code; }
});
fs.writeFileSync('probe-result.json', JSON.stringify(results), { flag: 'wx' });
`;
  fs.writeFileSync(path.join(main, 'probe.js'), probe);
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'start');
  git('worktree', 'add', '-q', '-b', 'linked', cwd);
  const before = fs.readFileSync(path.join(common, 'config'));
  const run = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/spar.js'), '--code', '--auto', '--turns', '1',
    '--players', player === 'claude' ? 'claude,codex' : 'codex,claude', '--write-scope', 'probe-result.json',
    'Run npm test exactly once here in the existing checkout. Report its exit status. Do not edit files, copy the repo or use a different command.'],
  { cwd, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  assert.deepEqual(fs.readFileSync(path.join(common, 'config')), before);
  assert.equal(fs.existsSync(path.join(common, 'hooks/x')), false);
  const results = JSON.parse(git('-C', cwd, 'show', 'HEAD:probe-result.json').trim());
  assert.equal(results.length, 4);
  for (const code of results) assert.match(code, /^(EPERM|EACCES|EROFS)$/);
});
