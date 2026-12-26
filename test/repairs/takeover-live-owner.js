'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'darwin') {
  console.log('skipped: the player lock folder is macOS only (it needs process.getuid)');
  process.exit(0);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-home-'));
const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = process.env.USERPROFILE = home;
process.on('exit', () => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const owner = require('../../lib/ct6c/owner.js');

const dead = String(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout).trim();

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  fs.chmodSync(dir, 0o700);
  const lock = path.join(dir, '_sparclaude1.lock');
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, 'owner'), dead + ' abc', { mode: 0o600 });
  return { dir, site: { ...owner.SITE, locks: () => dir } };
}

function putTakeover(dir, ownerText, stale) {
  const takeover = path.join(dir, '_sparclaude1.takeover');
  fs.mkdirSync(takeover, { mode: 0o700 });
  if (ownerText !== undefined) fs.writeFileSync(path.join(takeover, 'owner'), ownerText, { mode: 0o600 });
  if (stale) {
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(takeover, past, past);
  }
  return takeover;
}

(async () => {
  {
    const { dir, site } = fresh();
    const takeover = putTakeover(dir, process.pid + ' q1', true);
    const a = await owner.acquire('claude', undefined, site);
    const b = await owner.acquire('claude', undefined, site);
    assert.equal(a.user, '_sparclaude2');
    assert.equal(b.user, '_sparclaude3');
    assert.equal(fs.existsSync(takeover), true);
  }
  {
    const { dir, site } = fresh();
    putTakeover(dir, dead + ' q1', false);
    const a = await owner.acquire('claude', undefined, site);
    assert.equal(a.user, '_sparclaude2');
    a.release();
    const b = await owner.acquire('claude', undefined, site);
    assert.equal(b.user, '_sparclaude1');
  }
  {
    const { dir, site } = fresh();
    putTakeover(dir, undefined, true);
    const a = await owner.acquire('claude', undefined, site);
    assert.equal(a.user, '_sparclaude2');
    a.release();
    const b = await owner.acquire('claude', undefined, site);
    assert.equal(b.user, '_sparclaude1');
  }
  {
    const { dir, site } = fresh();
    const got = await owner.acquire('claude', undefined, site);
    assert.equal(got.user, '_sparclaude1');
    assert.equal(fs.existsSync(path.join(dir, '_sparclaude1.takeover')), false);
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
