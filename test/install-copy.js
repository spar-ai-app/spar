'use strict';

// The private copy of the installed files that a worker runs from: what is in it, who holds it, and
// when it is removed. A small made-up install and a home folder of its own; no worker starts here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { installChanged, folder, copyInstall, workerRoot, startFrom, handOver, hold, sweep } = require('../lib/hub/install-copy');

const minute = 60 * 1000;

function files(root) {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.relative(root, path.join(entry.parentPath ?? entry.path, entry.name))).sort();
}

module.exports = function testInstallCopy(ok = console.log) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-install-copy-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = path.join(root, 'home');
  try {
    fs.mkdirSync(process.env.HOME, { mode: 0o700 });
    const install = path.join(root, 'spar install');
    const put = (name, content) => {
      const file = path.join(install, ...name.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    put('package.json', '{"version":"1.0.0"}');
    put('bin/spar.js', "'use strict';\n");
    put('lib/a.js', '// one\n');
    put('lib/hub/deep/b.json', '{}');
    put('lib/player.sb', Buffer.from([0, 255, 13, 10]));
    const holders = copy => fs.readdirSync(path.join(copy, 'holders')).sort();

    const copy = copyInstall(install, () => true);
    assert.equal(path.dirname(copy), folder());
    assert.deepEqual(files(copy).filter(name => !name.startsWith('holders')), files(install));
    for (const name of files(install)) {
      assert.deepEqual(fs.readFileSync(path.join(copy, name)), fs.readFileSync(path.join(install, name)), name);
    }
    put('lib/a.js', '// two\n');
    assert.equal(fs.readFileSync(path.join(copy, 'lib', 'a.js'), 'utf8'), '// one\n');
    if (process.platform !== 'win32') {
      for (const dir of [folder(), copy]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700, dir);
    }
    ok('a worker copy has every installed file, byte for byte, and a later install leaves it alone');

    const before = fs.readdirSync(folder());
    assert.throws(() => copyInstall(install, () => false), { code: installChanged });
    assert.deepEqual(fs.readdirSync(folder()), before);
    ok('files that changed while they were copied leave no copy behind');

    const date = (dir, ago) => {
      const time = new Date(Date.now() - ago);
      fs.utimesSync(dir, time, time);
    };
    date(copy, 2 * 24 * 60 * minute);
    sweep(folder());
    assert.ok(fs.existsSync(path.join(copy, 'lib', 'a.js')), 'a copy in use was removed');
    assert.deepEqual(holders(copy), [String(process.pid)]);

    const { pid: ended } = spawnSync(process.execPath, ['-e', '']);
    handOver(copy, ended);
    assert.deepEqual(holders(copy), [String(ended)]);
    date(copy, 2 * 24 * 60 * minute);
    sweep(folder());
    assert.deepEqual(holders(copy), []);
    assert.ok(fs.existsSync(path.join(copy, 'lib', 'a.js')), 'removed without the hour of grace');
    date(copy, 59 * minute);
    sweep(folder());
    assert.ok(fs.existsSync(copy), 'removed before the hour was over');
    date(copy, 61 * minute);
    sweep(folder());
    assert.equal(fs.existsSync(copy), false, 'an unused copy stayed');
    ok('a copy stays while a process holds it and an hour longer, then the next start removes it');

    const next = copyInstall(install, () => true);
    handOver(next, 4242);
    assert.deepEqual(holders(next), ['4242']);
    hold(4343, next);
    assert.deepEqual(holders(next), ['4242', '4343']);
    const listed = files(install);
    hold(4343, install);
    handOver(install, 4242);
    assert.deepEqual(files(install), listed);
    ok('a copy is handed to its worker and held by a process that outlives it, and the install is never marked');

    const started = copyInstall(install, () => true);
    const child = { pid: 4242 };
    assert.equal(startFrom(started, install, () => child), child);
    assert.deepEqual(holders(started), ['4242']);
    const kept = fs.readdirSync(folder()).sort();
    const none = {};
    assert.equal(startFrom(copyInstall(install, () => true), install, () => none), none);
    const failed = new Error('made-up spawn failure');
    const fails = () => { throw failed; };
    assert.throws(() => startFrom(copyInstall(install, () => true), install, fails), failed);
    assert.deepEqual(fs.readdirSync(folder()).sort(), kept, 'the copy of a worker that never ran stayed');
    startFrom(install, install, () => none);
    assert.throws(() => startFrom(install, install, fails), failed);
    assert.deepEqual(files(install), listed);
    ok('a worker that could not be started leaves no copy, and the install itself is never removed');

    if (process.platform !== 'win32') {
      const base = path.dirname(folder());
      for (const mode of [0o775, 0o757]) {
        fs.chmodSync(base, mode);
        assert.throws(() => copyInstall(install, () => true), { code: 'EACCES' }, mode.toString(8));
        assert.deepEqual(fs.readdirSync(folder()).sort(), kept);
      }
      const said = [];
      assert.equal(workerRoot(install, () => true, { candidate: true, say: text => said.push(text) }), install);
      assert.match(said.join('\n'), /^could not copy the installed files \(EACCES\)[^\n]*$/);
      fs.chmodSync(base, 0o755);
      assert.equal(path.dirname(copyInstall(install, () => true)), folder());
      ok('no copy is made where another user could replace the folder of copies');
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
};

if (require.main === module) module.exports();
