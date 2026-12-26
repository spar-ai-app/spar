'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (process.platform !== 'darwin') {
  console.log('skipped: the Codex app pin is macOS only');
  process.exit(0);
}

const { identity } = require('../../lib/confine-mac.js');
const { pinToPool } = require('../../lib/ct6c/owner.js');
const { which } = require('../../lib/run.js');
// Found before HOME moves, so the real install is seen as the owner sees it.
const real = which('codex');
const oldPath = process.env.PATH;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lq-')));
process.env.HOME = process.env.USERPROFILE = path.join(root, 'home');
fs.mkdirSync(process.env.HOME);

const write = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); fs.chmodSync(p, 0o755); };
const fresh = () => fs.mkdtempSync(path.join(root, 'case-'));
const expectThrow = fn => {
  try { fn(); } catch (e) { assert.equal(e.code, 'CT6A_SANDBOX_UNAVAILABLE'); assert.equal(e.playerRefusal, true); return; }
  assert.fail('expected CT6A_SANDBOX_UNAVAILABLE');
};
const pool = pin => {
  const site = { root: fresh() };
  const base = path.join(site.root, 'cli', 'codex');
  fs.mkdirSync(base, { recursive: true });
  return { base, where: pinToPool(site, 'codex', pin) };
};
const shim = '#!/bin/sh\nset -eu\nbin_dir=$(dirname -- "$0")\nexec "$bin_dir/../CodexCLI.app/Contents/MacOS/codex" "$@"\n';
function app() {
  const dir = fresh();
  const bin = path.join(dir, 'bin'), bundle = path.join(dir, 'CodexCLI.app');
  write(path.join(bin, 'codex'), shim);
  const files = ['Contents/MacOS/codex', 'Contents/Info.plist', 'Contents/embedded.provisionprofile',
    'Contents/_CodeSignature/CodeResources'];
  for (const f of files) write(path.join(bundle, f), 'v1 ' + f);
  fs.symlinkSync('MacOS', path.join(bundle, 'Contents', 'Current'));
  process.env.PATH = bin;
  return { dir, bin, bundle, files, native: path.join(bundle, files[0]) };
}

try {
  // The ChatGPT-app launcher pins the program in the bundle, and every bundle file is in the digest.
  let a = app();
  const first = identity('codex');
  assert.deepEqual(first.files, [a.native]);
  assert.equal(first.bundle, a.bundle);
  for (const f of a.files) {
    const before = identity('codex').digest;
    fs.appendFileSync(path.join(a.bundle, f), '!');
    assert.notEqual(identity('codex').digest, before, f);
  }
  const before = identity('codex').digest;
  write(path.join(a.bundle, 'Contents', 'extra'), '');
  assert.notEqual(identity('codex').digest, before, 'a new file');

  // The pool holds the whole bundle, inner links stay relative, and the returned path exists.
  const pin = identity('codex');
  const { base, where } = pool(pin);
  assert.deepEqual(where, { cli: pin.digest + '/CodexCLI.app/Contents/MacOS/codex' });
  const copy = path.join(base, pin.digest, 'CodexCLI.app');
  for (const f of [...a.files, 'Contents/extra']) {
    assert.deepEqual(fs.readFileSync(path.join(copy, f)), fs.readFileSync(path.join(a.bundle, f)), f);
    assert.equal(fs.statSync(path.join(copy, f)).mode & 0o777, 0o755, f);
  }
  assert.equal(fs.readlinkSync(path.join(copy, 'Contents', 'Current')), 'MacOS');
  assert.ok(fs.existsSync(path.join(base, where.cli)));
  assert.deepEqual(fs.readdirSync(base), [pin.digest], 'no temporary folder is left');

  // Links that leave the bundle and entries that are no file, folder or link are refused.
  const bad = {
    'relative link out': at => fs.symlinkSync('../../bin/codex', at),
    'absolute link out': at => fs.symlinkSync('/usr/bin/true', at),
    'absolute link in': at => fs.symlinkSync(a.native, at),
    'dangling link': at => fs.symlinkSync('nothing', at),
    pipe: at => assert.equal(spawnSync('/usr/bin/mkfifo', [at]).status, 0),
  };
  for (const [what, make] of Object.entries(bad)) {
    a = app();
    make(path.join(a.bundle, 'Contents', 'bad'));
    assert.doesNotThrow(() => fs.lstatSync(path.join(a.bundle, 'Contents', 'bad')), what);
    expectThrow(() => identity('codex'));
  }
  // The program itself as a link out of the bundle.
  a = app();
  write(path.join(a.dir, 'outside'), 'x');
  fs.unlinkSync(a.native);
  fs.symlinkSync('../../../outside', a.native);
  expectThrow(() => identity('codex'));

  // A missing program or a script in its place is refused.
  a = app();
  fs.unlinkSync(a.native);
  expectThrow(() => identity('codex'));
  write(a.native, '#!/bin/sh\n');
  expectThrow(() => identity('codex'));

  // Another launcher is refused for Claude.
  let dir = fresh();
  write(path.join(dir, 'claude'), '#!/bin/sh\nexec /x "$@"\n');
  process.env.PATH = dir;
  expectThrow(() => identity('claude'));

  // Claude stays one file, even inside an app.
  dir = fresh();
  const claude = path.join(dir, 'Some.app', 'Contents', 'MacOS', 'claude');
  write(claude, 'native');
  process.env.PATH = path.dirname(claude);
  assert.deepEqual(identity('claude').files, [claude]);
  assert.equal(identity('claude').bundle, undefined);

  // The npm layout still pins and copies the vendor program alone.
  dir = fresh();
  const bin = path.join(dir, 'bin'), pkg = path.join(dir, 'pkg');
  const vendor = path.join(pkg, 'vendor', process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin', 'codex', 'codex');
  write(path.join(pkg, 'bin', 'codex.js'), '#!/usr/bin/env node\n');
  write(vendor, 'native');
  fs.mkdirSync(bin);
  fs.symlinkSync(path.join(pkg, 'bin', 'codex.js'), path.join(bin, 'codex'));
  process.env.PATH = bin;
  const npm = identity('codex');
  assert.deepEqual(npm.files, [vendor]);
  assert.equal(npm.bundle, undefined);
  assert.deepEqual(pool(npm).where, { cli: npm.digest + '/codex' });

  // The real app, when this Mac has it.
  process.env.PATH = oldPath;
  const command = real && fs.realpathSync(real);
  if (!command || !(command.includes('/CodexCLI.app/') || fs.existsSync(path.join(path.dirname(command), '..', 'CodexCLI.app')))) {
    console.log('skipped: the codex command does not lead to CodexCLI.app on this Mac');
  } else {
    process.env.PATH = path.dirname(real) + path.delimiter + oldPath;
    const installed = identity('codex');
    assert.ok(installed.bundle);
    const made = pool(installed);
    const run = spawnSync(path.join(made.base, made.where.cli), ['--version'],
      { encoding: 'utf8', timeout: 60000, env: { HOME: process.env.HOME, CODEX_HOME: process.env.HOME, PATH: '/usr/bin:/bin' } });
    assert.equal(run.status, 0, 'pooled copy: status ' + run.status + ', signal ' + run.signal);
    console.log('real CodexCLI.app: the pooled copy answered --version');
  }
} finally {
  process.env.PATH = oldPath;
  fs.rmSync(root, { recursive: true, force: true });
}
