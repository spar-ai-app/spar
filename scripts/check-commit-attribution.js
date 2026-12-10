#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');

const FORBIDDEN_EMAIL = 'noreply@anthropic.com';
const MESSAGE_RULES = [
  { label: 'Co-Authored-By: Claude', pattern: /co-authored-by:\s*claude/i },
  { label: 'Claude-Session:', pattern: /claude-session:/i },
  { label: 'Generated with Claude', pattern: /generated with \[?claude/i },
  { label: 'claude.ai/code/session', pattern: /claude\.ai\/code\/session/i },
];

function checkCommit(commit) {
  const reasons = [];
  const message = String(commit.message || '');
  for (const rule of MESSAGE_RULES) {
    if (rule.pattern.test(message)) reasons.push(`message contains "${rule.label}"`);
  }
  if (String(commit.authorEmail || '').trim().toLowerCase() === FORBIDDEN_EMAIL) {
    reasons.push(`author email is ${FORBIDDEN_EMAIL}`);
  }
  if (String(commit.committerEmail || '').trim().toLowerCase() === FORBIDDEN_EMAIL) {
    reasons.push(`committer email is ${FORBIDDEN_EMAIL}`);
  }
  return reasons;
}

function parseLog(stdout) {
  if (!stdout) return [];
  const trimmed = stdout.endsWith('\0') ? stdout.slice(0, -1) : stdout;
  const parts = trimmed.split('\0');
  if (parts.length % 4 !== 0) throw new Error('Unexpected git log output format.');
  const commits = [];
  for (let i = 0; i < parts.length; i += 4) {
    commits.push({
      hash: parts[i],
      authorEmail: parts[i + 1],
      committerEmail: parts[i + 2],
      message: parts[i + 3],
    });
  }
  return commits;
}

function validRef(ref) {
  return typeof ref === 'string' && ref.length > 0 && !ref.startsWith('-') && !ref.includes('..') && !/[\0\r\n]/.test(ref);
}

function checkRange(base, head, { cwd = process.cwd() } = {}) {
  if (!validRef(base) || !validRef(head)) {
    const error = new Error('Usage: check-commit-attribution.js <base-sha> <head-sha>');
    error.exitCode = 2;
    throw error;
  }
  const env = { ...process.env, GIT_PAGER: 'cat' };
  const result = spawnSync('git', [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    'log', '-z',
    '--format=tformat:%H%x00%ae%x00%ce%x00%B',
    `${base}..${head}`,
    '--',
  ], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env });
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.error?.message || '').trim();
    const error = new Error(`git log failed${detail ? ': ' + detail : ''}`);
    error.exitCode = 2;
    throw error;
  }
  const commits = parseLog(result.stdout);
  const failures = [];
  for (const commit of commits) {
    const reasons = checkCommit(commit);
    if (reasons.length) failures.push({ hash: commit.hash, reasons });
  }
  return { checked: commits.length, failures };
}

if (require.main === module) {
  try {
    const [base, head, extra] = process.argv.slice(2);
    if (extra !== undefined) {
      const error = new Error('Usage: check-commit-attribution.js <base-sha> <head-sha>');
      error.exitCode = 2;
      throw error;
    }
    const { failures } = checkRange(base, head);
    if (failures.length) {
      for (const item of failures) {
        console.error(`Disallowed AI attribution in commit ${item.hash.slice(0, 12)}: ${item.reasons.join('; ')}`);
      }
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode || 2;
  }
}

module.exports = { checkCommit, checkRange, parseLog };
