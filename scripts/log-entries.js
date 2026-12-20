'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const archives = { changelog: 'CHANGELOG.md', bugs: 'BUGS.md', lessons: 'docs/LESSONS.md' };

function entries(root, kind) {
  const dir = 'changes/' + kind;
  if (!fs.existsSync(path.join(root, dir))) return [];
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true })
    .filter(file => file.isFile() && file.name.endsWith('.md'))
    .map(file => dir + '/' + file.name);
}

function combined(root, kind) {
  const files = entries(root, kind);
  // A checkout resets file times. Use the commits that added the files when available.
  const added = new Map();
  if (files.length) {
    let history = '';
    try {
      history = execFileSync('git', ['log', '--format=%ct', '--name-only', '--diff-filter=A', '--', 'changes/' + kind],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { /* A source download may have no Git history. */ }
    let time;
    for (const line of history.split('\n')) {
      if (/^\d+$/.test(line)) time = Number(line);
      else if (line && !added.has(line)) added.set(line, time);
    }
  }
  const times = new Map(files.map(file => [file, added.has(file) ? added.get(file) : fs.statSync(path.join(root, file)).mtimeMs]));
  files.sort((a, b) => Number(added.has(a)) - Number(added.has(b)) || times.get(b) - times.get(a) || a.localeCompare(b));
  return [...files, archives[kind]].map(file => fs.readFileSync(path.join(root, file), 'utf8').trimEnd()).join('\n\n');
}

if (require.main === module) {
  const kind = process.argv[2];
  if (process.argv.length !== 3 || !Object.hasOwn(archives, kind)) {
    console.error('Usage: node scripts/log-entries.js changelog|bugs|lessons');
    process.exitCode = 1;
  } else {
    console.log(combined(process.cwd(), kind));
  }
}

module.exports = { archives, combined };
