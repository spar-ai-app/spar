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
// debugger, only, use-strict, audit-append. See docs/CODING.md.
const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');
const { spawn } = require('child_process');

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
  if (shipped) checkAuditAppends(rel, lines, add);
  if (text.length > 0) {
    if (!text.endsWith('\n')) add(rel, lines.length, 'final-newline', 'file must end with a newline');
    else if (/\n\r?\n$/.test(text)) add(rel, lines.length - 1, 'final-newline', 'file must end with exactly one newline');
  }
  if (shipped && !rel.endsWith('.mjs') && !startsStrict(text)) {
    add(rel, 1, 'use-strict', "CommonJS files must start with 'use strict'");
  }
}

// Chained audit logs are written only by lib/audit-chain.js. docs/DESIGN.md lists every log writer in lib.
// Scan across line breaks, keeping the starting line of each write for diagnostics.
const CHAINED = /audit\.jsonl|spend\.log|\bauditFile\b|\bpaths\.log\b/;
const PATH_ALIAS = /\b(?:const|let|var)\s+([\w$]+)\s*=\s*((?:path\.(?:join|resolve)\(|['"`]|auditFile\b|paths\.log\b)[^;]*)/g;
const WRITE_OPEN = /\b([\w$]+)\s*=\s*(?:await\s+)?(?:fs\.(?:promises\.)?)?(?:openSync|openPrivate|open)\s*\(([^;]+)/g;
const WRITE_FLAGS = /O_APPEND|O_WRONLY|O_RDWR|['"][aw]x?\+?['"]/;
const RAW_WRITE = /\b(?:appendFileSync|appendFile|createWriteStream|writeFileSync|writeFile|writeSync|writevSync|writev|write)\s*\(\s*(?=([^;]*))/g;

function checkAuditAppends(rel, lines, add) {
  if (rel === 'lib/audit-chain.js') return;
  const code = lines.map(line => (/^\s*(?:\/\/|\*|\/\*)/.test(line) ? '' : line)).join('\n');
  const targets = new Set();
  for (const [, name, value] of code.matchAll(PATH_ALIAS)) {
    if (CHAINED.test(value)) targets.add(name);
  }
  const chained = args => CHAINED.test(args) || targets.has(args.match(/^\s*([\w$]+)\s*[,)]/)?.[1]);
  for (const [, name, args] of code.matchAll(WRITE_OPEN)) {
    if (chained(args) && WRITE_FLAGS.test(args)) targets.add(name);
  }
  for (const match of code.matchAll(RAW_WRITE)) {
    if (chained(match[1])) {
      const line = code.slice(0, match.index).split('\n').length;
      add(rel, line, 'audit-append', 'write chained audit logs only through append in lib/audit-chain.js');
    }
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

async function lint(root) {
  const problems = [];
  const add = (rel, line, rule, message) => problems.push({ rel, line, rule, message });
  const { code, docs } = listFiles(root);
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
