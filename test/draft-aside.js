'use strict';
// A reviewed draft is committed without touching the checkout, and spar's git starts no program of the repo.
// Runs on macOS, Linux and Windows. Every program that git could start here (a canary) writes its name to one marks file.
const assert = require('assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const { test } = require('node:test');
for (const key of Object.keys(process.env)) if (/^(GIT_.*|XDG_CONFIG_HOME)$/i.test(key)) delete process.env[key];
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(__dirname, '.home-aside-')));
process.env.HOME = process.env.USERPROFILE = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const run = require('../lib/run');
const { gitSafe, checkRepoConfig } = run;

const slashes = file => file.split(path.sep).join('/');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args],
  { cwd, encoding: 'utf8', env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' } }).trim();
const blob = text => require('crypto').createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
const diff = '--- a/edit\n+++ b/edit\n@@ -1 +1 @@\n-before\n+after\n' +
  '--- a/delete\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n' +
  '--- /dev/null\n+++ b/src/new.txt\n@@ -0,0 +1 @@\n+new\n';
const expected = new Map([['edit', blob('after\n')], ['delete', null], ['src/new.txt', blob('new\n')]]);
const manifest = '{"scripts":{"test":"exit 0"}}\n', branch = 'spar/untested/test';
const base = { edit: 'before\n', delete: 'gone\n', keep: 'keep\n', 'package.json': manifest, '.gitattributes': '* filter=canary\n' };

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'spar-canary-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const [main, linked, marks, fsmonitor] = ['main', 'linked', 'marks', 'fsmonitor'].map(name => path.join(root, name));
  const hooks = path.join(main, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  git(main, 'init', '-q');
  git(main, 'config', 'core.autocrlf', 'false');
  for (const name of Object.keys(base)) fs.writeFileSync(path.join(main, name), base[name]);
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  git(main, 'worktree', 'add', '-q', '-b', 'linked', linked);
  const canary = (file, name, code) => fs.writeFileSync(file, `#!/bin/sh\necho "${name}" >> "${slashes(marks)}"\nexit ${code}\n`, { mode: 0o755 });
  for (const name of ['reference-transaction', 'post-index-change', 'pre-commit', 'post-commit', 'post-checkout']) canary(path.join(hooks, name), '${0##*/}', 0);
  canary(fsmonitor, 'fsmonitor', 1);
  git(main, 'config', 'core.hooksPath', slashes(hooks));
  git(main, 'config', 'core.fsmonitor', slashes(fsmonitor));
  for (const side of ['clean', 'smudge']) git(main, 'config', '--global', 'filter.canary.' + side, `echo filter >> '${slashes(marks)}'; cat`);
  return { root, main, linked, marks, fsmonitor };
}

// The staging folders, and every file but git's objects: both checkouts, the index, HEAD, refs, logs and marks. Plain git could rewrite the index.
function record(root) {
  const seen = new Map([['staging', fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('spar-aside-'))]]);
  for (const name of fs.readdirSync(root, { recursive: true })) {
    const file = path.join(root, name), stat = fs.statSync(file);
    if (stat.isFile() && !/[\\/]objects[\\/]/.test(name)) seen.set(slashes(name), [stat.mode, stat.mtimeMs, fs.readFileSync(file, 'latin1')]);
  }
  return seen;
}

// Commits the draft aside. local-code.js takes its git from run.js when it loads, so it is loaded anew each time.
async function aside(top, { guard = async () => {}, gitCall = run.gitWithoutFilters, ...change } = {}) {
  await checkRepoConfig(top);
  const id = require.resolve('../lib/local-code'), original = run.gitWithoutFilters;
  delete require.cache[id];
  run.gitWithoutFilters = gitCall;
  try {
    const draft = await require(id).snapshot(top, () => true, { context_tokens: 8192 }, '');
    return await draft.publishAside({ diff, files: [...expected.keys()], expected, ...change }, guard, 'spar: draft', branch);
  } finally { run.gitWithoutFilters = original; }
}
const failure = promise => promise.then(() => assert.fail('no error'), error => error);

test('the canaries work with plain git', t => {
  const { main, marks } = fixture(t);
  fs.writeFileSync(path.join(main, 'edit'), 'before\n');
  for (const args of ['status', 'add edit', 'update-ref refs/heads/control HEAD']) git(main, ...args.split(' '));
  const seen = fs.readFileSync(marks, 'utf8').split(/\r?\n/);
  for (const name of ['fsmonitor', 'filter', 'reference-transaction']) assert(seen.includes(name), name + ' did not run: ' + seen);
});

for (const where of ['main', 'linked']) test('a draft is committed aside in the checkout ' + where, async t => {
  const repo = fixture(t), top = repo[where];
  fs.writeFileSync(path.join(repo.root, 'other'), 'other\n');
  const other = git(top, 'hash-object', '-w', '--no-filters', path.join(repo.root, 'other'));
  // Without the real package.json, snapshot finds no test script.
  for (const text of [base.edit, manifest]) git(top, 'replace', blob(text), other);
  fs.writeFileSync(path.join(top, 'edit'), 'mine\n');
  fs.writeFileSync(path.join(top, 'keep'), 'staged\n');
  git(top, 'add', 'keep');
  fs.rmSync(repo.marks, { force: true });
  const before = record(repo.root);
  let checks = 0;
  const commit = await aside(top, { guard: async () => { checks++; await checkRepoConfig(top); } });
  const after = record(repo.root);
  assert(!after.has('marks'), 'a canary ran');
  assert.equal(after.get('main/.git/refs/heads/' + branch)?.[2], commit + '\n');
  for (const added of ['refs/heads/', 'logs/refs/heads/']) after.delete('main/.git/' + added + branch);
  assert.deepEqual(after, before);
  assert.equal(checks, 2);
  assert.equal(git(top, 'show', '-s', '--format=%P %B', commit), git(top, 'rev-parse', 'HEAD') + ' spar: draft');
  const tree = of => new Map(git(top, 'ls-tree', '-r', of).split('\n').map(line => line.split('\t').reverse())), wanted = tree('HEAD');
  wanted.set('edit', '100644 blob ' + blob('after\n')).set('src/new.txt', '100644 blob ' + blob('new\n')).delete('delete');
  assert.deepEqual(tree(commit), wanted);
});

let stops = 0;
for (const [why, message, change] of [
  ['other content than reviewed', /Staged content changed/, { expected: new Map(expected).set('edit', blob('other\n')) }],
  ['a file nobody reviewed', /Staged paths changed/, { files: ['edit'] }],
  ['a guard that stops the last step', /stop/, { guard: async () => { if (++stops === 2) throw new Error('stop'); } }],
  ['a branch that exists', /update-ref/],
]) test('nothing is left behind after ' + why, async t => {
  const { root, main, marks } = fixture(t);
  if (!change) git(main, 'branch', branch);
  fs.rmSync(marks, { force: true });
  const before = record(root), error = await failure(aside(main, change));
  assert.match(error.message, message);
  assert.deepEqual([error.published, error.noRetry], [undefined, true]);
  assert.deepEqual(record(root), before);
});

test('an error after git made the branch names the commit', async t => {
  const { main } = fixture(t), { gitWithoutFilters } = run;
  const error = await failure(aside(main, { async gitCall(args, ...rest) {
    const result = await gitWithoutFilters(args, ...rest);
    return args[0] === 'update-ref' ? { ...result, code: 1, err: 'broken pipe' } : result;
  } }));
  for (const text of [error.message, error.brief]) assert.match(text, /is on the branch spar\/untested\/test/);
  assert.doesNotMatch(error.brief, /broken pipe/);
  assert.equal(error.published, git(main, 'rev-parse', 'refs/heads/' + branch));
});

test('git gets an empty hooks folder of spar, or does not start', async t => {
  const { main } = fixture(t), dir = path.join(home, '.spar', 'empty-hooks');
  const hooksPath = () => gitSafe(['config', '--get', 'core.hooksPath'], main);
  const refused = async () => {
    const { code, err } = await hooksPath();
    assert.equal(code, 127);
    for (const text of [err, (await failure(checkRepoConfig(main))).message]) assert.match(text, /empty folder/);
  };
  assert.equal((await hooksPath()).out, dir);
  fs.writeFileSync(path.join(dir, 'reference-transaction'), '');
  await refused();
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync(fs.mkdtempSync(path.join(home, 'target-')), dir, 'junction');
  await refused();
  fs.unlinkSync(dir);
  // A folder that was accepted, and that another account can change from now on.
  assert.equal((await hooksPath()).out, dir);
  if (process.platform === 'win32') execFileSync('icacls', [dir, '/grant', '*S-1-1-0:(OI)(CI)M']);
  else fs.chmodSync(dir, 0o777);
  await refused();
  fs.rmdirSync(dir);
  t.after(() => fs.rmSync(path.join(home, '.git'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  git(home, 'init', '-q');
  await assert.rejects(checkRepoConfig(home), /outside this project/);
});

test('reading the status leaves the index alone', async t => {
  const { main } = fixture(t), index = path.join(main, '.git', 'index'), before = fs.readFileSync(index);
  fs.utimesSync(path.join(main, 'keep'), new Date('2001-01-01'), new Date('2001-01-01'));
  const { code, out } = await gitSafe(['status', '--porcelain'], main);
  assert.deepEqual([code, out], [0, '']);
  assert(fs.readFileSync(index).equals(before), 'the index changed');
});

test('the PATH of git holds only absolute folders', t => {
  for (const dir of run.agentEnv(false, fixture(t).main).PATH.split(path.delimiter)) assert.equal(path.resolve(dir), dir);
});

test('repo settings that can start a program are refused', async t => {
  const { main, marks, fsmonitor } = fixture(t), file = path.join(main, '.git', 'config'), before = fs.readFileSync(file);
  fs.rmSync(marks, { force: true });
  for (const key of ['include.path', 'filter.canary.clean', 'credential.helper', 'core.sshCommand', 'core.attributesFile', 'diff.external', 'gpg.program', 'alias.x']) {
    git(main, 'config', key, slashes(fsmonitor));
    await assert.rejects(checkRepoConfig(main), new RegExp(`git config sets ${key.replaceAll('.', '\\.')},`, 'i'));
    fs.writeFileSync(file, before);
  }
  assert(!fs.existsSync(marks), 'a canary ran');
});
