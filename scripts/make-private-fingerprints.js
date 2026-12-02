#!/usr/bin/env node
'use strict';
// Builds the private fingerprint list for check-private-material.js. The maintainer runs
// this on their own computer; it prints only counts, never names or content.
//
//   node scripts/make-private-fingerprints.js <folder> [--terms <file>] --out <file> [--max-bytes 48000]
//
// What it fingerprints (SHA-256 of the normalised text, truncated to 16 hex characters):
//   1. Terms: each non-comment line of the terms file, whole and as its words joined.
//   2. Names: files and folders under <folder>, including file names without extensions.
//      Generic names (README, index, notes and similar) are skipped.
//   3. Lines: each line of each text file that has 3 or more words.
//   4. Word runs: every run of 4 to 8 consecutive words in those files.
// This is a documented subset on purpose: single words and short phrases from prose
// ("the", "ok", "of the", "## Rules") would match almost every contribution, so the
// check could never pass. Put short names in the terms file instead; a one-word term is
// matched wherever that word appears. Binary file contents, symlinks and .git are skipped.
//
// If the list would be larger than --max-bytes (a GitHub secret holds 48 KB), terms and
// names are always kept, then lines, then word runs; the first group that doesn't fit is
// thinned evenly (every k-th entry, in file order) and later groups are dropped. The
// counts printed say how much was kept.
const fs = require('fs');
const path = require('path');
const { normalise, words, sha, forms, MAX_RUN } = require('./check-private-material.js');

const MIN_LINE_WORDS = 3, MIN_RUN = 4;
const GENERIC = new Set(['readme', 'license', 'licence', 'index', 'notes', 'note', 'todo', 'changelog', 'docs', 'doc',
  'src', 'lib', 'bin', 'test', 'tests', 'assets', 'images', 'img', 'tmp', 'old', 'misc', 'draft', 'drafts',
  'archive', 'backup', 'ds store', 'package', 'main', 'new', 'copy', 'untitled', 'md', 'txt', 'json']);
const USAGE = 'usage: make-private-fingerprints.js <folder> [--terms <file>] --out <file> [--max-bytes 48000]';

function fail(msg) { console.error(msg); process.exit(2); }

function main(argv) {
  let dir, terms, out, maxBytes = 48000;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--terms') {
      terms = argv[++i];
      if (!terms || terms.startsWith('--')) fail(USAGE);
    }
    else if (a === '--out') out = argv[++i];
    else if (a === '--max-bytes') maxBytes = Number(argv[++i]);
    else if (!a.startsWith('-') && !dir) dir = a;
    else fail(USAGE);
  }
  if (!dir || !out || !Number.isSafeInteger(maxBytes) || maxBytes < 17 || maxBytes > 48000) fail(USAGE);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail('make-private-fingerprints: the folder does not exist.');
  const repo = fs.realpathSync(path.resolve(__dirname, '..'));
  const output = path.resolve(out);
  const outAbs = path.join(fs.realpathSync(path.dirname(output)), path.basename(output));
  const relative = path.relative(repo, outAbs);
  if (!relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) {
    fail('make-private-fingerprints: refusing to write the list inside the public repo. Pick a path outside it.');
  }

  const tiers = { terms: [], names: [], lines: [], runs: [] };
  let binary = 0;

  if (terms) {
    let t; try { t = fs.readFileSync(terms, 'utf8'); } catch { fail('make-private-fingerprints: cannot read the terms file.'); }
    for (const line of t.split(/\r?\n/)) {
      if (!normalise(line) || line.trim().startsWith('#')) continue;
      tiers.terms.push(normalise(line));
      const w = words(line); if (w.length && w.length <= MAX_RUN) tiers.terms.push(w.join(' '));
    }
  }

  let generic = 0;
  const addName = (name, stem = name) => {
    const w = words(name);
    if (GENERIC.has(w.join(' ')) || GENERIC.has(words(stem).join(' '))) { generic++; return; }
    tiers.names.push(normalise(name));
    if (w.length && w.length <= MAX_RUN) tiers.names.push(w.join(' '));
    if (stem !== name) addName(stem);
  };

  let files = 0, folders = 0;
  const walk = d => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (ent.name === '.git' || ent.isSymbolicLink()) continue;
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) { folders++; addName(ent.name); walk(p); continue; }
      if (!ent.isFile()) continue;
      files++; addName(ent.name, path.parse(ent.name).name);
      const buf = fs.readFileSync(p);
      if (buf.includes(0)) { binary++; continue; }
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        const [whole, ...runs] = forms(line);
        if (!whole) continue;
        if (words(line).length >= MIN_LINE_WORDS) tiers.lines.push(whole);
        for (const run of runs) if (run.split(' ').length >= MIN_RUN) tiers.runs.push(run);
      }
    }
  };
  walk(dir);

  // Fingerprint each tier, dropping duplicates across tiers, then fit the budget.
  const seen = new Set(), kept = [], counts = {};
  const budget = Math.floor(maxBytes / 17); // 16 hex characters and a newline each
  let full = false;
  for (const [name, list] of Object.entries(tiers)) {
    const fps = [];
    for (const s of list) { const h = sha(s).slice(0, 16); if (!seen.has(h)) { seen.add(h); fps.push(h); } }
    let keep = fps;
    if (full) keep = [];
    else if (kept.length + fps.length > budget) {
      const room = budget - kept.length;
      if (name === 'terms' || name === 'names') fail(`make-private-fingerprints: ${kept.length + fps.length} terms and names alone are over the ${maxBytes}-byte limit.`);
      const step = fps.length / room;
      keep = []; for (let i = 0; i < room; i++) keep.push(fps[Math.floor(i * step)]);
      full = true;
    }
    kept.push(...keep);
    counts[name] = [keep.length, fps.length];
  }

  const body = kept.join('\n') + (kept.length ? '\n' : '');
  fs.writeFileSync(outAbs, body, { mode: 0o600, flag: 'wx' });
  console.log(`scanned ${files} files and ${folders} folders (skipped ${binary} binary files, ${generic} generic names)`);
  for (const [name, [k, t]] of Object.entries(counts)) console.log(`  ${name}: kept ${k} of ${t}`);
  console.log(`wrote ${kept.length} fingerprints (${Buffer.byteLength(body)} bytes)`);
}

try {
  main(process.argv.slice(2));
} catch {
  fail('make-private-fingerprints: could not read the inputs or create a new output file.');
}
