'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (process.platform !== 'darwin') {
  console.log('skipped: the player user locks are macOS only');
  process.exit(0);
}

const { acquire } = require('../../lib/ct6c/owner.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
process.env.HOME = process.env.USERPROFILE = path.join(root, 'home');
fs.mkdirSync(process.env.HOME);

function tmpSite() {
  const tmp = fs.mkdtempSync(path.join(root, 'site-'));
  return { tmp, site: { locks: () => tmp } };
}

async function main() {
  {
    const { tmp, site } = tmpSite();
    const got = await acquire('claude', undefined, site);
    assert.equal(got.user, '_sparclaude1');
    const ownerPath = path.join(tmp, '_sparclaude1.lock', 'owner');
    assert.match(fs.readFileSync(ownerPath, 'utf8'), /^[1-9][0-9]* [0-9a-f]{32}$/);
    got.release();
    assert.equal(fs.existsSync(path.join(tmp, '_sparclaude1.lock')), false);
  }

  {
    const { tmp, site } = tmpSite();
    const lock = path.join(tmp, '_sparclaude1.lock');
    const orig = fs.writeFileSync;
    let once = true;
    fs.writeFileSync = function (...args) {
      if (once && path.basename(String(args[0])).startsWith('owner.')) {
        once = false;
        fs.rmSync(lock, { recursive: true, force: true });
        fs.mkdirSync(lock, { mode: 0o700 });
        orig(path.join(lock, 'owner'), process.pid + ' f00bar');
      }
      return orig.apply(this, args);
    };
    try {
      const got = await acquire('claude', undefined, site);
      assert.equal(got.user, '_sparclaude2');
      assert.equal(fs.readFileSync(path.join(lock, 'owner'), 'utf8'), process.pid + ' f00bar');
      assert.deepEqual(fs.readdirSync(lock).filter((n) => n.endsWith('.new')), []);
      got.release();
      assert.equal(fs.existsSync(path.join(tmp, '_sparclaude2.lock')), false);
    } finally {
      fs.writeFileSync = orig;
    }
  }

  {
    const { tmp, site } = tmpSite();
    const lock = path.join(tmp, '_sparclaude1.lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    const got = await acquire('claude', undefined, site);
    assert.equal(got.user, '_sparclaude1');
    assert.match(fs.readFileSync(path.join(lock, 'owner'), 'utf8'), /^[1-9][0-9]* [0-9a-f]{32}$/);
    got.release();
    assert.equal(fs.existsSync(lock), false);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(root, { recursive: true, force: true }));
