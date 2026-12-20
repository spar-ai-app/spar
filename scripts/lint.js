#!/usr/bin/env node
'use strict';
// Zero-dependency code style lint. Checks every .js, .mjs and .cjs file under bin/, lib/, scripts/
// and test/ (not node_modules or test/fixtures), plus the em dash rule in the main docs.
// Prints one line per problem as `path:line rule message` and exits 1 if there is any.
//
//   node scripts/lint.js              check this repo
//   node scripts/lint.js --root <dir> check another folder laid out the same way (used by the tests)
//
// Rules: syntax, imports, em-dash, marker, trailing-space, tab-indent, final-newline,
// debugger, only, use-strict. See docs/CODING.md.
const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { archives } = require('./log-entries');

const DIRS = ['bin', 'lib', 'scripts', 'test'];
const CODE = /\.(?:js|mjs|cjs)$/;
const EM_DASH = String.fromCharCode(0x2014);
const BATCH = 8;
// Built-ins that only exist with the node: prefix, so builtinModules does not list them on every Node.
const PREFIX_ONLY = new Set(['sqlite', 'test', 'test/reporters', 'sea']);

const usage = 'usage: lint.js [--root <dir>]';

function parseArgs(argv) {
  let root = path.join(__dirname, '..');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) root = path.resolve(argv[++i]);
    else throw new Error(usage);
  }
  return root;
}

// Every file to check, as paths relative to the root with forward slashes.
function listFiles(root) {
  const code = [], docs = [];
  const walk = rel => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.') || child === 'test/fixtures') continue;
        walk(child);
      } else if (entry.isFile() && CODE.test(entry.name)) code.push(child);
    }
  };
  for (const dir of DIRS) walk(dir);
  for (const name of ['README.md', 'CHANGELOG.md']) if (fs.existsSync(path.join(root, name))) docs.push(name);
  try {
    for (const name of fs.readdirSync(path.join(root, 'docs')).sort()) if (name.endsWith('.md')) docs.push(`docs/${name}`);
  } catch { /* no docs folder */ }
  return { code: code.sort(), docs };
}

const isBuiltin = spec => {
  if (spec.startsWith('node:')) {
    const name = spec.slice(5);
    return builtinModules.includes(name) || PREFIX_ONLY.has(name);
  }
  return builtinModules.includes(spec);
};
const isRelative = spec => spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../');

// Module names a line loads: require('x'), import('x'), import ... from 'x', export ... from 'x', import 'x'.
function specifiers(line) {
  const found = [];
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return found;
  for (const match of line.matchAll(/\b(?:require|import)\s*\(\s*(['"`])([^'"`]*)\1\s*\)/g)) found.push(match[2]);
  const from = line.match(/^\s*(?:(?:import|export)\b[^'"]*?\bfrom|\}\s*from)\s*(['"])([^'"]+)\1/);
  if (from) found.push(from[2]);
  const bare = line.match(/^\s*import\s*(['"])([^'"]+)\1/);
  if (bare) found.push(bare[2]);
  return found.filter(spec => !spec.includes('${'));
}

// True when the text, after an optional shebang, blank lines and comments, starts with 'use strict'.
function startsStrict(text) {
  let rest = text.replace(/^#!.*\n?/, '');
  for (;;) {
    const next = rest.replace(/^\s+/, '').replace(/^\/\/.*/, '').replace(/^\/\*[\s\S]*?\*\//, '');
    if (next === rest.replace(/^\s+/, '')) { rest = next; break; }
    rest = next;
  }
  return /^(['"])use strict\1/.test(rest);
}

function checkCode(rel, text, add) {
  const top = rel.split('/')[0];
  const shipped = top === 'bin' || top === 'lib';
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  lines.forEach((line, index) => {
    const at = index + 1;
    if (shipped) {
      for (const spec of specifiers(line)) {
        if (!isBuiltin(spec) && !isRelative(spec)) add(rel, at, 'imports', `only Node built-ins or relative paths may be loaded here, not "${spec}"`);
      }
      const marker = line.match(/\b(TODO|FIXME|XXX|HACK)\b/);
      if (marker) add(rel, at, 'marker', `${marker[1]} marker; write a plain comment that states the limitation`);
    }
    if (line.includes(EM_DASH)) add(rel, at, 'em-dash', 'em dash found; use a comma, colon or full stop');
    if (/[ \t]+$/.test(line)) add(rel, at, 'trailing-space', 'trailing whitespace');
    if (/^[ \t]*\t/.test(line)) add(rel, at, 'tab-indent', 'tab indentation; indent with spaces');
    if (top === 'test') {
      if (/(?:^|[;{}])\s*debugger\s*(?:;|$|\/\/)/.test(line)) add(rel, at, 'debugger', 'debugger statement');
      if (line.includes('.only(')) add(rel, at, 'only', 'a focused test (.only) would skip the rest of the suite');
    }
  });
  if (text.length > 0) {
    if (!text.endsWith('\n')) add(rel, lines.length, 'final-newline', 'file must end with a newline');
    else if (/\n\r?\n$/.test(text)) add(rel, lines.length - 1, 'final-newline', 'file must end with exactly one newline');
  }
  if (shipped && !rel.endsWith('.mjs') && !startsStrict(text)) {
    add(rel, 1, 'use-strict', "CommonJS files must start with 'use strict'");
  }
}

function checkDoc(rel, text, add) {
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.includes(EM_DASH)) add(rel, index + 1, 'em-dash', 'em dash found; use a comma, colon or full stop');
  });
}

// Runs `node --check` on every file, BATCH at a time, and resolves with each failure as { rel, line, message }.
function checkSyntax(root, files) {
  const failures = [];
  let next = 0;
  const one = rel => new Promise(resolve => {
    const child = spawn(process.execPath, ['--check', path.join(root, rel)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { failures.push({ rel, line: 1, message: `could not run the syntax check: ${error.code || 'error'}` }); resolve(); });
    child.on('close', status => {
      if (status !== 0) {
        const where = stderr.split('\n').map(l => l.match(/:(\d+)\s*$/)).find(Boolean);
        const error = stderr.match(/^\w*Error: (.*)$/m);
        failures.push({ rel, line: where ? Number(where[1]) : 1, message: error ? error[1] : 'does not parse' });
      }
      resolve();
    });
  });
  const worker = async () => { while (next < files.length) await one(files[next++]); };
  return Promise.all(Array.from({ length: Math.min(BATCH, files.length) }, worker)).then(() => failures);
}

function checkLogs(root, docs, add) {
  let base = '';
  if (fs.existsSync(path.join(root, '.git'))) {
    const options = { cwd: root, encoding: 'utf8' };
    const main = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'], options);
    if (main.status === 0) {
      base = main.stdout.trim();
      const mergeBase = spawnSync('git', ['merge-base', base, 'HEAD'], options);
      if (mergeBase.status === 0) base = mergeBase.stdout.trim();
      else if (mergeBase.status === 1 && execFileSync('git', ['rev-parse', '--is-shallow-repository'], options).trim() === 'true') {
        // The oldest visible branch snapshot predates every change we can verify.
        base = execFileSync('git', ['rev-list', '--first-parent', '--max-parents=0', 'HEAD'], options).trim();
        console.error('lint: shallow history hides the fork. Skipping archive changes before the first visible snapshot.');
      }
    }
  }
  for (const [kind, archive] of Object.entries(archives)) {
    const dir = 'changes/' + kind;
    for (const flags of base ? [[], ['--cached']] : []) {
      const diff = execFileSync('git', ['diff', ...flags, '--no-ext-diff', '--no-textconv', '--text', '--no-color', '--unified=0', base, '--', archive],
        { cwd: root, encoding: 'utf8' });
      // Permit only the initial link at the top while this change lands on main.
      const link = kind === 'lessons' ? '../' + dir : dir;
      const pointer = '+Add new entries in [' + dir + '/](' + link + '/).';
      const additions = diff.split(/\r?\n/).filter(line => line.startsWith('+')).slice(1);
      const initial = additions.length === 1 && additions[0] === pointer && /^@@ -0,0 \+1 @@/m.test(diff);
      if (additions.length && !initial) {
        add(archive, 1, 'archive', 'Put each new entry in ' + dir + '/<slug>.md');
        break;
      }
    }
    const folder = path.join(root, dir);
    if (!fs.existsSync(folder)) continue;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const rel = dir + '/' + entry.name;
      if (rel === 'changes/bugs/.gitkeep' && entry.isFile() && fs.statSync(path.join(root, rel)).size === 0) continue;
      if (!entry.isFile() || !/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(entry.name)) {
        add(rel, 1, 'entry', 'Use a short kebab-case name ending in .md');
        continue;
      }
      docs.push(rel);
      if (!fs.readFileSync(path.join(root, rel), 'utf8').trim()) add(rel, 1, 'entry', 'Write a non-empty entry');
    }
  }
}

async function lint(root) {
  const problems = [];
  const add = (rel, line, rule, message) => problems.push({ rel, line, rule, message });
  const { code, docs } = listFiles(root);
  checkLogs(root, docs, add);
  const readable = [];
  for (const rel of code) {
    let text;
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
    readable.push(rel);
    checkCode(rel, text, add);
  }
  for (const rel of docs) {
    try { checkDoc(rel, fs.readFileSync(path.join(root, rel), 'utf8'), add); } catch { /* removed while linting */ }
  }
  for (const failure of await checkSyntax(root, readable)) add(failure.rel, failure.line, 'syntax', failure.message);
  problems.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : a.line - b.line));
  return { problems, files: readable.length + docs.length };
}

if (require.main === module) {
  let root;
  try { root = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(2); }
  lint(root).then(({ problems, files }) => {
    for (const p of problems) console.log(`${p.rel}:${p.line} ${p.rule} ${p.message}`);
    if (problems.length) {
      console.error(`lint: ${problems.length} problem${problems.length === 1 ? '' : 's'}`);
      process.exitCode = 1;
    } else console.error(`lint: ${files} files ok`);
  }, error => { console.error(`lint: could not run (${error.code || 'error'})`); process.exitCode = 2; });
}

module.exports = { lint };
