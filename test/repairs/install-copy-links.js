'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
process.env.HOME = base;
process.env.USERPROFILE = base;
let symlinks = true;
try {
  fs.symlinkSync('probe-target', path.join(base, 'probe-link'));
  fs.rmSync(path.join(base, 'probe-link'));
} catch (error) {
  if (process.platform === 'win32' && error.code === 'EPERM') symlinks = false;
  else throw error;
}
const { copyInstall } = require('../../lib/hub/install-copy.js');
function makeRoot(name, setup) {
  const root = path.join(base, name);
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  setup(root);
  return root;
}
function readCopy(copy, rel) {
  const target = path.join(copy, rel);
  assert.ok(fs.existsSync(target), `missing copied ${rel}`);
  return fs.readFileSync(target, 'utf8');
}
// Ordinary regular file copies unchanged.
{
  const root = makeRoot('plain', (r) => fs.writeFileSync(path.join(r, 'lib', 'plain.js'), 'plain'));
  const copy = copyInstall(root, () => true);
  assert.equal(readCopy(copy, path.join('lib', 'plain.js')), 'plain');
}
if (symlinks) {
  // Symlink to a regular file copies target content.
  {
    const root = makeRoot('link', (r) => {
      fs.writeFileSync(path.join(r, 'lib', 'real.js'), 'x');
      fs.symlinkSync('real.js', path.join(r, 'lib', 'link.js'));
    });
    const copy = copyInstall(root, () => true);
    assert.equal(readCopy(copy, path.join('lib', 'link.js')), 'x');
    assert.equal(readCopy(copy, path.join('lib', 'real.js')), 'x');
  }
  // Symlink to a directory copies recursively.
  {
    const root = makeRoot('linkdir', (r) => {
      fs.mkdirSync(path.join(r, 'lib', 'realdir'));
      fs.writeFileSync(path.join(r, 'lib', 'realdir', 'inner.js'), 'inner');
      fs.symlinkSync('realdir', path.join(r, 'lib', 'linkdir'));
    });
    const copy = copyInstall(root, () => true);
    assert.equal(readCopy(copy, path.join('lib', 'linkdir', 'inner.js')), 'inner');
  }
  // Broken symlink is skipped, not an error.
  {
    const root = makeRoot('broken', (r) => {
      fs.writeFileSync(path.join(r, 'lib', 'real.js'), 'x');
      fs.symlinkSync('missing.js', path.join(r, 'lib', 'broken.js'));
    });
    const copy = copyInstall(root, () => true);
    assert.equal(readCopy(copy, path.join('lib', 'real.js')), 'x');
    assert.ok(!fs.existsSync(path.join(copy, 'lib', 'broken.js')), 'broken.js must not be copied');
  }
  // A symlinked directory that loops back must throw ELOOP.
  {
    const root = makeRoot('self', (r) => {
      fs.symlinkSync('.', path.join(r, 'lib', 'self'));
    });
    assert.throws(() => copyInstall(root, () => true), (error) => error.code === 'ELOOP');
  }
  // A symlinked file pointing outside the install must throw ELOOP.
  {
    const outside = path.join(base, 'outside.js');
    fs.writeFileSync(outside, 'outside');
    const root = makeRoot('linkfile-outside', (r) => {
      fs.symlinkSync(outside, path.join(r, 'lib', 'out.js'));
    });
    assert.throws(() => copyInstall(root, () => true), (error) => error.code === 'ELOOP');
  }
  // lib itself being a symlink to a folder outside the install must throw ELOOP.
  {
    const outsideDir = path.join(base, 'outside-lib');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'inner.js'), 'inner');
    const root = makeRoot('lib-outside', () => {});
    fs.rmSync(path.join(root, 'lib'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(root, 'lib'), 'dir');
    assert.throws(() => copyInstall(root, () => true), (error) => error.code === 'ELOOP');
  }
}
