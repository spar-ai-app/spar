#!/usr/bin/env node
'use strict';
// Private-material guard. Fails if text in a change matches a fingerprint from the
// maintainer's private list. Prints only a count and PASS or FAIL: never the matched
// text, the line, the file or which fingerprint matched.
//
//   node scripts/check-private-material.js --diff <base> <head>   every commit in base..head
//   node scripts/check-private-material.js --history              every commit on every ref
//   node scripts/check-private-material.js --stdin                text piped in
// Fingerprints: --list <file>, or the list itself in SPAR_PRIVATE_FINGERPRINTS.
// Exit 0 pass, 1 match, 2 usage error or no list (unless --allow-empty).
const crypto = require('crypto');
const fs = require('fs');
const { spawnSync } = require('child_process');

const MAX_RUN = 8;
const USAGE = 'usage: check-private-material.js (--diff <base> <head> | --history | --staged | --stdin) [--list <file>] [--allow-empty]';

// Shared with make-private-fingerprints.js: both sides must normalise the same way.
const normalise = s => String(s).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const words = s => normalise(s).match(/[\p{L}\p{N}]+/gu) || [];
const sha = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// Every form of one line of text the checker looks up: the whole normalised line,
// and every run of 1 to MAX_RUN consecutive words, joined by single spaces.
function forms(text) {
  const out = [];
  const whole = normalise(text);
  if (!whole) return out;
  out.push(whole);
  const w = words(text);
  for (let i = 0; i < w.length; i++)
    for (let k = 1; k <= MAX_RUN && i + k <= w.length; k++) out.push(w.slice(i, i + k).join(' '));
  return out;
}

// Parses a list: one hex SHA-256 per entry (64 or 16 characters), # comments and blanks ignored.
function parseList(text) {
  const set = new Set(); let bad = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '');
    for (const tok of line.split(/[\s,]+/)) {
      if (!tok) continue;
      if (/^[0-9a-f]{64}$/i.test(tok) || /^[0-9a-f]{16}$/i.test(tok)) set.add(tok.toLowerCase());
      else bad++;
    }
  }
  return { set, bad };
}

function makeMatcher(set) {
  const hit = new Set();
  return {
    hit,
    text(t) {
      if (!set.size) return;
      for (const f of forms(t)) {
        const h = sha(f);
        if (set.has(h)) hit.add(h);
        const short = h.slice(0, 16);
        if (set.has(short)) hit.add(short);
      }
    },
    path(p) { this.text(p); for (const part of String(p).split('/')) this.text(part); },
  };
}

// Git runs read-only on commits only: no external diff, no textconv, no pager, no hooks.
function git(args) {
  const env = { ...process.env, GIT_PAGER: 'cat', GIT_EXTERNAL_DIFF: '' };
  delete env.SPAR_PRIVATE_FINGERPRINTS;
  const r = spawnSync('git', ['-c', 'core.quotePath=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { encoding: 'utf8', maxBuffer: 1 << 30, env });
  if (r.error || r.status !== 0) {
    console.error(`private-material check: git ${args[0]} failed${r.status != null ? ` (exit ${r.status})` : ''}. FAIL`);
    process.exit(2);
  }
  return r.stdout;
}

// Added lines of every commit in the range (merges against each parent), and new,
// copied or renamed paths.
function scanPatch(patch, m) {
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (inHunk) {
      if (line.startsWith('+')) { m.text(line.slice(1)); continue; }
      if (line.startsWith('-') || line.startsWith(' ') || line.startsWith('\\')) continue;
      inHunk = false;
    }
    if (line.startsWith('@@')) inHunk = true;
  }
}
function scanNames(names, m) {
  for (const p of names.split('\0')) { const t = p.replace(/^\n+/, ''); if (t) m.path(t); }
}
function scanCommits(revs, m) {
  const common = ['--no-color', '--no-ext-diff', '--no-textconv', '-m', '-M', ...revs];
  scanPatch(git(['log', '-p', '--text', '-U0', '--format=format:', ...common]), m);
  scanNames(git(['log', '--name-only', '-z', '--diff-filter=ACR', '--format=format:', ...common]), m);
}
// What is staged for the next commit: added lines and new, copied or renamed paths only
// (a removed line is never a leak).
function scanStaged(m) {
  const common = ['--cached', '--no-color', '--no-ext-diff', '--no-textconv', '-M'];
  scanPatch(git(['diff', '--text', '-U0', ...common]), m);
  scanNames(git(['diff', '--name-only', '-z', '--diff-filter=ACR', ...common]), m);
}

function verifyCommit(ref) {
  if (!ref || ref.startsWith('-')) { console.error(USAGE); process.exit(2); }
  return git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).trim();
}

function main(argv) {
  let mode = null, list = null, allowEmpty = false, base, head;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--diff') { mode = mode ? 'bad' : 'diff'; base = argv[++i]; head = argv[++i]; }
    else if (a === '--history') mode = mode ? 'bad' : 'history';
    else if (a === '--stdin') mode = mode ? 'bad' : 'stdin';
    else if (a === '--staged') mode = mode ? 'bad' : 'staged';
    else if (a === '--list') { list = argv[++i]; if (!list) mode = 'bad'; }
    else if (a === '--allow-empty') allowEmpty = true;
    else mode = 'bad';
  }
  if (!mode || mode === 'bad' || (mode === 'diff' && (!base || !head))) { console.error(USAGE); return 2; }

  let text = '';
  if (list) {
    try { text = fs.readFileSync(list, 'utf8'); }
    catch { console.error('private-material check: cannot read the fingerprint list. FAIL'); return 2; }
  } else text = process.env.SPAR_PRIVATE_FINGERPRINTS || '';
  const { set, bad } = parseList(text);
  if (bad) { console.error(`private-material check: the fingerprint list has ${bad} entries that are not 16 or 64 hex characters. FAIL`); return 2; }
  if (!set.size && !allowEmpty) {
    console.error('private-material check: no fingerprint list. Pass --list <file> or set SPAR_PRIVATE_FINGERPRINTS. FAIL');
    return 2;
  }

  const m = makeMatcher(set);
  if (mode === 'stdin') { for (const line of fs.readFileSync(0, 'utf8').split('\n')) m.text(line); }
  else if (mode === 'history') scanCommits(['--all'], m);
  else if (mode === 'staged') scanStaged(m);
  else scanCommits(['--end-of-options', `${verifyCommit(base)}..${verifyCommit(head)}`], m);

  const n = m.hit.size;
  console.log(`private-material check: ${n} ${n === 1 ? 'match' : 'matches'}. ${n ? 'FAIL' : 'PASS'}`);
  return n ? 1 : 0;
}

module.exports = { normalise, words, sha, forms, parseList, MAX_RUN };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
