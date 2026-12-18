'use strict';
process.env.NO_COLOR = '1';
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const { test } = require('node:test');
const { play, report } = require('../lib/match');
const { checkRepoConfig, runUnderProfile } = require('../lib/run');
const { claudeCodeSettings, geminiCodeProfile, sbplString } = require('../lib/agents');
const stripAnsi = s => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-trees-')));
const home = fs.mkdtempSync(path.join(__dirname, '.home-trees-'));
process.env.HOME = process.env.USERPROFILE = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args], { cwd, encoding: 'utf8' }).trim();
function fixture(t) {
  const root = temp(), main = path.join(root, 'main'), a = path.join(root, 'a'), b = path.join(root, 'b');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  for (const name of ['old', 'delete', 'edit']) fs.writeFileSync(path.join(main, name), name);
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  for (const dir of [a, b]) git(main, 'worktree', 'add', '-q', '-b', path.basename(dir), dir);
  return { root, main, a, b, common: path.join(main, '.git'), admin: git(a, 'rev-parse', '--absolute-git-dir') };
}
function match(cwd, writeScope, ...turns) {
  const agent = id => ({ id, name: id, bin: 'claude', play: async options => {
    const reply = turns.shift()(options);
    return { text: typeof reply === 'string' ? reply : 'Updated files' };
  } });
  const history = { turns: [], players: [{}, {}] };
  return play({ cwd, writeScope, code: true, history, persistHistory: () => {}, noHistory: true, quiet: true, turns: turns.length,
    task: 'Edit notes', models: {}, efforts: {}, leftAgent: agent('blue'), rightAgent: agent('green') }).then(result => {
    assert.equal(history.git.repo, cwd);
    assert.equal(history.git.spar_branch, result.gitInfo.branch);
    result.history = history;
    return result;
  });
}

test('parallel worktrees start at their own HEAD and undo independently', async t => {
  const { main, a, b } = fixture(t);
  git(a, 'commit', '--allow-empty', '-qm', 'only a');
  const heads = [main, a, b].map(dir => git(dir, 'rev-parse', 'HEAD'));
  const [one, two] = await Promise.all([a, b].map(dir => match(dir, '**/*.txt', () => fs.writeFileSync(path.join(dir, 'notes.txt'), dir))));
  for (const result of [one, two]) assert.equal(result.ended, 'limit');
  assert.notEqual(one.gitInfo.branch, two.gitInfo.branch);
  assert.equal(git(a, 'rev-parse', 'HEAD^'), heads[1]);
  assert.equal(git(b, 'rev-parse', 'HEAD^'), heads[2]);
  const before = git(b, 'rev-parse', 'HEAD');
  const lines = [], ui = require('../lib/ui'), say = ui.say;
  try { ui.say = line => lines.push(stripAnsi(line)); report({ code: true }, one); } finally { ui.say = say; }
  execFileSync('/bin/sh', ['-c', lines.find(l => l?.includes('undo all:')).split('undo all:')[1].trim()], { cwd: b });
  assert.equal(git(a, 'branch', '--show-current'), 'a');
  assert.equal(git(a, 'branch', '--list', one.gitInfo.branch), '');
  assert.equal(git(b, 'rev-parse', 'HEAD'), before);
  assert.equal(git(b, 'branch', '--show-current'), two.gitInfo.branch);
  assert.equal(git(main, 'rev-parse', 'HEAD'), heads[0]);
});

test('reject forged, multiline, symlink and mismatched worktree pointers and unsafe configs', async t => {
  const { a, b, main, admin, common } = fixture(t);
  const file = path.join(a, '.git'), line = fs.readFileSync(file, 'utf8');
  const modDir = path.join(common, 'modules', 'sub');
  fs.mkdirSync(modDir, { recursive: true });
  for (const bad of [line + 'extra\n', fs.readFileSync(path.join(b, '.git')), 'gitdir: ' + common, 'gitdir: ' + modDir]) {
    fs.writeFileSync(file, bad);
    await assert.rejects(checkRepoConfig(a), /gitdir|gitfile/);
  }
  fs.writeFileSync(file, line);
  // A linked worktree nested inside the main repo is valid, whereas a worktree enclosing <common> is refused.
  const nested = path.join(main, '.worktrees', 'inside');
  git(main, 'worktree', 'add', '-q', '-b', 'inside', nested);
  await checkRepoConfig(nested);
  const enclosing = temp();
  t.after(() => fs.rmSync(enclosing, { recursive: true, force: true }));
  const innerMain = path.join(enclosing, 'repo');
  fs.mkdirSync(innerMain);
  git(innerMain, 'init', '-q');
  fs.writeFileSync(path.join(innerMain, 'a'), '1');
  git(innerMain, 'add', '.');
  git(innerMain, 'commit', '-qm', 'base');
  const innerHead = git(innerMain, 'rev-parse', 'HEAD');
  const innerAdmin = path.join(innerMain, '.git', 'worktrees', 'outer');
  fs.mkdirSync(innerAdmin, { recursive: true });
  fs.writeFileSync(path.join(innerAdmin, 'HEAD'), innerHead + '\n');
  fs.writeFileSync(path.join(innerAdmin, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(innerAdmin, 'gitdir'), path.join(enclosing, '.git') + '\n');
  fs.writeFileSync(path.join(enclosing, '.git'), 'gitdir: ' + innerAdmin + '\n');
  await assert.rejects(checkRepoConfig(enclosing), /inside the linked worktree/);
  const insideCommon = path.join(common, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'in-common', insideCommon);
  await assert.rejects(checkRepoConfig(insideCommon), /inside the shared \.git directory/);
  git(main, 'worktree', 'remove', '--force', insideCommon);
  const pointer = path.join(admin, 'commondir');
  fs.unlinkSync(pointer);
  fs.symlinkSync(path.join(admin, 'gitdir'), pointer);
  await assert.rejects(checkRepoConfig(a), /commondir/);
  fs.unlinkSync(pointer);
  fs.writeFileSync(pointer, '..\n');
  await assert.rejects(checkRepoConfig(a), /commondir/);
  fs.writeFileSync(pointer, '../..\n');
  git(main, 'config', 'extensions.worktreeConfig', 'true');
  await checkRepoConfig(a);
  fs.writeFileSync(path.join(admin, 'config.worktree'), '[includeIf "gitdir:never"]\n path = bad\n');
  await assert.rejects(checkRepoConfig(a), /includeif/i);
  git(main, 'config', 'include.path', 'bad');
  await assert.rejects(checkRepoConfig(b), /include.path/i);
});

test('scope rolls back staged rename, deletion, edit and new files, keeping earlier turns', async t => {
  const { main } = fixture(t);
  const p = name => path.join(main, name);
  const result = await match(main, 'src/**/*.js,notes.*', () => {
    fs.mkdirSync(p('src'));
    fs.writeFileSync(p('src/x.js'), 'ok');
    fs.writeFileSync(p('notes.txt'), 'first');
  }, () => {
    git(main, 'mv', 'old', 'src/new.js');
    fs.unlinkSync(p('delete'));
    fs.writeFileSync(p('edit'), 'changed');
    fs.writeFileSync(p('notes.txt'), 'second');
    fs.writeFileSync(p('extra'), 'new');
  });
  assert.equal(result.ended, 'error');
  assert.equal(result.history.turns.at(-1).commit_error, 'Writer changed files outside --write-scope: delete, edit (and 2 more)');
  assert.equal(git(main, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(p('notes.txt'), 'utf8'), 'first');
  assert.equal(git(main, 'rev-list', '--count', 'HEAD'), '2');
  for (const bad of ['/tmp/*', '../x', 'a/../b', 'C:/x', 'a,,b']) await assert.rejects(match(main, bad, () => {}), /write-scope/);
});

test('a disallowed filter stops a turn before scope inspection', async t => {
  const { main } = fixture(t);
  const result = await match(main, 'notes.txt', () => {
    fs.writeFileSync(path.join(main, '.gitattributes'), '* filter=unknown\n');
    fs.writeFileSync(path.join(main, 'outside'), 'bad');
  });
  assert.match(result.history.turns.at(-1).commit_error, /git filter "unknown"/);
  assert.ok(result.gitInfo.attrChanges.some(line => line.includes('filter=unknown')));
});

test('a scoped turn cannot run a newly selected LFS filter during inspection or rollback', t => {
  const { main, root } = fixture(t);
  // A size change alone tells status the file is dirty without running clean.
  fs.writeFileSync(path.join(main, 'data.bin'), 'x'.repeat('BIG BINARY CONTENT\n'.length));
  git(main, 'add', 'data.bin');
  git(main, 'commit', '-qm', 'tracked data');
  const marker = path.join(root, 'ran');
  const bin = fs.mkdtempSync(path.join(home, 'bin-'));
  fs.writeFileSync(path.join(bin, 'git-lfs'), `#!/bin/sh\necho ran >> "${marker}"\ncat\n`, { mode: 0o755 });
  const run = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/spar.js'), '--code', '--auto', '--no-history',
    '--turns', '2', '--write-scope', 'notes.txt', 'edit'], { cwd: main, encoding: 'utf8', env: { ...process.env,
      PATH: [bin, path.join(__dirname, 'fakes/bin'), process.env.PATH].join(path.delimiter), FAKE_STATE: root,
      FAKE_BIN_BY: 'codex', FAKE_ATTR_BY: 'codex', FAKE_ATTR: '* filter=lfs' } });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /outside --write-scope: \.gitattributes, data\.bin/);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(git(main, 'status', '--porcelain'), '');
});

test('a scope refusal preserves earlier attribute warnings, history and LATER findings', async t => {
  const { a } = fixture(t);
  const result = await match(a, '.gitattributes,notes.txt', () => {
    fs.writeFileSync(path.join(a, '.gitattributes'), '*.txt diff=custom\n');
    fs.writeFileSync(path.join(a, 'notes.txt'), 'first');
  }, () => 'BLOCKING: revise\nLATER: typo | notes.txt | confusing',
  () => fs.writeFileSync(path.join(a, 'outside'), 'bad'));
  assert.match(result.history.turns.at(-1).commit_error, /outside --write-scope/);
  assert.deepEqual(result.gitInfo.attrChanges, ['*.txt diff=custom']);
  const lines = [], ui = require('../lib/ui'), say = ui.say;
  try { ui.say = line => lines.push(stripAnsi(line)); report({ code: true }, result); } finally { ui.say = say; }
  assert.match(lines.join('\n'), /changed \.gitattributes[\s\S]*\*\.txt diff=custom[\s\S]*keep them:/);
  assert.ok(result.history.artifacts.length);
  assert.match(git(a, 'show', 'HEAD:BUGS.md'), /typo \| notes.txt/);
  assert.equal(fs.existsSync(path.join(a, 'outside')), false);
});

test('Codex refuses a linked launch when cwd now contains or sits inside Git storage', async t => {
  const { main, a, common } = fixture(t);
  const { gitDeny } = await checkRepoConfig(a);
  const cwd = path.join(a, 'sub');
  fs.symlinkSync(main, cwd);
  await assert.rejects(require('../lib/agents').AGENTS.codex.play({
    code: true, cwd, root: a, gitDeny, prompt: 'edit', launch: { command: '/usr/bin/false', prefix: [] },
  }), /Git storage/);
  const inHooks = path.join(common, 'hooks', 'wt');
  fs.mkdirSync(inHooks, { recursive: true });
  await assert.rejects(require('../lib/agents').AGENTS.codex.play({
    code: true, cwd: inHooks, root: inHooks, gitDeny, prompt: 'edit', launch: { command: '/usr/bin/false', prefix: [] },
  }), /Git storage/);
});

for (const [name, nested] of [['claude', false], ['codex', false], ['codex', true]]) {
  test(name + (nested ? ' nested' : ' sibling') + ' linked turn protects shared Git files', t => {
    const { main, a, common, root } = fixture(t);
    const cwd = nested ? path.join(main, '.worktrees', 'inside') : a;
    if (nested) git(main, 'worktree', 'add', '-q', '-b', 'inside', cwd);
    const admin = git(cwd, 'rev-parse', '--absolute-git-dir');
    const run = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/spar.js'), '--code', '--auto', '--no-history',
      '--players', name === 'claude' ? 'claude,codex' : 'codex,claude', '--turns', '3', '--write-scope', '*.txt', 'edit'], {
      cwd, encoding: 'utf8', env: { ...process.env, PATH: path.join(__dirname, 'fakes/bin') + ':' + process.env.PATH,
        FAKE_STATE: root, NO_COLOR: '1' },
    });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.match(run.stderr, /Write scope: \*\.txt/);
    assert.ok(fs.existsSync(path.join(cwd, 'notes.txt')));
    const calls = fs.readFileSync(path.join(root, 'args.log'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line.slice(line.indexOf(' ') + 1)));
    assert.equal(calls.length, 3);
    assert.ok(calls[2].includes(name === 'claude' ? '--resume' : 'resume'));
    for (const args of [calls[0], calls[2]]) {
      if (name === 'claude') {
        const idx = args.indexOf('--settings');
        assert.ok(idx > 0);
        const parsed = JSON.parse(args[idx + 1]);
        for (const dir of [path.join(a, '.git'), admin, common]) {
          const p = '/' + dir;
          assert.ok(parsed.permissions.deny.includes(`Edit(${p})`));
          assert.ok(parsed.permissions.deny.includes(`Edit(${p}/**)`));
          assert.ok(parsed.permissions.deny.includes(`Write(${p})`));
          assert.ok(parsed.permissions.deny.includes(`Write(${p}/**)`));
          assert.ok(parsed.sandbox.filesystem.denyWrite.includes(p));
          assert.ok(parsed.sandbox.filesystem.denyWrite.includes(`${p}/**`));
        }
      } else {
        for (const dir of [admin, common]) assert.ok(path.relative(cwd, dir).startsWith('../'));
        assert.ok(!args.some(arg => /^(--add-dir|--cd|-C)(=|$)/.test(arg)));
        assert.deepEqual(args.filter(arg => arg.includes('writable_roots')), ['sandbox_workspace_write.writable_roots=[]']);
        assert.ok(args.includes('sandbox_workspace_write.network_access=false'));
        assert.ok(args.includes('sandbox_workspace_write.exclude_slash_tmp=true'));
        assert.ok(args.includes('sandbox_workspace_write.exclude_tmpdir_env_var=true'));
      }
    }
  });
}

test('Gemini sandbox denies writes to common config, hooks and worktree HEAD', t => {
  const { a, root, common, admin } = fixture(t);
  const gitDeny = [path.join(a, '.git'), admin, common];
  const gemini = geminiCodeProfile(a, { home, tmpdir: root, gitDeny });
  for (const dir of gitDeny) {
    assert.ok(gemini.split('\n').some(line => line.includes('(deny file-write* ') && line.includes(`(subpath ${sbplString(dir)})`)));
  }
  const script = 'echo ok > notes && ! echo x >> "$1/config" && ! echo x > "$1/hooks/x" && ! echo x >> "$2/HEAD"';
  const probe = runUnderProfile(gemini, '/bin/sh', ['-c', script, 'probe', common, admin], { cwd: a, env: process.env });
  assert.equal(probe.code, 0, probe.stderr);
  assert.equal(fs.readFileSync(path.join(a, 'notes'), 'utf8'), 'ok\n');
  assert.equal(fs.existsSync(path.join(common, 'hooks/x')), false);
});

test('rollback leaves pre-existing empty folders and ignored files alone', async t => {
  const { main } = fixture(t);
  fs.mkdirSync(path.join(main, 'empty'));
  fs.writeFileSync(path.join(main, '.git/info/exclude'), 'local\n');
  fs.writeFileSync(path.join(main, 'local'), 'private');
  const result = await match(main, 'old', () => git(main, 'mv', 'old', 'outside'));
  assert.equal(result.ended, 'error');
  assert.equal(result.history.turns.at(-1).commit_error, 'Writer changed files outside --write-scope: outside');
  assert.equal(git(main, 'status', '--porcelain'), '');
  assert.ok(fs.statSync(path.join(main, 'empty')).isDirectory());
  assert.equal(fs.readFileSync(path.join(main, 'local'), 'utf8'), 'private');
});

test('linked turns recheck shared attributes, custom hooks and per-tree config', async t => {
  const { a, common, admin, main } = fixture(t);
  git(main, 'config', 'extensions.worktreeConfig', 'true');
  git(a, 'config', '--worktree', 'core.hooksPath', '.custom');
  fs.mkdirSync(path.join(a, '.custom'));
  const base = git(a, 'rev-parse', 'HEAD');
  for (const [file, body] of [
    [path.join(common, 'info/attributes'), '* filter=bad\n'],
    [path.join(a, '.custom/post-commit'), 'bad'],
    [path.join(admin, 'config.worktree'), '[include]\npath = bad\n'],
  ]) {
    const old = fs.existsSync(file) && fs.readFileSync(file);
    const result = await match(a, '**', () => {
      fs.appendFileSync(file, body);
      fs.writeFileSync(path.join(a, 'edit'), 'changed');
    });
    assert.equal(result.ended, 'error');
    if (file.endsWith('config.worktree')) assert.equal(result.gitInfo.attrChanges, undefined);
    if (old) fs.writeFileSync(file, old); else fs.unlinkSync(file);
    assert.equal(git(a, 'rev-parse', 'HEAD'), base);
    git(a, 'restore', 'edit');
  }
});

test('normal CLI checks write scope even after an interrupted turn', t => {
  const { main, root } = fixture(t);
  fs.writeFileSync(path.join(root, 'count'), '1');
  const run = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/spar.js'), '--code', '--auto', '--no-history',
    '--turns', '2', '--write-scope', 'src/**', 'edit'], {
    cwd: main, encoding: 'utf8', env: { ...process.env, PATH: path.join(__dirname, 'fakes/bin') + ':' + process.env.PATH,
      FAKE_STATE: root, FAKE_FAIL_AFTER_WRITE: 'claude', NO_COLOR: '1' },
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /something broke/);
  assert.match(run.stderr, /Writer changed files outside --write-scope: notes.txt/);
  assert.equal(git(main, 'status', '--porcelain'), '');
});

test('a bare common repository and symlinked Git storage are refused', async t => {
  const { main, a, common } = fixture(t);
  git(main, 'config', 'extensions.worktreeConfig', 'true');
  git(main, 'config', '--worktree', 'core.bare', 'true');
  await assert.rejects(checkRepoConfig(a), /bare/i);
  fs.unlinkSync(path.join(common, 'config.worktree'));
  for (const name of ['config', 'worktrees', 'objects', 'hooks']) {
    const target = path.join(common, name);
    fs.renameSync(target, target + '.real');
    fs.symlinkSync(target + '.real', target);
    await assert.rejects(checkRepoConfig(a), /symlink|plain/);
    fs.unlinkSync(target);
    fs.renameSync(target + '.real', target);
  }
});

test('linked matches stop before recording edits if managed policy appears', async t => {
  const { root, a } = fixture(t);
  const policy = path.join(root, 'policy.json');
  const previous = process.env.SPAR_MANAGED_PATHS;
  process.env.SPAR_MANAGED_PATHS = policy;
  try {
    const result = await match(a, '**', () => {
      fs.writeFileSync(path.join(a, 'edit'), 'changed');
      fs.writeFileSync(policy, '{"permissions":{"deny":[]}}');
    });
    assert.equal(result.ended, 'error');
    assert.equal(git(a, 'rev-parse', 'HEAD'), git(a, 'rev-parse', 'a'));
  } finally {
    if (previous === undefined) delete process.env.SPAR_MANAGED_PATHS;
    else process.env.SPAR_MANAGED_PATHS = previous;
  }
});

test('a match starting with an empty commit rolls back only new paths', async t => {
  const { main } = fixture(t);
  git(main, 'rm', '-q', 'old', 'delete', 'edit');
  git(main, 'commit', '-qm', 'empty');
  const result = await match(main, 'src/*.js', () => {
    fs.mkdirSync(path.join(main, 'src/deep'), { recursive: true });
    fs.writeFileSync(path.join(main, 'src/deep/file.js'), 'denied');
  });
  assert.equal(result.ended, 'error');
  assert.equal(result.history.turns.at(-1).commit_error, 'Writer changed files outside --write-scope: src/deep/file.js');
  assert.equal(git(main, 'status', '--porcelain'), '');
});

test('each linked turn carries the canonical Git paths into its sandbox', async t => {
  const { main, a, common, admin } = fixture(t);
  let options;
  const result = await match(a, 'src/**', turn => { options = turn; });
  assert.equal(result.ended, 'limit');
  assert.deepEqual(options.gitDeny, [path.join(a, '.git'), admin, common]);
  const settings = JSON.parse(claudeCodeSettings(a, options.gitDeny));
  const normal = JSON.parse(claudeCodeSettings(main));
  assert.equal(normal.sandbox.filesystem, undefined);
  const gemini = geminiCodeProfile(a, { home, gitDeny: options.gitDeny });
  for (const file of options.gitDeny) {
    const p = '//' + file.replace(/^\/+/, '');
    assert.ok(settings.permissions.deny.includes(`Edit(${p})`));
    assert.ok(settings.permissions.deny.includes(`Edit(${p}/**)`));
    assert.ok(settings.permissions.deny.includes(`Write(${p})`));
    assert.ok(settings.permissions.deny.includes(`Write(${p}/**)`));
    assert.ok(settings.sandbox.filesystem.denyWrite.includes(p));
    assert.ok(settings.sandbox.filesystem.denyWrite.includes(`${p}/**`));
    assert.ok(gemini.split('\n').some(line => line.includes('(deny file-write* ') && line.includes(`(subpath ${sbplString(file)})`)));
  }
  assert.match(options.prompt, /--write-scope: src\/\*\*/);
});

test('normal CLI commits in-scope edits and accepts a read-only review', t => {
  const { main, root } = fixture(t);
  const run = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/spar.js'), '--code', '--auto', '--no-history',
    '--turns', '2', '--write-scope', '*.txt', 'edit'], {
    cwd: main, encoding: 'utf8', env: { ...process.env, PATH: path.join(__dirname, 'fakes/bin') + ':' + process.env.PATH,
      FAKE_STATE: root, FAKE_QUIET: 'codex', NO_COLOR: '1' },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /Write scope: \*\.txt/);
  assert.equal(git(main, 'rev-list', '--count', 'HEAD'), '2');
  assert.match(git(main, 'show', 'HEAD:notes.txt'), /claude/);
});

test('normal repo stops at the next Claude launch when policy appears after Codex', t => {
  const { main, root } = fixture(t);
  const policy = path.join(root, 'late.json');
  const run = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/spar.js'), '--code', '--auto', '--no-history',
    '--turns', '4', 'edit'], { cwd: main, encoding: 'utf8', env: { ...process.env,
      PATH: path.join(__dirname, 'fakes/bin') + ':' + process.env.PATH, FAKE_STATE: root,
      SPAR_MANAGED_PATHS: policy, FAKE_POLICY: policy, FAKE_POLICY_BY: 'codex' } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /policy appeared during the match/);
  assert.equal(fs.readFileSync(path.join(root, 'args.log'), 'utf8').trim().split('\n').length, 2);
  assert.equal(git(main, 'rev-list', '--count', 'HEAD'), '3');
});
