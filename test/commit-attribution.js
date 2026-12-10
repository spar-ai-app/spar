'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

module.exports = function testCommitAttribution(ok = console.log) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-commit-attr-'));
  const checker = path.join(__dirname, '..', 'scripts', 'check-commit-attribution.js');
  const git = (args, extraEnv = {}) => {
    const res = spawnSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Ada Example',
        GIT_AUTHOR_EMAIL: 'ada@example.test',
        GIT_COMMITTER_NAME: 'Ada Example',
        GIT_COMMITTER_EMAIL: 'ada@example.test',
        ...extraEnv,
      },
    });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  let seq = 0;
  const commit = (message, extraEnv = {}) => {
    fs.writeFileSync(path.join(repo, 'file.txt'), `rev ${++seq}\n`);
    git(['add', 'file.txt']);
    git(['commit', '-m', message], extraEnv);
    return git(['rev-parse', 'HEAD']);
  };
  const runCheck = (base, head) =>
    spawnSync(process.execPath, [checker, base, head], { cwd: repo, encoding: 'utf8' });

  try {
    git(['init']);
    // A disallowed commit before the PR base must not fail the PR range.
    const preBase = commit('Old commit\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
    const base = commit('Base commit mentioning Claude Code docs');
    const clean = commit('Normal follow-up commit');

    assert.equal(runCheck(base, base).status, 0);
    assert.equal(runCheck(base, clean).status, 0);
    assert.equal(runCheck(preBase, clean).status, 0);
    ok('commit attribution check accepts clean ranges and ignores commits before base');

    const badCases = [
      ['Co-Authored-By: Claude', 'Add helper\n\nCo-Authored-By: Claude <helper@example.test>', {}, /Co-Authored-By: Claude/],
      ['lowercase co-authored-by', 'Add helper\n\nco-authored-by:   claude opus', {}, /Co-Authored-By: Claude/],
      ['Claude-Session:', 'Add helper\n\nClaude-Session: sess-123', {}, /Claude-Session:/],
      ['Generated with Claude', 'Add helper\n\nGenerated with Claude Code', {}, /Generated with Claude/],
      ['claude.ai/code/session', 'Add helper\n\nSee https://claude.ai/code/session_01abc', {}, /claude\.ai\/code\/session/],
      ['author email', 'Clean message', { GIT_AUTHOR_EMAIL: 'noreply@anthropic.com' }, /author email/],
      ['committer email', 'Clean message', { GIT_COMMITTER_EMAIL: 'NoReply@Anthropic.com' }, /committer email/],
    ];

    for (const [label, message, env, expected] of badCases) {
      git(['checkout', '-q', base]);
      const bad = commit(message, env);
      const after = commit('Clean commit on top of bad one');
      const res = runCheck(base, after);
      assert.equal(res.status, 1, `${label}: expected status 1, got ${res.status}`);
      assert.match(res.stderr, new RegExp(bad.slice(0, 12)), label);
      assert.match(res.stderr, expected, label);
    }
    ok('commit attribution check rejects forbidden trailers, session links and anthropic emails anywhere in the PR range');

    assert.equal(runCheck('--all', clean).status, 2);
    assert.equal(runCheck(base, '0'.repeat(40)).status, 2);
    assert.equal(spawnSync(process.execPath, [checker], { cwd: repo, encoding: 'utf8' }).status, 2);
    ok('commit attribution check exits 2 on invalid arguments or unknown revisions');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports();
