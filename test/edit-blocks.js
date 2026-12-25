'use strict';
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os');
const { execFileSync } = require('child_process');
const { parseBlocks, applyBlocks, diffOfBlocks } = require('../lib/local-code');

const START = '<<<<<<< SEARCH', MIDDLE = '=======', END = '>>>>>>> REPLACE';
const lines = (...all) => all.join('\n');
const block = (search, replace, name = 'edit') => ({ path: name, search, replace });

function parsing() {
  const plain = lines(START, 'edit', MIDDLE, 'changed', END);
  const expected = [block(['edit'], ['changed'])];
  assert.deepEqual(parseBlocks(lines('Why', 'edit', plain, 'Done')), { blocks: expected, explanation: 'Why\nDone' });
  for (const text of [
    lines('```', 'edit', plain, '```'),
    lines('edit', '```js', plain, '```'),
    lines('edit  ', START + ' ', 'edit', MIDDLE + '\t', 'changed', END + ' '),
    lines('edit', plain).replaceAll('\n', '\r\n'),
  ]) assert.deepEqual(parseBlocks(text), { blocks: expected, explanation: '' });
  assert.equal(parseBlocks('```diff\n--- a/edit\n+++ b/edit\n@@ -1 +1 @@\n-edit\n+changed\n```'), null);
  assert.equal(parseBlocks(lines('Setext', MIDDLE)), null);
  assert.deepEqual(parseBlocks(lines('edit', START, 'edit', MIDDLE, '```js', 'x', '```', END)).blocks, [block(['edit'], ['```js', 'x', '```'])]);
  assert.deepEqual(parseBlocks(lines('edit', START, MIDDLE, END)).blocks, [block([], [])]);
  assert.deepEqual(parseBlocks(lines('edit', plain, 'old', plain)).blocks, [...expected, block(['edit'], ['changed'], 'old')]);
  ok('edit blocks: plain and fenced replies give the same blocks, and a diff is no block');

  for (const [text, message] of [
    [plain, /Block 1.*path/],
    [lines('', plain), /Block 1.*path/],
    [lines('edit', '```', '```', plain), /Block 1.*path/],
    [lines('edit', plain, plain), /Block 2.*path/],
    [lines('edit', START, 'edit', 'changed', END), /Block 1.*marker/],
    [lines('edit', START, 'edit'), /Block 1.*not finished/],
    [lines('edit', START, 'edit', MIDDLE, 'changed'), /Block 1.*not finished/],
    [lines('edit', START, 'edit', MIDDLE, 'changed', MIDDLE, 'more', END), /Block 1.*marker/],
    [lines('edit', START, 'edit', START, MIDDLE, 'changed', END), /Block 1.*marker/],
    [lines('edit', START, 'edit', MIDDLE, START, 'changed', END), /Block 1.*marker/],
    [lines(MIDDLE, 'edit', plain), /marker/],
    [lines('edit', plain, END), /marker/],
    [lines('edit', plain, '```diff', '--- a/old', '+++ b/old', '@@ -1 +1 @@', '-old', '+new', '```'), /^Error: Use edit blocks or one diff, not both$/],
    [lines('edit', START, 'edit', MIDDLE, 'a\rb', END), /carriage return/],
    [lines('edit', START, 'edit', MIDDLE, 'a\0b', END), /Expected UTF-8 text/],
  ]) assert.throws(() => parseBlocks(text), message, JSON.stringify(text));
  ok('edit blocks: an incomplete, unordered or mixed reply is refused');
}

function matching() {
  const apply = (before, ...blocks) => applyBlocks(blocks, name => name === 'edit' ? before : null).get(blocks[0].path).after;
  const base = 'a\nb\na\nc\n';
  assert.throws(() => apply(base, block(['b'], ['B']), block(['a'], ['A'])),
    { message: 'Block 2: the SEARCH text must occur exactly once, but occurs 2 times in edit', brief: /^Block 2: .* 2 times in a file of the diff\.$/ });
  assert.throws(() => apply(base, block(['z'], ['Z'])), /Block 1: .* 0 times in edit/);
  assert.throws(() => apply(base, block(['a', 'b'], ['x']), block(['b', 'a'], ['y'])), /Block 2: overlaps another block in edit/);
  assert.equal(apply(base, block(['b'], ['B']), block(['c'], ['C'])), 'a\nB\na\nC\n');
  assert.equal(apply(base, block(['c'], ['C']), block(['a', 'b'], ['x', 'y', 'z'])), 'x\ny\nz\na\nC\n');
  assert.equal(apply(base, block(['a', 'b'], ['b']), block(['a', 'c'], ['a'])), 'b\na\n', 'touching blocks, all against the original');
  assert.throws(() => apply('a\na\na\n', block(['a', 'a'], ['b'])), /2 times/);
  assert.throws(() => apply('x = 10\n', block(['x = 1'], ['x = 2'])), /0 times/);
  assert.throws(() => apply(base, block(['b '], ['B'])), /0 times/);
  assert.throws(() => apply(base, block(['b'], ['b'])), /Block 1: changes nothing in edit/);
  assert.throws(() => apply(base, block(['b'], ['B'], 'gone')), { message: 'Block 1: SEARCH needs an existing file, but there is no gone', brief: /^[^]*(?<!gone)$/ });
  assert.equal(apply('edit', block(['edit'], [])), '', 'the file stays and is empty');
  ok('edit blocks: whole lines must occur exactly once in the original file');

  assert.equal(apply(null, block([], ['new'])), 'new\n');
  assert.equal(apply(null, block(['', ' '], ['new', 'file'])), 'new\nfile\n');
  assert.deepEqual(applyBlocks([block([], ['new'], 'new')], () => null).get('new'), { before: null, after: 'new\n' });
  assert.throws(() => apply(base, block([], ['new'])), /Block 1: an empty SEARCH needs a new path, but there is already edit/);
  assert.throws(() => apply(null, block([], ['new']), block([], ['more'])), /Block 2: an empty SEARCH needs a new path/);
  assert.throws(() => apply(null, block([], ['new']), block(['new'], ['more'])), /Block 2: SEARCH needs an existing file/);
  assert.throws(() => apply(null, block([], [])), /Block 1: .*REPLACE/);
  ok('edit blocks: an empty SEARCH creates one new file only');

  assert.equal(apply('one\r\ntwo', block(['two'], ['TWO'])), 'one\r\nTWO');
  assert.equal(apply('one\r\ntwo\r\n', block(['one'], ['1', '2'])), '1\r\n2\r\ntwo\r\n');
  for (const mixed of ['one\r\ntwo\n', 'one\ntwo\r\n', 'one\rtwo', 'one\r\r\ntwo\r\n']) {
    assert.throws(() => apply(mixed, block(['two'], ['TWO'])), /^Error: Block 1: mixed line endings in edit$/);
  }
  for (const [before, search, replace] of [['a\nb', ['b'], ['']], ['a\nb', ['b'], ['x', '']], ['a\n\nb', ['b'], []]]) {
    assert.throws(() => apply(before, block(search, replace)), /^Error: Block 1: .*final line break.*fenced diff/);
  }
  assert.equal(apply('a\nb', block(['a'], [''])), '\nb');
  assert.equal(apply('a\n\nb\n', block([''], ['x'])), 'a\nx\nb\n');
  assert.throws(() => apply('a\nb\n', block([''], ['x'])), /0 times/);
  assert.throws(() => apply('a\n\n\nb\n', block([''], ['x'])), /2 times/);
  ok('edit blocks: line endings and the final line break stay, and mixed endings are refused');
}

async function diffs() {
  const temps = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('spar-blocks-')).sort();
  const before = temps();
  const crlf = await diffOfBlocks(new Map([['edit', { before: 'one\r\ntwo', after: 'one\r\nTWO' }]]));
  assert.equal(crlf, 'diff --git a/edit b/edit\n--- a/edit\n+++ b/edit\n@@ -1,2 +1,2 @@\n one\r\n-two\n\\ No newline at end of file\n+TWO\n\\ No newline at end of file\n');

  // The line above the hunk is what Git prints after the second @@, cut in the middle of a character.
  const long = 'x' + 'é'.repeat(60), body = lines(long, ' 1', ' 2', ' 3', ' 4', ' 5', '');
  const files = new Map([
    ['my file.txt', { before: body, after: body.replace(' 5', '@@ 5') }],
    ['src/new.txt', { before: null, after: 'new\n' }],
    ['empty', { before: 'gone\n', after: '' }],
  ]);
  const diff = await diffOfBlocks(files);
  assert(diff.split('\n').includes('+++ b/my file.txt'), diff);
  assert(diff.includes('diff --git a/src/new.txt b/src/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.txt\n@@ -0,0 +1 @@\n+new\n'), diff);
  assert(diff.split('\n').filter(line => line.startsWith('@@ ')).every(line => /^@@ [-+,\d ]+ @@$/.test(line)), diff);
  await assert.rejects(diffOfBlocks(new Map([['edit', { before: 'same\n', after: 'same\n' }]])), /No changes for edit/);
  assert.deepEqual(temps(), before, 'the temporary folders are gone');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-edit-blocks-'));
  try {
    const git = (args, input) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: dir, input, encoding: 'utf8' });
    git(['init', '-q']);
    for (const [name, { before: text }] of files) if (text !== null) fs.writeFileSync(path.join(dir, name), text);
    git(['apply', '--check', '-'], diff);
    git(['apply', '-'], diff);
    for (const [name, { after }] of files) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), after);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  ok('edit blocks: Git builds a diff that applies, also for a name with a space');
}

let ok;
module.exports = async report => {
  ok = report;
  parsing();
  matching();
  await diffs();
};

if (require.main === module) module.exports(console.log).catch(error => { console.error(error); process.exitCode = 1; });
