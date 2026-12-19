'use strict';
// Tests for scripts/lint.js. Each rule gets a small temporary project with one violation,
// and clean code is shown to pass.
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');

const LINT = path.join(__dirname, '..', 'scripts', 'lint.js');
const DASH = String.fromCharCode(0x2014);
const ONLY = '.on' + 'ly(';
const DEBUGGER = 'debug' + 'ger';
const MARK = word => word.toUpperCase();

// Writes the given files into a fresh folder, runs the lint on it and returns its exit code and lines.
function lintProject(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-lint-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    const result = spawnSync(process.execPath, [LINT, '--root', root], { encoding: 'utf8', timeout: 60000 });
    assert.equal(result.error, undefined, String(result.error));
    return { status: result.status, lines: result.stdout.split('\n').filter(Boolean), stderr: result.stderr };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const CLEAN = "'use strict';\nconst fs = require('fs');\nmodule.exports = fs;\n";
const caught = (files, expected) => {
  const result = lintProject(files);
  assert.equal(result.status, 1, `expected exit 1 for ${expected}, got ${result.status}: ${result.lines.join(' | ')}`);
  assert.ok(result.lines.some(line => line === expected || line.startsWith(`${expected} `)),
    `expected a line starting with "${expected}", got: ${result.lines.join(' | ')}`);
  return result;
};
const passes = (files, why) => {
  const result = lintProject(files);
  assert.equal(result.status, 0, `${why}: ${result.lines.join(' | ')} ${result.stderr}`);
  assert.deepEqual(result.lines, [], why);
};

module.exports = ok => {
  passes({
    'bin/a.js': `#!/usr/bin/env node\n'use strict';\n// notes\nrequire('node:path');\nrequire('./b');\n`,
    'lib/b.js': CLEAN + "require('../lib/b');\nrequire('node:sqlite');\nrequire('fs/promises');\n",
    'scripts/c.js': CLEAN.replace("'fs'", "'left-pad'") + `// ${MARK('todo')} allowed outside bin and lib\n`,
    'test/d.js': CLEAN,
    'test/e.mjs': "import fs from 'node:fs';\nexport default fs;\n",
  }, 'clean code and allowed imports');
  ok('lint: clean code passes and prints nothing');

  const bad = caught({ 'lib/bad.js': "'use strict';\nconst x = ;\n" }, 'lib/bad.js:2 syntax');
  assert.equal(bad.lines.length, 1);
  caught({ 'test/bad.mjs': 'const x = ;\n' }, 'test/bad.mjs:1 syntax');
  ok('lint: syntax errors are reported with the file and line');

  caught({ 'lib/a.js': "'use strict';\nrequire('left-pad');\n" }, 'lib/a.js:2 imports');
  caught({ 'bin/a.js': "'use strict';\nconst x = require(\"@scope/thing\");\n" }, 'bin/a.js:2 imports');
  caught({ 'lib/a.mjs': "import lodash from 'lodash';\n" }, 'lib/a.mjs:1 imports');
  caught({ 'lib/a.js': "'use strict';\nconst x = import('lodash');\n" }, 'lib/a.js:2 imports');
  caught({ 'lib/a.js': "'use strict';\nconst x = require('/abs/path');\n" }, 'lib/a.js:2 imports');
  caught({ 'lib/a.js': "'use strict';\nrequire('sqlite');\n" }, 'lib/a.js:2 imports');
  passes({ 'test/a.js': "'use strict';\nrequire('left-pad');\n" }, 'tests may use any module');
  passes({ 'lib/a.js': "'use strict';\n// require('left-pad') is only a comment\n" }, 'comments are not imports');
  ok('lint: bin and lib may only require built-ins or relative paths');

  caught({ 'lib/a.js': `'use strict';\n// a ${DASH} b\n` }, 'lib/a.js:2 em-dash');
  caught({ 'README.md': `# Title\n\nA ${DASH} B\n` }, 'README.md:3 em-dash');
  caught({ 'CHANGELOG.md': `${DASH}\n` }, 'CHANGELOG.md:1 em-dash');
  caught({ 'docs/GUIDE.md': `ok\n${DASH}\n` }, 'docs/GUIDE.md:2 em-dash');
  caught({ 'scripts/a.js': `'use strict';\n// a ${DASH} b\n` }, 'scripts/a.js:2 em-dash');
  caught({ 'test/a.js': `'use strict';\n// a ${DASH} b\n` }, 'test/a.js:2 em-dash');
  ok('lint: em dashes are caught in code and docs');

  for (const word of ['todo', 'fixme', 'xxx', 'hack']) {
    caught({ 'lib/a.js': `'use strict';\n// ${MARK(word)}: later\n` }, 'lib/a.js:2 marker');
  }
  caught({ 'bin/a.js': `'use strict';\n/* ${MARK('todo')} */\n` }, 'bin/a.js:2 marker');
  passes({ 'lib/a.js': "'use strict';\nconst todos = 1; // hack-free, see Xxx\n", 'test/a.js': `// ${MARK('todo')}\n` },
    'markers are only banned in bin and lib');
  ok('lint: TODO, FIXME, XXX and HACK markers are caught in bin and lib');

  caught({ 'lib/a.js': "'use strict';\nconst x = 1; \n" }, 'lib/a.js:2 trailing-space');
  caught({ 'test/a.js': "'use strict';\nconst x = 1;\t\n" }, 'test/a.js:2 trailing-space');
  caught({ 'scripts/a.js': "'use strict';\nfunction f() {\n\treturn 1;\n}\n" }, 'scripts/a.js:3 tab-indent');
  caught({ 'lib/a.js': "'use strict';\nconst x = 1;" }, 'lib/a.js:2 final-newline');
  caught({ 'lib/a.js': "'use strict';\nconst x = 1;\n\n" }, 'lib/a.js:3 final-newline');
  passes({ 'lib/a.js': "'use strict';\nconst x = 'a\\tb';\r\nconst y = 2;\r\n" }, 'CRLF line endings and escaped tabs are fine');
  ok('lint: whitespace, tabs and the final newline are checked');

  caught({ 'test/a.js': `'use strict';\n${DEBUGGER};\n` }, 'test/a.js:2 debugger');
  caught({ 'test/a.js': `'use strict';\ndescribe${ONLY}'x', () => {});\n` }, 'test/a.js:2 only');
  caught({ 'test/a.js': `'use strict';\nit${ONLY}'x', () => {});\n` }, 'test/a.js:2 only');
  passes({ 'lib/a.js': `'use strict';\nconst x = 'not a ${DEBUGGER} statement';\nset${ONLY}1);\n` },
    'debugger and only are checked in test only');
  ok('lint: debugger statements and focused tests are caught in test');

  caught({ 'lib/a.js': 'const x = 1;\n' }, 'lib/a.js:1 use-strict');
  caught({ 'bin/a.cjs': 'const x = 1;\n' }, 'bin/a.cjs:1 use-strict');
  caught({ 'lib/a.js': "#!/usr/bin/env node\nconst x = 1;\n" }, 'lib/a.js:1 use-strict');
  passes({
    'lib/a.js': "#!/usr/bin/env node\n// one\n/* two\n   three */\n\n'use strict';\nconst x = 1;\n",
    'lib/b.mjs': 'export const x = 1;\n',
    'test/d.js': 'const x = 1;\n',
  }, 'use strict after a shebang and comments, and not needed for .mjs modules or tests');
  ok("lint: CommonJS files in bin and lib must start with 'use strict'");

  caught({ 'lib/a.js': "'use strict';\nfs.appendFileSync(path.join(os.homedir(), '.spar', 'anthropic-spend.log'), line);\n" },
    'lib/a.js:2 audit-append');
  caught({ 'lib/a.js': "'use strict';\nfs.appendFileSync(\n  paths.log, line);\n" }, 'lib/a.js:2 audit-append');
  caught({ 'lib/a.js': "'use strict';\nconst file = path.join(dir, 'audit.jsonl');\nfs.appendFileSync(file, line);\n" },
    'lib/a.js:3 audit-append');
  caught({ 'lib/a.js': "'use strict';\nconst fd = fs.openSync(\n  paths.log, 'a');\nfs.writeSync(\n  fd, line);\n" },
    'lib/a.js:4 audit-append');
  caught({ 'lib/a.js': "'use strict';\nconst fs = require('fs');\nfs.appendFileSync(path.join(dir, 'spend.log'), x);\n" }, 'lib/a.js:3 audit-append');
  caught({ 'lib/remote/a.js': "'use strict';\nfs.writeFileSync(auditFile, x, { flag: 'a' });\n" }, 'lib/remote/a.js:2 audit-append');
  caught({ 'bin/a.js': "'use strict';\nfs.createWriteStream('audit.jsonl', { flags: 'a' });\n" }, 'bin/a.js:2 audit-append');
  caught({ 'lib/a.js': "'use strict';\nfs.writeSync(log, line);\nlog = openPrivate(paths.log, O_WRONLY | O_APPEND);\n" },
    'lib/a.js:2 audit-append');
  caught({ 'lib/a.js': "'use strict';\nconst auditFd = fs.openSync(auditFile, 'a');\nfs.writeSync(auditFd, line);\n" },
    'lib/a.js:3 audit-append');
  passes({
    'lib/audit-chain.js': "'use strict';\nconst fs = require('fs');\nfs.writeSync(fd, 'spend.log');\n",
    'lib/b.js': "'use strict';\nconst fd = fs.openSync(auditFile, 'r');\nfs.writeSync(fd, x);\nrequire('./audit-chain').append(paths.log, {}, log);\n",
    'test/c.js': "'use strict';\nfs.appendFileSync('audit.jsonl', x);\n",
  }, 'only lib/audit-chain.js writes chained logs; reads, chained appends and tests are fine');
  ok('lint: raw appends to chained audit logs are refused outside lib/audit-chain.js');

  passes({
    'lib/node_modules/dep/index.js': "const x = ;\t\n",
    'test/fixtures/bad.js': `${DEBUGGER};\t\n`,
    'lib/readme.txt': `${DASH}\n`,
  }, 'node_modules, test/fixtures and other file types are skipped');
  ok('lint: node_modules, test/fixtures and non-JavaScript files are skipped');

  const many = {};
  for (let i = 0; i < 30; i++) many[`lib/f${i}.js`] = CLEAN;
  many['lib/f17.js'] = 'const x = ;\n';
  const batch = caught(many, 'lib/f17.js:1 syntax');
  assert.equal(batch.lines.filter(line => line.includes(' syntax ')).length, 1);
  ok('lint: many files are checked in batches and the one bad file is found');

  const lines = lintProject({ 'lib/a.js': `const x = 1; \n// ${MARK('todo')}\n`, 'README.md': DASH + '\n' }).lines;
  assert.ok(lines.every(line => /^\S+:\d+ [a-z-]+ \S/.test(line)), lines.join(' | '));
  assert.ok(lines.length >= 4, lines.join(' | '));
  ok('lint: every problem is one line shaped path:line rule message');
};
