'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

const playersPath = require.resolve('../../lib/players');
require.cache[playersPath] = { id: playersPath, filename: playersPath, loaded: true, exports: { privateWindowsAcl() {} } };
const { checkWindowsFile } = require('../../lib/hub/windows-file');

const good = { isFile: () => true, nlink: 1n, dev: 1n, ino: 1n, birthtimeNs: 1n };
const realLstat = fs.lstatSync;
const err = (code) => Object.assign(new Error(code), { code });

function withLstat(impl, fn) {
  fs.lstatSync = impl;
  try { fn(); } finally { fs.lstatSync = realLstat; }
}

let calls = 0;
withLstat(() => {
  calls++;
  if (calls <= 2) throw err('EPERM');
  return good;
}, () => {
  calls = 0;
  assert.doesNotThrow(() => checkWindowsFile('x', 'BAD'));
  assert.equal(calls, 4);
});

calls = 0;
withLstat(() => {
  calls++;
  if (calls === 1) throw err('EPERM');
  if (calls === 2) return good;
  return { ...good, nlink: 2n };
}, () => {
  assert.throws(() => checkWindowsFile('x', 'BAD'), { message: 'BAD' });
  assert.equal(calls, 3);
});

calls = 0;
withLstat(() => { calls++; throw err('EACCES'); }, () => {
  assert.throws(() => checkWindowsFile('x', 'BAD'), { message: 'BAD' });
  assert.equal(calls, 3);
});

calls = 0;
withLstat(() => { calls++; throw err('ENOENT'); }, () => {
  assert.throws(() => checkWindowsFile('x', 'BAD'), (e) => e.code === 'ENOENT');
  assert.equal(calls, 1);
});

calls = 0;
withLstat(() => { calls++; return good; }, () => {
  assert.doesNotThrow(() => checkWindowsFile('x', 'BAD'));
  assert.equal(calls, 2);
});
