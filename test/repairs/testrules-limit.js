'use strict';
const assert = require('node:assert/strict');
const { committedFiles } = require('../../lib/test-command.js');

const tree = entries => entries.map(entry => `100644 blob x\t${entry}`).join('\0') + '\0';

// (1) Ordinary valid input goes through and is returned in order.
assert.deepEqual(committedFiles(tree(['test/a.js', 'test/b.js']), ''), ['test/a.js', 'test/b.js']);

// (2) Excluded entries after 20,000 ordinary entries are still collected.
const ordinary = Array.from({ length: 20000 }, (_, i) => `test/f${String(i).padStart(5, '0')}.js`);
const got2 = committedFiles(tree([...ordinary, '.hidden/test-a.js', '.hidden/test-b.js']), '');
assert.equal(got2.length, 20002);
assert.deepEqual(got2.slice(0, 20000), ordinary);
assert.deepEqual(got2.slice(20000), ['.hidden/test-a.js', '.hidden/test-b.js']);

// (3) Each list is capped at 20,000; the first 20,000 excluded entries win.
const excluded = Array.from({ length: 20001 }, (_, i) => `.hidden/test-${String(i).padStart(5, '0')}.js`);
const got3 = committedFiles(tree([...ordinary, ...excluded]), '');
assert.equal(got3.length, 40000);
assert.deepEqual(got3.slice(0, 20000), ordinary);
assert.deepEqual(got3.slice(20000), excluded.slice(0, 20000));
