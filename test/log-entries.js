'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

module.exports = ok => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-logs-'));
  const options = { cwd, encoding: 'utf8' };
  const git = (...args) => execFileSync('git', args, options);
  const write = (name, body) => {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  const scripts = path.join(__dirname, '..', 'scripts');
  const lint = () => spawnSync(process.execPath, [path.join(scripts, 'lint.js'), '--root', cwd], options);
  try {
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgSign', 'false');
    const archives = { changelog: 'CHANGELOG.md', bugs: 'BUGS.md', lessons: 'docs/LESSONS.md' };
    for (const file of Object.values(archives)) write(file, 'Older entry\n');
    write('changes/bugs/.gitkeep', '');
    assert.equal(lint().status, 0, 'keep the empty bugs folder in fresh clones');
    git('add', '.');
    git('commit', '-qm', 'Base');
    const base = git('rev-parse', 'HEAD').trim();
    for (const branch of ['first', 'second']) {
      git('checkout', '-qb', branch, base);
      write('changes/bugs/' + branch + '.md', branch + ' entry\n');
      git('add', '.');
      const day = branch === 'first' ? '01' : '02';
      execFileSync('git', ['commit', '-qm', branch], {
        ...options, env: { ...process.env, GIT_COMMITTER_DATE: '2026-01-' + day + 'T00:00:00Z' },
      });
    }
    git('merge', '-q', '--no-edit', 'first');
    assert.equal(lint().status, 0);
    ok('separate log entries merge cleanly and lint without origin/main');

    git('update-ref', 'refs/remotes/origin/main', base);
    assert.equal(lint().status, 0);
    for (const [kind, file] of Object.entries(archives)) {
      write(file, 'Older entry\nAppended line\n');
      const result = lint();
      assert.equal(result.status, 1, file + ' addition should fail lint');
      assert.ok(result.stdout.includes('changes/' + kind + '/'), result.stdout);
      write(file, 'Older entry\n');
    }
    const pointer = 'Add new entries in [changes/bugs/](changes/bugs/).\n';
    write('BUGS.md', pointer + 'Older entry\n');
    assert.equal(lint().status, 0);
    write('BUGS.md', pointer + 'Older entry\nExtra entry\n');
    assert.equal(lint().status, 1);
    write('BUGS.md', 'Older entry\n');
    ok('archive additions point to the correct folder');

    write('BUGS.md', 'Older entry\nStaged line\n');
    git('add', 'BUGS.md');
    write('BUGS.md', 'Older entry\n');
    const staged = lint();
    assert.equal(staged.status, 1, 'restoring the working file must not hide a staged addition');
    assert.ok(staged.stdout.includes('changes/bugs/'));
    git('reset', '-q', 'HEAD', '--', 'BUGS.md');
    ok('lint catches staged archive additions after restoring the working file');

    const head = git('rev-parse', 'HEAD').trim();
    git('checkout', '-qb', 'main-advance', base);
    write('docs/LESSONS.md', '');
    git('add', 'docs/LESSONS.md');
    git('commit', '-qm', 'Trim archive on main');
    git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD').trim());
    git('checkout', '-q', head);
    assert.equal(lint().status, 0, 'archive deletions on origin/main should not fail older branches');
    write('docs/LESSONS.md', 'Older entry\nNew line\n');
    assert.equal(lint().status, 1, 'archive additions on older branches should still fail');
    write('docs/LESSONS.md', 'Older entry\n');
    ok('archive check uses merge-base when origin/main advances');

    const view = kind => execFileSync(process.execPath, [path.join(scripts, 'log-entries.js'), kind], options);
    assert.equal(view('lessons').trim(), 'Older entry');
    write('changes/bugs/newest.md', 'Pending entry\n');
    fs.utimesSync(path.join(cwd, 'changes/bugs/newest.md'), 1, 1);
    fs.utimesSync(path.join(cwd, 'changes/bugs/second.md'), 2, 2);
    const output = view('bugs');
    assert.match(output, /^Pending entry\s+second entry\s+first entry\s+Older entry\s*$/);
    for (const name of ['first', 'second']) assert.equal(output.split(name + ' entry').length, 2);
    ok('combined log shows pending, merged and archived entries');

    for (const [name, body] of [['empty.md', '  \n'], ['wrong.txt', 'text'], ['dash.md', 'a\u2014b'], ['Bad_slug.md', 'text']]) {
      const file = 'changes/lessons/' + name;
      write(file, body);
      const result = lint();
      assert.equal(result.status, 1, file);
      assert.ok(result.stdout.includes(file));
      fs.unlinkSync(path.join(cwd, file));
    }
    ok('lint rejects empty entries, wrong names and em dashes');

    // Simulate a depth-one checkout with origin/main fetched separately.
    write('.git/shallow', head + '\n');
    assert.equal(git('rev-parse', '--is-shallow-repository').trim(), 'true');
    const unchanged = lint();
    assert.equal(unchanged.status, 0, 'shallow branches can retain lines removed on main');
    assert.match(unchanged.stderr, /shallow/i);
    write('BUGS.md', 'Older entry\nNew line\n');
    const shallow = lint();
    assert.equal(shallow.status, 1, 'shallow history must not disable the archive check');
    assert.ok(shallow.stdout.includes('changes/bugs/'));
    git('commit', '-qam', 'Append to archive');
    const committed = lint();
    assert.equal(committed.status, 1);
    assert.ok(committed.stdout.includes('changes/bugs/'));
    assert.ok(!committed.stdout.includes('docs/LESSONS.md'));
    ok('shallow checks catch local and committed additions while ignoring deletions on main');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
};
