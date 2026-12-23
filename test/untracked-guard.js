'use strict';
process.env.NO_COLOR = '1';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const home = fs.realpathSync(fs.mkdtempSync(path.join(__dirname, '.home-guard-')));
process.env.HOME = process.env.USERPROFILE = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const { play } = require('../lib/match');
const ui = require('../lib/ui');
const strip = text => String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (dir, name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
const skip = !['darwin'].includes(process.platform) && 'code matches run on macOS';

function project(t, files, ignored) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-guard-'))), main = path.join(root, 'main');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  for (const [name, text] of Object.entries({ edit: 'edit', ...files })) put(main, name, text);
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  for (const [name, text] of Object.entries(ignored ?? {})) put(main, name, text);
  return { root, main };
}

const start = 'spar committed nothing from this turn: it would add 1 file that was in your folder, but not in Git, before the match';

async function match(cwd, turn, options = {}) {
  const lines = [], say = ui.say, history = { turns: [], players: [{}, {}] };
  const agent = (id, play) => ({ id, name: id, bin: 'claude', play });
  ui.say = (line = '') => lines.push(strip(line));
  try {
    const result = await play({ cwd, code: true, history, persistHistory: () => {}, noHistory: true, quiet: true, turns: 2, task: 'Edit', models: {}, efforts: {},
      leftAgent: agent('blue', async () => { turn(cwd); return { text: 'Updated files' }; }), rightAgent: agent('green', async () => ({ text: 'Ready' })), ...options });
    return { result, history, output: lines.join('\n') };
  } finally { ui.say = say; }
}

const secret = 'made-up private text';
const cases = {
  'a changed .gitignore': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'secret.env', turn: dir => put(dir, '.gitignore', '') },
  'a deleted .gitignore': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'secret.env', turn: dir => fs.unlinkSync(path.join(dir, '.gitignore')) },
  'a nested .gitignore': { files: { 'app/.gitignore': 'secret.env\n' }, ignored: { 'app/secret.env': secret }, named: 'app/secret.env', turn: dir => put(dir, 'app/.gitignore', '') },
  'a new exception in a nested .gitignore': { files: { '.gitignore': '*.env\n' }, ignored: { 'app/secret.env': secret }, named: 'app/secret.env', turn: dir => put(dir, 'app/.gitignore', '!secret.env\n') },
  '.git/info/exclude': { files: {}, exclude: 'secret.env\n', ignored: { 'secret.env': secret }, named: 'secret.env', turn: dir => fs.writeFileSync(path.join(git(dir, 'rev-parse', '--absolute-git-dir'), 'info/exclude'), '') },
  'a folder rule': { files: { '.gitignore': 'private/\n' }, ignored: { 'private/deep/note.txt': secret }, named: 'private/deep/note.txt', turn: dir => put(dir, '.gitignore', '') },
  'an ignored file that is renamed': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'config.txt (from secret.env)', at: 'config.txt', turn: dir => fs.renameSync(path.join(dir, 'secret.env'), path.join(dir, 'config.txt')) },
  'an ignored file that is renamed and edited': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'config.txt (from secret.env)', at: 'config.txt', turn: dir => { fs.renameSync(path.join(dir, 'secret.env'), path.join(dir, 'config.txt')); fs.appendFileSync(path.join(dir, 'config.txt'), ' and more'); } },
  'an ignored file that is copied': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'config.txt (from secret.env)', turn: dir => fs.copyFileSync(path.join(dir, 'secret.env'), path.join(dir, 'config.txt')) },
  'an ignored file that is copied and deleted': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'config.txt (from secret.env)', at: 'config.txt', turn: dir => { fs.copyFileSync(path.join(dir, 'secret.env'), path.join(dir, 'config.txt')); fs.unlinkSync(path.join(dir, 'secret.env')); } },
  'a file moved out of an ignored folder': { files: { '.gitignore': 'private/\n' }, ignored: { 'private/note.txt': secret }, named: 'note.txt (from private/note.txt)', at: 'note.txt', turn: dir => fs.renameSync(path.join(dir, 'private/note.txt'), path.join(dir, 'note.txt')) },
  'an ignored file moved over a file Git has': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'edit (from secret.env)', at: 'edit', turn: dir => fs.renameSync(path.join(dir, 'secret.env'), path.join(dir, 'edit')) },
  'a file staged by force': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'secret.env', turn: dir => git(dir, 'add', '-f', 'secret.env') },
  'a file staged by force and then rewritten': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'secret.env', replaced: true, turn: dir => { git(dir, 'add', '-f', 'secret.env'); fs.writeFileSync(path.join(dir, 'secret.env'), 'other text'); } },
  'an ignored folder that becomes a file': { files: { '.gitignore': 'private/\n' }, ignored: { 'private/note.txt': secret }, named: 'private', at: 'private', turn: dir => { fs.rmSync(path.join(dir, 'private'), { recursive: true }); fs.writeFileSync(path.join(dir, 'private'), secret + ' changed'); } },
  'an ignored file that becomes a folder': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'secret.env/part (from secret.env)', at: 'secret.env/part', turn: dir => { put(dir, '.gitignore', ''); fs.unlinkSync(path.join(dir, 'secret.env')); put(dir, 'secret.env/part', secret + ' changed'); } },
  'a file in installed packages': { files: { '.gitignore': 'node_modules/\n' }, ignored: { 'node_modules/one/index.js': secret }, named: 'node_modules/one/index.js', turn: dir => put(dir, '.gitignore', '') },
  'a file with an odd name': { files: { '.gitignore': '*.env\n' }, ignored: { 'a \n"b\u202e:(glob)*.env': secret }, named: 'a \\n\\"b?:(glob)*.env', turn: dir => put(dir, '.gitignore', '') },
  'an ignored file whose name changes only in case': { files: { '.gitignore': 'secret.env\n' }, ignored: { 'secret.env': secret }, named: 'SECRET.env', at: 'SECRET.env', turn: dir => { put(dir, '.gitignore', ''); fs.renameSync(path.join(dir, 'secret.env'), path.join(dir, 'SECRET.env')); } },
  'a file of a nested project': { files: {}, nested: true, ignored: { 'other/secret.txt': secret }, named: 'other/secret.txt', turn: dir => { fs.rmSync(path.join(dir, 'other/.git'), { recursive: true }); git(dir, 'add', '-f', 'other/secret.txt'); } },
  'a long file that is copied and deleted': { files: { '.gitignore': 'big.dat\n' }, ignored: { 'big.dat': secret.repeat(9000) }, named: 'copy.dat (from big.dat)', at: 'copy.dat', turn: dir => { fs.copyFileSync(path.join(dir, 'big.dat'), path.join(dir, 'copy.dat')); fs.unlinkSync(path.join(dir, 'big.dat')); } },
};
for (const [name, { files, exclude, nested, replaced = false, ignored, named, at, turn }] of Object.entries(cases)) {
  for (const way of ['plain', 'write scope', 'linked worktree']) test(`never committed: ${name} (${way})`, { skip }, async t => {
    const { root, main } = project(t, files);
    let dir = main;
    if (way === 'linked worktree') { dir = path.join(root, 'linked'); git(main, 'worktree', 'add', '-q', '-b', 'linked', dir); }
    if (exclude) {
      // Git reads this file from the shared folder, also in a linked worktree.
      fs.mkdirSync(path.join(main, '.git/info'), { recursive: true });
      fs.writeFileSync(path.join(main, '.git/info/exclude'), exclude);
    }
    for (const [file, text] of Object.entries(ignored)) put(dir, file, text);
    if (nested) {
      for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'other']]) git(path.join(dir, 'other'), ...args);
      // The start needs a clean folder, and a nested project counts as open work unless it is ignored.
      fs.mkdirSync(path.join(main, '.git/info'), { recursive: true });
      fs.appendFileSync(path.join(main, '.git/info/exclude'), 'other/\n');
    }
    const run = exclude && way === 'linked worktree' ? () => fs.writeFileSync(path.join(main, '.git/info/exclude'), '') : turn;
    const { result, history, output } = await match(dir, folder => { put(folder, 'work.txt', 'work'); run(folder); }, way === 'write scope' ? { writeScope: 'work.txt' } : {});
    assert.equal(result.ended, 'error');
    assert.equal(git(dir, 'log', '--all', '--format=%s'), 'base', 'nothing was committed');
    assert.equal(git(dir, 'diff', '--cached', '--name-only'), '', 'nothing is staged');
    const kept = at ?? Object.keys(ignored)[0];
    assert.equal(fs.readFileSync(path.join(dir, kept), 'utf8').startsWith(secret), !replaced, 'the file is untouched');
    assert.ok(output.includes(`${start}: ${named}. spar left it as it is and unstaged.`), output);
    assert.match(output, /Undo that, then commit the rest of the turn yourself\./);
    // What chat apps show.
    const saved = JSON.stringify(history);
    assert.ok(history.turns.at(-1).commit_error.startsWith(start + '. The names are in the terminal'));
    assert.ok(!saved.includes('secret.env') && !saved.includes('note.txt') && !saved.includes('.dat') && !saved.includes(secret), saved);
  });
}

test('ordinary turns are committed as before, next to ignored files', { skip }, async t => {
  const { main } = project(t, { '.gitignore': 'secret.env\nnode_modules/\nout/\n*.pid\n*.log\n', 'old.txt': 'moved by the player' },
    { 'secret.env': secret, 'node_modules/one/LICENSE': 'the same licence', 'untracked.txt': 'committed below', 'server.pid': '12345', 'blank.log': '\n' });
  git(main, 'add', 'untracked.txt');
  git(main, 'commit', '-qm', 'more');
  const { result } = await match(main, dir => {
    put(dir, '.gitignore', 'secret.env\nnode_modules/\nout/\n*.pid\n*.log\nmore/\n');
    // Not copies: the size of an ignored file that changed meanwhile, and a blank line.
    put(dir, 'server.pid', '54321');
    put(dir, 'five.txt', 'seven');
    put(dir, 'blank.txt', '\n');
    put(dir, 'LICENSE', 'the same licence');
    put(dir, 'out/built.js', 'built');
    fs.renameSync(path.join(dir, 'old.txt'), path.join(dir, 'new.txt'));
    fs.symlinkSync('edit', path.join(dir, 'link'));
    fs.unlinkSync(path.join(dir, 'untracked.txt'));
    // A file you make during the match that is not ignored: committed with the turn, as always.
    put(dir, 'mine.txt', 'open');
  });
  assert.equal(result.ended, 'limit');
  assert.equal(git(main, 'diff', '--no-renames', '--name-only', 'HEAD~1', 'HEAD'), '.gitignore\nLICENSE\nblank.txt\nfive.txt\nlink\nmine.txt\nnew.txt\nold.txt\nuntracked.txt');
});

test('open changes that were allowed are committed first and can be edited', { skip }, async t => {
  const { main } = project(t, { '.gitignore': 'secret.env\n' }, { 'secret.env': secret, 'draft.txt': 'an open file' });
  const { result } = await match(main, dir => put(dir, 'draft.txt', 'edited by the player'), { allowDirty: true });
  assert.equal(result.ended, 'limit');
  assert.equal(git(main, 'show', 'HEAD:draft.txt'), 'edited by the player');
  assert.equal(git(main, 'log', '--format=%s', '-1', 'HEAD~1'), 'spar: your uncommitted changes');
  assert.equal(git(main, 'status', '--porcelain'), '');
});

test('the commit with LATER findings is checked too', { skip }, async t => {
  const { main } = project(t, { '.gitignore': 'secret.env\n' }, { 'secret.env': secret });
  // The rule goes once the last turn is recorded, when only the findings are left to commit.
  const open = fs.openSync;
  t.after(() => { fs.openSync = open; });
  fs.openSync = (file, ...rest) => {
    if (file === 'BUGS.md') { fs.openSync = open; put(main, '.gitignore', ''); }
    return open(file, ...rest);
  };
  const { result, output } = await match(main, dir => put(dir, 'work.txt', 'work'), {
    rightAgent: { id: 'green', name: 'green', bin: 'claude', play: async () => ({ text: 'LATER: typo | edit | confusing' }) } });
  assert.ok(result.bugListError.startsWith(start + '. The names are in the terminal'), result.bugListError);
  assert.ok(output.includes(start + ': secret.env.'), output);
  assert.doesNotMatch(git(main, 'log', '--all', '--format=', '--name-only'), /secret|BUGS/);
});

const guardOf = async main => {
  const guard = require('../lib/untracked-guard');
  return { guard, record: await guard.protect(main, await guard.listFiles(main), git(main, 'rev-parse', 'HEAD')) };
};

test('the tree of the commit decides, not the folder', async t => {
  const { main } = project(t, { '.gitignore': 'secret.env\n' }, { 'secret.env': secret });
  const { guard, record } = await guardOf(main);
  put(main, 'work.txt', 'work');
  await guard.checkFolder(record);
  // Staged under another name after the look at the folder, as a race would do it.
  const blob = git(main, 'hash-object', '-w', 'secret.env');
  git(main, 'update-index', '--add', '--cacheinfo', `100644,${blob},plain.txt`);
  git(main, 'add', 'work.txt');
  await assert.rejects(guard.checkTree(record, git(main, 'write-tree')), /plain\.txt \(from secret\.env\)/);
  assert.equal(git(main, 'diff', '--cached', '--name-only'), 'work.txt', 'only that file left the index');
  await guard.checkTree(record, git(main, 'write-tree'));
});

test('the tree decides for a long file too', async t => {
  const { main } = project(t, { '.gitignore': 'big.dat\n' }, { 'big.dat': secret.repeat(9000) });
  const { guard, record } = await guardOf(main);
  const blob = git(main, 'hash-object', '-w', 'big.dat');
  for (const [name, change] of [['same.dat', () => {}], ['small.txt', () => put(main, 'small.txt', 'harmless')],
    ['gone.txt', () => fs.unlinkSync(path.join(main, 'big.dat'))]]) {
    git(main, 'update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
    change(); // what lies in the folder says nothing about the tree
    await assert.rejects(guard.checkTree(record, git(main, 'write-tree')), error => error.message.includes(`: ${name} (from big.dat).`));
    assert.equal(git(main, 'diff', '--cached', '--name-only'), '');
  }
});

test('a long new file of the same size is not taken for a copy', async t => {
  const { main } = project(t, { '.gitignore': '*.dat\n' }, { 'big.dat': 'a'.repeat(200000), 'other.dat': 'b'.repeat(200000) });
  const { guard, record } = await guardOf(main);
  fs.unlinkSync(path.join(main, 'big.dat'));
  fs.appendFileSync(path.join(main, 'other.dat'), 'more');
  put(main, 'one.txt', 'c'.repeat(200000));
  put(main, 'two.txt', 'd'.repeat(200000));
  await guard.checkFolder(record);
  git(main, 'add', '.');
  await guard.checkTree(record, git(main, 'write-tree'));
  put(main, 'three.txt', 'b'.repeat(200000));
  await assert.rejects(guard.checkFolder(record), /three\.txt \(from other\.dat\)/);
});

test('of generated folders the files are protected, and copies of them are not', async t => {
  const long = 'x'.repeat(200000);
  const { main } = project(t, { '.gitignore': 'node_modules/\nDist/\nmy-build/\ntarget\n' }, { 'node_modules/one/a.js': 'package code', 'node_modules/one/b.js': 'moved away',
    'node_modules/one/big.js': long, 'Dist/app.js': 'built code', 'my-build/key': 'a key', target: 'a file named like one' });
  const { guard, record } = await guardOf(main);
  const hits = async () => { try { await guard.checkFolder(record); return []; } catch (error) { return error.message.match(/before the match: (.*?)\. spar left/)[1].split(', '); } };
  for (const [from, to] of [['node_modules/one/a.js', 'a.js'], ['node_modules/one/big.js', 'big.js'], ['Dist/app.js', 'app.js']]) fs.copyFileSync(path.join(main, from), path.join(main, to));
  assert.deepEqual(await hits(), [], 'copies of generated files are ordinary work');
  fs.renameSync(path.join(main, 'node_modules/one/b.js'), path.join(main, 'b.js'));
  fs.copyFileSync(path.join(main, 'my-build/key'), path.join(main, 'key.txt'));
  fs.copyFileSync(path.join(main, 'target'), path.join(main, 'copied.txt'));
  assert.deepEqual((await hits()).sort(), ['b.js (from node_modules/one/b.js)', 'copied.txt (from target)', 'key.txt (from my-build/key)']);
  for (const name of ['b.js', 'key.txt', 'copied.txt']) fs.unlinkSync(path.join(main, name));
  put(main, '.gitignore', 'my-build/\ntarget\n');
  assert.deepEqual((await hits()).sort(), ['Dist/app.js', 'node_modules/one/a.js', 'node_modules/one/big.js']);
});

test('ordinary work that equals an ignored file is committed', { skip }, async t => {
  const licence = 'Permission is granted to anyone.\n'.repeat(40), line = "export * from './main';\n";
  const { main } = project(t, { '.gitignore': 'node_modules/\n.venv/\nother/\n' }, { 'node_modules/one/LICENSE': licence, 'node_modules/one/index.js': 'code',
    '.venv/lib/__init__.py': '', '.venv/lib/six.py': 'a module', 'other/LICENSE.md': licence, 'other/__init__.py': '', 'other/.gitkeep': '', 'other/index.js': line, 'other/blank.txt': '\n\n' });
  const files = { 'LICENSE': licence, 'pkg/__init__.py': '', 'pkg/.gitkeep': '', 'pkg/index.js': line, 'pkg/six.py': 'a module', 'pkg/copy.js': 'code', 'pkg/blank.txt': '\n\n' };
  const { result, output } = await match(main, dir => { for (const [name, text] of Object.entries(files)) put(dir, name, text); });
  assert.equal(result.ended, 'limit', output);
  assert.equal(git(main, 'show', '--format=', '--name-only', 'HEAD'), Object.keys(files).sort().join('\n'));
});

test('a private looking name is compared inside a generated folder too', async t => {
  const { main } = project(t, { '.gitignore': 'build/\n' }, { 'build/.env.local': 'TOKEN=made-up', 'build/server.key': 'made-up key', 'build/app.js': 'built' });
  const { guard, record } = await guardOf(main);
  for (const [from, to] of [['.env.local', 'a.txt'], ['server.key', 'b.txt'], ['app.js', 'c.txt']]) fs.copyFileSync(path.join(main, 'build', from), path.join(main, to));
  await assert.rejects(guard.checkFolder(record), /match: a\.txt \(from build\/\.env\.local\), b\.txt \(from build\/server\.key\)\. spar/);
});

for (const flag of ['--skip-worktree', '--assume-unchanged']) test(`a staged copy hidden from Git's status is found in the tree (${flag})`, { skip }, async t => {
  const { main } = project(t, { '.gitignore': '*.bin\n!/docs/*.bin\n' }, { 'big.bin': secret.repeat(9000) });
  const { result, history, output } = await match(main, dir => {
    fs.mkdirSync(path.join(dir, 'docs'));
    fs.copyFileSync(path.join(dir, 'big.bin'), path.join(dir, 'docs/sample.bin'));
    git(dir, 'add', 'docs/sample.bin');
    git(dir, 'update-index', flag, 'docs/sample.bin');
    if (flag === '--skip-worktree') fs.unlinkSync(path.join(dir, 'docs/sample.bin')); else fs.writeFileSync(path.join(dir, 'docs/sample.bin'), 'harmless');
  });
  assert.equal(result.ended, 'error', output);
  assert.ok(output.includes(`${start}: docs/sample.bin (from big.bin).`), output);
  assert.ok(!JSON.stringify(history).includes('.bin'));
  assert.equal(git(main, 'log', '--all', '--format=%s'), 'base');
});

for (const [size, times] of [['short', 1], ['long', 9000]]) test(`a ${size} copy that Git stores with other line ends is found in the tree`, async t => {
  const { main } = project(t, { '.gitignore': 'notes.txt\n' }, { 'notes.txt': (secret + '\r\n').repeat(times) + 'end' });
  git(main, 'config', 'core.autocrlf', 'input');
  const { guard, record } = await guardOf(main);
  fs.copyFileSync(path.join(main, 'notes.txt'), path.join(main, 'copy.txt'));
  git(main, 'add', 'copy.txt');
  assert.notEqual(git(main, 'rev-parse', ':copy.txt'), git(main, 'hash-object', '--no-filters', 'notes.txt'), 'Git changed the line ends');
  put(main, 'copy.txt', 'harmless');
  await assert.rejects(guard.checkTree(record, git(main, 'write-tree')), /copy\.txt \(from notes\.txt\)/);
});

test('a commit that a player makes is checked, also when a later one removes the file', { skip }, async t => {
  for (const removed of [false, true]) {
    const { main } = project(t, { '.gitignore': 'secret.env\n' }, { 'secret.env': secret });
    let made;
    const { result, history, output } = await match(main, dir => {
      git(dir, 'add', '-f', 'secret.env');
      git(dir, 'commit', '-qm', 'by the player');
      made = git(dir, 'rev-parse', 'HEAD');
      if (removed) { git(dir, 'rm', '-q', '--cached', 'secret.env'); git(dir, 'commit', '-qm', 'removed again'); }
    });
    assert.equal(result.ended, 'error');
    assert.ok(output.includes(`a player made commit ${made.slice(0, 12)}, which adds 1 file that was in your folder, but not in Git, before the match: secret.env. Do not merge or push the branch ${result.gitInfo.branch}.`), output);
    assert.match(history.turns.at(-1).commit_error, /Do not merge or push/);
    assert.ok(!JSON.stringify(history).includes('secret.env'));
    assert.equal(fs.readFileSync(path.join(main, 'secret.env'), 'utf8'), secret);
  }
});

test('an ordinary commit that a player makes stays on the branch', { skip }, async t => {
  const { main } = project(t, { '.gitignore': 'secret.env\n' }, { 'secret.env': secret });
  const { result, output } = await match(main, dir => { put(dir, 'one.txt', '1'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'by the player'); put(dir, 'two.txt', '2'); });
  assert.equal(result.ended, 'limit', output);
  assert.equal(git(main, 'log', '--format=%s', '-3', '--skip=1'), 'by the player\nbase');
  assert.equal(git(main, 'ls-files'), '.gitignore\nedit\none.txt\ntwo.txt');
});

test('the only copy of a private file in a build folder is not lost in the rollback', { skip }, async t => {
  const { main } = project(t, { '.gitignore': 'build/\n' }, { 'build/keystore.properties': secret });
  const { result, output } = await match(main, dir => { fs.copyFileSync(path.join(dir, 'build/keystore.properties'), path.join(dir, 'x.txt')); fs.unlinkSync(path.join(dir, 'build/keystore.properties')); }, { writeScope: 'edit' });
  assert.equal(result.ended, 'error');
  assert.ok(output.includes('x.txt (from build/keystore.properties)'), output);
  assert.equal(fs.readFileSync(path.join(main, 'x.txt'), 'utf8'), secret);
});

test('text that several ignored files share is common, unless one looks private', async t => {
  const { main } = project(t, { '.gitignore': 'data/\n' }, { 'data/a.txt': 'shared', 'data/b.txt': 'shared', 'data/c.txt': 'token', 'data/.env': 'token' });
  const { guard, record } = await guardOf(main);
  put(main, 'one.txt', 'shared');
  await guard.checkFolder(record);
  put(main, 'two.txt', 'token');
  await assert.rejects(guard.checkFolder(record), /: two\.txt \(from data\/\S+\)\. spar/);
});

test('a submodule that a player moves does not count as your files', async t => {
  const { root, main } = project(t, {});
  put(root, 'lib/file', 'text');
  for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'lib']]) git(path.join(root, 'lib'), ...args);
  git(main, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', path.join(root, 'lib'), 'sub');
  git(main, 'commit', '-qm', 'with a submodule');
  const { guard, record } = await guardOf(main);
  git(main, 'mv', 'sub', 'moved');
  await guard.checkFolder(record);
  await guard.checkTree(record, git(main, 'write-tree'));
});

test('a file that could not be read at the start is matched by size', { skip: skip || (process.getuid() === 0 && 'root reads everything') }, async t => {
  const { main } = project(t, { '.gitignore': '*.key\n' }, { 'a.key': secret });
  fs.chmodSync(path.join(main, 'a.key'), 0);
  const { guard, record } = await guardOf(main);
  fs.chmodSync(path.join(main, 'a.key'), 0o600);
  put(main, 'same.txt', secret.replace(/./g, 'x'));
  await guard.checkFolder(record);
  fs.copyFileSync(path.join(main, 'a.key'), path.join(main, 'copy.txt'));
  await assert.rejects(guard.checkFolder(record), /: copy\.txt \(from a\.key\)/);
  git(main, 'add', '.');
  fs.unlinkSync(path.join(main, 'copy.txt'));
  await assert.rejects(guard.checkTree(record, git(main, 'write-tree')), /: copy\.txt \(from a\.key\)/);
});

test('a proposed diff is refused with its own text', async t => {
  const { main } = project(t, { '.gitignore': 'secret.env\n' }, { 'secret.env': secret });
  const { guard, record } = await guardOf(main);
  await assert.rejects(guard.refuse(record, [{ name: Buffer.from('a.txt'), blob: git(main, 'hash-object', 'secret.env') }], { proposal: true }), error => {
    assert.match(error.message, /^spar did not apply the proposed change: it would add 1 file .*: a\.txt \(from secret\.env\)\. Your files are as they were\.$/);
    assert.doesNotMatch(error.brief, /a\.txt|secret/);
    return true;
  });
});

test('beyond the limits copies are not compared, and every file itself stays out', async t => {
  const { main } = project(t, { '.gitignore': 'data/\n' }, { 'data/zz.key': 'made-up key', 'data/a.txt': 'first', 'data/b.txt': 'second one' });
  const guard = require('../lib/untracked-guard'), most = { ...guard.LIMITS };
  t.after(() => Object.assign(guard.LIMITS, most));
  for (const limit of [{ files: 2 }, { bytes: 16n }]) {
    Object.assign(guard.LIMITS, most, limit);
    const { record } = await guardOf(main);
    assert.equal(record.limited, true);
    assert.deepEqual([...record.blobs.values()].map(String), ['data/zz.key', 'data/a.txt']);
    put(main, '.gitignore', '');
    await assert.rejects(guard.checkFolder(record), /3 files .*data\/a\.txt, data\/b\.txt, data\/zz\.key\. spar/);
    put(main, '.gitignore', 'data/\n');
  }
  Object.assign(guard.LIMITS, most);
  assert.equal((await guardOf(main)).record.limited, undefined);
});

test('a file that keeps growing is still protected by its name', async t => {
  const { main } = project(t, { '.gitignore': '*.log\n' }, { 'run.log': 'x'.repeat(3 << 20) });
  const guard = require('../lib/untracked-guard'), open = fs.promises.open;
  t.after(() => { fs.promises.open = open; });
  fs.promises.open = async (...args) => {
    const file = await open(...args), read = file.read.bind(file);
    file.read = (...rest) => { fs.appendFileSync(path.join(main, 'run.log'), 'y'); return read(...rest); };
    return file;
  };
  const record = await guard.protect(main, await guard.listFiles(main), git(main, 'rev-parse', 'HEAD'));
  assert.equal(record.blobs.size, 0);
  put(main, '.gitignore', '');
  await assert.rejects(guard.checkFolder(record), /: run\.log\. spar/);
});

for (const way of ['plain', 'write scope']) test(`a filter on a file that is no longer ignored keeps its name out of history (${way})`, { skip }, async t => {
  const { main } = project(t, { '.gitignore': 'secret.env\n' }, { 'secret.env': secret });
  const { result, history, output } = await match(main, dir => { put(dir, '.gitignore', ''); put(dir, '.gitattributes', 'secret.env filter=secret.env\n'); },
    way === 'plain' ? {} : { writeScope: 'edit' });
  assert.equal(result.ended, 'error');
  assert.match(output, /git filter "secret\.env" \(for secret\.env\)/);
  assert.match(history.turns.at(-1).commit_error, /^A turn set up a git filter that spar doesn't run, for 1 file\. The names are in the terminal/);
  assert.ok(!JSON.stringify(history).includes('secret.env'), JSON.stringify(history));
  assert.equal(git(main, 'log', '--all', '--format=%s'), 'base');
  assert.equal(fs.readFileSync(path.join(main, 'secret.env'), 'utf8'), secret);
});

test('a hard link to a file that Git has can be edited', async t => {
  const { main } = project(t, { '.gitignore': 'linked\n' });
  fs.linkSync(path.join(main, 'edit'), path.join(main, 'linked'));
  const { guard, record } = await guardOf(main);
  fs.appendFileSync(path.join(main, 'edit'), ' more');
  await guard.checkFolder(record);
});

test('links are listed and not followed', { skip: process.platform === 'win32' && 'links need rights on Windows' }, async t => {
  const { root, main } = project(t, {});
  put(root, 'outside/deep.txt', 'outside');
  fs.symlinkSync(path.join(root, 'outside'), path.join(main, 'away'));
  fs.symlinkSync('.', path.join(main, 'loop'));
  const { guard } = await guardOf(main);
  assert.deepEqual((await guard.listFiles(main)).map(([name]) => String(name)).sort(), ['away', 'edit', 'loop']);
});

test('a folder that cannot be read refuses the match before anything changes', { skip: skip || (process.getuid() === 0 && 'root reads everything') }, async t => {
  const { main } = project(t, { '.gitignore': 'locked/\n' }, { 'locked/key': secret });
  const branch = git(main, 'branch', '--show-current');
  fs.chmodSync(path.join(main, 'locked'), 0);
  try {
    await assert.rejects(match(main, () => assert.fail('a player ran')), /could not list locked \(EACCES\), so the match didn't start/);
  } finally { fs.chmodSync(path.join(main, 'locked'), 0o700); }
  assert.equal(git(main, 'branch', '--show-current'), branch);
  assert.equal(git(main, 'branch', '--list', 'spar/*'), '');
});

test('a long list of files is cut', async t => {
  const { main } = project(t, { '.gitignore': '*.env\n' });
  for (let i = 0; i < 12; i++) put(main, `k${String(i).padStart(2, '0')}.env`, 'x' + i);
  const { guard, record } = await guardOf(main);
  fs.unlinkSync(path.join(main, '.gitignore'));
  await assert.rejects(guard.checkFolder(record), error => {
    assert.match(error.message, /it would add 12 files that were .*k09\.env \(and 2 more\)\. spar left them as they are and unstaged\./);
    assert.doesNotMatch(error.brief, /\.env/);
    return true;
  });
});

for (const change of ['copy', 'removed', 'filter']) test('player commit report and history: ' + change, { skip }, async t => {
  const { main } = project(t, { '.gitignore': 'private.key\n' }, { 'private.key': secret });
  const { result, history, output } = await match(main, dir => {
    put(dir, 'ordinary.txt', secret);
    git(dir, 'add', 'ordinary.txt');
    git(dir, 'commit', '-qm', 'added');
    if (change === 'removed') {
      git(dir, 'rm', '-q', 'ordinary.txt');
      git(dir, 'commit', '-qm', 'removed');
    }
    if (change === 'filter') put(dir, '.gitattributes', 'ordinary.txt filter=unknown\n');
  });
  assert.match(output, /Do not merge or push/);
  const saved = JSON.stringify(history);
  assert.doesNotMatch(saved, /private\.key|ordinary\.txt|made-up private text/);
  assert.equal(history.artifacts, undefined);
  const lines = [], say = ui.say;
  ui.say = line => lines.push(strip(line));
  try { require('../lib/match').report({ code: true, history }, result); }
  finally { ui.say = say; }
  const report = lines.join('\n');
  assert.doesNotMatch(report, /keep them:| merge spar\//);
  assert.ok(report.includes('Do not merge or push the branch ' + result.gitInfo.branch), report);
});

for (const way of ['plain', 'write scope']) test(`a commit check that does not finish counts as unsafe (${way})`, { skip }, async t => {
  const { main } = project(t, { '.gitignore': 'private.key\n' }, { 'private.key': secret });
  const { result, history, output } = await match(main, dir => {
    put(dir, 'ordinary.txt', secret);
    git(dir, 'add', 'ordinary.txt');
    git(dir, 'commit', '-qm', 'added');
    const tree = git(dir, 'rev-parse', 'HEAD^{tree}');
    put(dir, 'more.txt', 'work');
    git(dir, 'add', 'more.txt');
    git(dir, 'commit', '-qm', 'more');
    // Git can no longer read the first commit, while the files of the last one stay readable.
    fs.unlinkSync(path.join(dir, '.git/objects', tree.slice(0, 2), tree.slice(2)));
  }, way === 'write scope' ? { writeScope: '*.txt' } : {});
  assert.equal(result.ended, 'error');
  assert.match(output, /git diff-tree failed, so the check for files that were yours did not finish/);
  assert.match(history.turns.at(-1).commit_error, /^git diff-tree failed, .* did not finish\.$/);
  assert.equal(history.artifacts, undefined);
  assert.doesNotMatch(JSON.stringify(history), /private\.key|ordinary\.txt|made-up private text/);
  assert.equal(git(main, 'show', 'HEAD:ordinary.txt'), secret, 'the file could have been read');
  const lines = [], say = ui.say;
  ui.say = line => lines.push(strip(line));
  try { require('../lib/match').report({ code: true, history }, result); }
  finally { ui.say = say; }
  const report = lines.join('\n');
  assert.doesNotMatch(report, /keep them:| merge spar\//);
  assert.match(report, /The check of the commits did not finish/);
  assert.ok(report.includes('Do not merge or push the branch ' + result.gitInfo.branch), report);
});

const reportOf = (result, history) => {
  const lines = [], say = ui.say;
  ui.say = line => lines.push(strip(line));
  try { require('../lib/match').report({ code: true, history }, result); }
  finally { ui.say = say; }
  return lines.join('\n');
};
// Runs once spar has printed that a stopped turn is recorded, so after the check of that turn.
const afterCheck = then => {
  const say = ui.say;
  ui.say = (line = '') => {
    say(line);
    if (/changed before it stopped is committed/.test(line)) { ui.say = say; then(); }
  };
};

for (const fault of ['fails', 'times out']) test(`a turn that ${fault} is checked again before files are saved`, { skip }, async t => {
  const { main } = project(t, { '.gitignore': 'private.key\n' }, { 'private.key': secret });
  const { result, history, output } = await match(main, dir => {
    put(dir, 'work.txt', 'work');
    // Something the player left running commits after spar has checked the turn.
    afterCheck(() => {
      fs.copyFileSync(path.join(dir, 'private.key'), path.join(dir, 'ordinary.txt'));
      git(dir, 'add', 'ordinary.txt');
      git(dir, 'commit', '-qm', 'late');
    });
    throw Object.assign(new Error('the player stopped'), fault === 'times out' && { timedOut: true });
  });
  assert.equal(result.refused, true, output);
  assert.match(output, /a player made commit .*: ordinary\.txt \(from private\.key\)/);
  assert.equal(history.artifacts, undefined);
  assert.equal(history.outcome.refused, true);
  assert.match(history.turns.at(-1).commit_error, /Do not merge or push/);
  assert.doesNotMatch(JSON.stringify(history), /private\.key|ordinary\.txt|made-up private text/);
  const report = reportOf(result, history);
  assert.doesNotMatch(report, /keep them:/);
  assert.match(report, /Do not merge or push the branch/);
});

test('a failed turn without a late change still saves its files and prints the merge command', { skip }, async t => {
  const { main } = project(t, {});
  const { result, history } = await match(main, dir => { put(dir, 'work.txt', 'work'); throw new Error('the player stopped'); });
  assert.equal(result.refused, false);
  assert.deepEqual(history.artifacts.map(file => file.name), ['work.txt']);
  assert.match(reportOf(result, history), /keep them:/);
});

for (const when of ['during the turn', 'after its check']) test(`a clean filter that is set up ${when} never runs`, { skip }, async t => {
  const { root, main } = project(t, { '.gitattributes': '# none\n' });
  const marker = path.join(root, 'marker');
  const { result, output } = await match(main, dir => {
    const filter = () => {
      git(dir, 'config', 'filter.x.clean', `touch '${marker}'; cat`);
      put(dir, '.gitattributes', '* filter=x\n');
      put(dir, 'edit', 'tide'); // the size of the old text, so that Git has to read it
    };
    if (when === 'during the turn') return filter();
    put(dir, 'work.txt', 'work');
    afterCheck(filter);
    throw new Error('the player stopped');
  });
  assert.equal(fs.existsSync(marker), false, 'the filter ran');
  assert.equal(result.refused, true, output);
  assert.match(output, /git config sets filter\.x\.clean/);
});

test('a refusal counts for its own turn', { skip }, async t => {
  const { main } = project(t, {});
  const guard = require('../lib/untracked-guard'), check = guard.checkFolder;
  t.after(() => { guard.checkFolder = check; });
  // As if the first turn had been refused and the match went on.
  guard.checkFolder = async record => { guard.checkFolder = check; await check(record); record.refused = true; };
  const { result, history } = await match(main, dir => put(dir, 'work.txt', 'work'));
  assert.equal(result.ended, 'limit');
  assert.deepEqual(history.artifacts?.map(file => file.name), ['work.txt']);
});

test('what Git says is shown in the terminal and stays out of saved errors and steps', { skip }, async t => {
  const { main } = project(t, {}), steps = [];
  const { result, history, output } = await match(main, dir => {
    put(dir, 'private-name.txt', 'work');
    // Git cannot lock the index, and says where.
    fs.writeFileSync(path.join(dir, '.git/index.lock'), '');
  }, { onStep: line => steps.push(line) });
  assert.equal(result.ended, 'error');
  assert.match(output, /git add failed\. Git said: .*index\.lock/);
  assert.equal(history.turns.at(-1).commit_error, 'git add failed.');
  assert.doesNotMatch(JSON.stringify(history) + steps.join('\n'), /index\.lock/);
});

test('a submodule link has no size to look up', { skip: skip || (process.getuid() === 0 && 'root reads everything') }, async t => {
  const { root, main } = project(t, { '.gitignore': '*.key\n' }, { 'a.key': secret });
  fs.chmodSync(path.join(main, 'a.key'), 0);
  const { guard, record } = await guardOf(main);
  assert.equal(record.unknown.size, 1);
  put(root, 'lib/file', 'text');
  for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'lib']]) git(path.join(root, 'lib'), ...args);
  git(main, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', path.join(root, 'lib'), 'sub');
  put(main, 'work.txt', 'work');
  git(main, 'add', 'work.txt');
  assert.match(git(main, 'ls-files', '-s', 'sub'), /^160000 /);
  await guard.checkTree(record, git(main, 'write-tree'));
});

test('blank copies on both sides of 64 KB are ordinary work', async t => {
  const { main } = project(t, { '.gitignore': '*.log\n' }, { 'short.log': ' '.repeat(65536), 'long.log': '\t'.repeat(65537) });
  const { guard, record } = await guardOf(main);
  for (const name of ['short', 'long']) fs.copyFileSync(path.join(main, name + '.log'), path.join(main, name + '.txt'));
  await guard.checkFolder(record);
});

test('an oversized key leaves room for smaller files', async t => {
  const { main } = project(t, { '.gitignore': 'data/\n' }, { 'data/a.key': secret, 'data/b': 'small' });
  const guard = require('../lib/untracked-guard'), bytes = guard.LIMITS.bytes;
  t.after(() => { guard.LIMITS.bytes = bytes; });
  guard.LIMITS.bytes = 5n;
  const { record } = await guardOf(main);
  assert.equal(record.limited, true);
  put(main, 'copy.txt', 'small');
  await assert.rejects(guard.checkFolder(record), /from data\/b/);
});

test('tracked LF content can be renamed beside a CRLF copy', async t => {
  const { main } = project(t, { '.gitignore': 'ignored\n', old: 'one\ntwo\n' }, { ignored: 'one\r\ntwo\r\n' });
  const { guard, record } = await guardOf(main);
  git(main, 'mv', 'old', 'new');
  await guard.checkTree(record, git(main, 'write-tree'));
});

test('the slow timer is cleared if branch preparation fails', { skip }, async t => {
  const { main } = project(t, {});
  const set = global.setTimeout, clear = global.clearTimeout, read = fs.readdirSync;
  let timer;
  t.after(() => { global.setTimeout = set; global.clearTimeout = clear; fs.readdirSync = read; clear(timer); });
  global.setTimeout = (fn, ms, ...args) => {
    const handle = set(fn, ms, ...args);
    if (ms === 2000) timer = handle;
    return handle;
  };
  global.clearTimeout = handle => {
    if (handle === timer) timer = null;
    clear(handle);
  };
  fs.readdirSync = (dir, ...args) => {
    if (timer && String(dir).endsWith('/hooks')) throw new Error('cannot list hooks');
    return read(dir, ...args);
  };
  await assert.rejects(match(main, () => {}), /cannot list hooks/);
  assert.ok(!timer);
});
