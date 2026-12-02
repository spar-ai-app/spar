// Git pre-commit hook (any tool: Claude Code, Codex, Cursor, you). Blocks secrets and private data,
// then runs the checks if code changed. Skip the checks for one commit with AGENTKIT_SKIP_CHECKS=1.
import { IN_REVIEW, loadConfig, git, matchesAny, isCodeFile, runChecks, formatFailures, treeFingerprint, readJson, STATE, log } from './lib.mjs';
import path from 'node:path';

if (IN_REVIEW) process.exit(0);
const cfg = loadConfig();
if (!cfg.preCommit.enabled) process.exit(0);

const staged = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR']).out.split('\n').filter(Boolean);
if (staged.length === 0) process.exit(0);

const problems = [];
// 1. Files that must never be committed.
for (const f of staged) {
  if (matchesAny(f, cfg.secrets.allowPaths)) continue;
  if (matchesAny(f, cfg.secrets.blockPaths)) problems.push(`${f}: private file type or folder (matches blockPaths). Unstage it: git restore --staged "${f}"`);
}
// 2. Secrets in added lines.
const patterns = cfg.secrets.patterns.map(p => new RegExp(p, 'i'));
const diff = git(['diff', '--cached', '-U0', '--no-color', '--', ...staged.filter(f => !/lock(\.json|\.yaml|b)?$/.test(f))]).out;
let file = '';
let lineNo = 0;
for (const line of diff.split('\n')) {
  if (line.startsWith('+++ ')) { file = line.slice(6); continue; }
  const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
  if (hunk) { lineNo = Number(hunk[1]); continue; }
  if (!line.startsWith('+')) continue;
  const text = line.slice(1);
  if (!/agentkit:allow-secret/.test(text)) {
    const hit = patterns.find(p => p.test(text));
    if (hit) problems.push(`${file}:${lineNo}: looks like a secret (an API key, token, password or private key). Move it to an untracked .env file. If it's a false alarm, add the comment "agentkit:allow-secret" on that line.`);
  }
  lineNo++;
}
if (problems.length) {
  console.error(`\n✋ Commit blocked: possible secrets or private files\n\n${problems.map(p => `  - ${p}`).join('\n')}\n`);
  process.exit(1);
}

// 3. Checks, if any code is in this commit.
if (!cfg.preCommit.runChecks || cfg.checks.length === 0 || process.env.AGENTKIT_SKIP_CHECKS === '1') process.exit(0);
if (!staged.some(f => isCodeFile(f, cfg))) process.exit(0);

// If nothing unstaged and the tree is exactly what last passed, skip re-running.
const unstaged = git(['diff', '--name-only']).out;
const g = readJson(path.join(STATE, 'checks.json'), {});
if (!unstaged && g.lastPassFingerprint && treeFingerprint(cfg) === g.lastPassFingerprint) process.exit(0);

console.error('Running checks before commit…');
const { ok, results } = runChecks(cfg);
log('checks', `pre-commit ${ok ? 'PASS' : 'FAIL'} ${results.map(r => `${r.name}:${r.ok ? 'ok' : 'fail'}(${r.seconds}s)`).join(' ')}`);
if (!ok) {
  console.error(`\n✋ Commit blocked: checks failed\n\n${formatFailures(results)}\n\nFix these, then commit again.\n`);
  process.exit(1);
}
console.error(`Checks passed (${results.map(r => r.name).join(', ')}).`);
