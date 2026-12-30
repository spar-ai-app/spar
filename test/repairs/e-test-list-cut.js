'use strict';
// The player note says when spar cut the list of test files, even if the note shows no example.
const assert = require('node:assert/strict');
const { committedFiles, parseTestCommands, testRules } = require('../../lib/test-command');

const S = 'spar stopped listing test commands because the list reached its size limit.';
const F = 'spar stopped looking for test files because it reached the folder limit.';
const Pth = 'spar stopped keeping test file paths because it reached the path limit.';

const N = 'Tests: Claude may run `node --test` in this match. Run it as one plain command without cd, pipes or variables. ' +
  'Only these exact lines are allowed. Any other flag, argument or test command is refused. If a check needs another line, ' +
  'name that line in your answer, so the user can allow it with --test-command, repeating it for every line to keep.';
const A = N.replace('.', ', whole or for one existing test file, such as `node --test test0000.js`.')
  .replace('Only these exact lines', 'Only these exact lines, or the same form for another committed test file,');
const B = A.replace('one existing test file', 'some committed test files')
  .replace('another committed test file', 'some committed test files');

// Names with the numbers first to last, both included.
const series = (first, last, width, name) =>
  Array.from({ length: last - first + 1 }, (_, i) => name(String(first + i).padStart(width, '0')));
const J = series(0, 1599, 4, n => `test${n}.js`);
const D = last => series(1, last, 4, n => `d${n}/readme.txt`);
const texts = last => series(0, last, 5, n => `test${n}.txt`);
const vendored = last => series(0, last, 5, n => `vendor/test${n}.txt`);

const R = ['Bash(node --test)'];
const T = [...R, ...J.map(file => `Bash(node --test ${file})`)];

const committed = names => committedFiles(names.map(name => `100644 blob ${'0'.repeat(40)}\t${name}\0`).join(''), '');
const run = (paths, command = 'node --test') => testRules({ commands: parseTestCommands(command) }, paths);
const check = (label, paths, rules, ...note) => {
  const got = run(paths);
  assert.deepEqual(got.rules, rules, `${label}: rules`);
  assert.equal(got.note, note.join(' '), `${label}: note`);
};

// The size limit. Example 2 comes first, because the old code fails there.
check('example 2', [...J, 'test1600.js'], T, B, S);
check('example 1', J, T, A);

// The folder limit, alone and together with the size limit.
check('example 3', D(1999), R, N);
check('example 4', D(2000), R, N, F);
check('example 5', [...J, ...D(1998), 'e/test.js', 'f/readme.txt'], T, B, F, S);
check('example 6', [...J, ...D(1998), 'e/test.js', 'e/sub/readme.txt'], T, B, F, S);
check('example 7', [...J, ...D(1998), 'e/test.js'], T, B, S);
check('example 8', [...J, 'test1600.js', ...D(2000)], T, B, S);
// Go lists folders instead of files, through the same traversal.
const go = run(D(2000), 'go test ./...');
assert.deepEqual(go.rules, ['Bash(go test ./...)'], 'go: rules');
assert.equal(go.note, `${run(D(1999), 'go test ./...').note} ${F}`, 'go: note');

// The path limit. The signal belongs to the returned array only and leaves no mark on it.
check('example 9', committed(texts(19999)), R, N);
const full = committed(texts(20000));
check('example 10', full, R, N, Pth);
check('example 10, copy', [...full], R, N);
assert.deepEqual(full, texts(19999));
assert.deepEqual(Object.getOwnPropertyNames(full), [...Array.from({ length: 20000 }, (_, i) => String(i)), 'length']);
assert.deepEqual(Object.getOwnPropertySymbols(full), []);

const both = [...texts(19999), ...vendored(19999)];
check('example 11', committed([...both, 'lib/x.js']), R, N, Pth);
check('example 11, nothing unread', committed(both), R, N);
check('example 12', committed([...vendored(20000), ...J, 'test1600.js']), T, B, Pth, S);

// No command, or none that takes files: the path limit changes nothing for the players.
const none = testRules({ commands: [] }, full);
assert.deepEqual(none.rules, [], 'example 13: rules');
assert.equal(none.note, 'Tests: spar found no test command in this project, so Claude cannot run its tests in this match. ' +
  'Say plainly which checks could not be run.', 'example 13: note');
const make = run(full, 'make test');
assert.deepEqual(make.rules, ['Bash(make test)'], 'example 14: rules');
assert.equal(make.note, run([], 'make test').note, 'example 14: note');
