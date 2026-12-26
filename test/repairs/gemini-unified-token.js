'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { geminiToken, geminiConnectorHome, keepGeminiToken } = require('../../lib/connector-gemini');

const OLD = 'antigravity-oauth-token';
const UNIFIED = 'antigravity-oauth-token-unified';
const SESSION = 'antigravity-oauth-token-unified-session';
const createdHomes = [];

function makeHome(entries) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  createdHomes.push(home);
  const dir = path.join(home, '.gemini', 'antigravity-cli');
  fs.mkdirSync(path.join(home, '.gemini'), { mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const [name, mode] of entries) {
    if (mode === 'symlink') fs.symlinkSync(path.join(dir, OLD), path.join(dir, name));
    else {
      fs.writeFileSync(path.join(dir, name), 'token', { mode });
      fs.chmodSync(path.join(dir, name), mode); // the umask may have narrowed it
    }
  }
  return home;
}
function tokenPath(home, name) { return path.join(home, '.gemini', 'antigravity-cli', name); }
function expect(home, name) { return assert.equal(geminiToken(home, 'SIGNIN'), tokenPath(home, name)); }

// Only unified valid: now throws "missing"; after repair returns unified path.
{
  const home = makeHome([[UNIFIED, 0o600]]);
  let result;
  try { result = geminiToken(home, 'SIGNIN'); } catch { assert.fail('only unified token should be accepted'); }
  assert.equal(result, tokenPath(home, UNIFIED));
}
// Only old valid.
expect(makeHome([[OLD, 0o600]]), OLD);
// Both valid: unified wins.
expect(makeHome([[OLD, 0o600], [UNIFIED, 0o600]]), UNIFIED);
if (process.platform !== 'win32') {
  // Unified symlink (beside valid old) must be rejected as non-regular, not fall back.
  assert.throws(() => geminiToken(makeHome([[OLD, 0o600], [UNIFIED, 'symlink']]), 'SIGNIN'), /without a symlink/);
  // Unified 0644 (beside valid old) must be rejected for mode, not fall back.
  assert.throws(() => geminiToken(makeHome([[OLD, 0o600], [UNIFIED, 0o644]]), 'SIGNIN'), /mode must be 0600/);
}

async function keepBackUnifiedTest() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-keep-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-scratch-'));
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  try {
    process.env.HOME = base;
    process.env.USERPROFILE = base;
    const tokenHome = path.join(base, '.spar', 'gemini-home');
    const cliDir = path.join(tokenHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(base, '.spar'), { mode: 0o700 });
    fs.mkdirSync(tokenHome, { mode: 0o700 });
    fs.mkdirSync(path.join(tokenHome, '.gemini'), { mode: 0o700 });
    fs.mkdirSync(cliDir, { mode: 0o700 });
    const now = Date.now();
    const makeToken = (access, expiryMs) => ({
      auth_method: 'google',
      id_token_email: 'user@example.com',
      token: { access_token: access, refresh_token: 'refresh-token', expiry: new Date(now + expiryMs).toISOString() },
    });
    const unified = tokenPath(tokenHome, UNIFIED);
    fs.writeFileSync(unified, JSON.stringify(makeToken('old-access', 3600_000)), { mode: 0o600 });
    const scratchHome = path.join(root, 'home');
    const snapshot = geminiConnectorHome(scratchHome);
    const scratchUnified = tokenPath(scratchHome, UNIFIED);
    assert.equal(snapshot.token, unified);
    assert.equal(fs.existsSync(scratchUnified), true);
    assert.equal(fs.existsSync(tokenPath(scratchHome, OLD)), false);
    fs.writeFileSync(scratchUnified, JSON.stringify(makeToken('new-access', 5400_000)), { mode: 0o600 });
    assert.equal(await keepGeminiToken(root, scratchHome, snapshot, () => true), 'updated');
    assert.deepEqual(JSON.parse(fs.readFileSync(unified, 'utf8')), makeToken('new-access', 5400_000));
    assert.equal(fs.existsSync(tokenPath(tokenHome, OLD)), false);
    assert.equal(fs.existsSync(tokenPath(scratchHome, OLD)), false);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousUserProfile;
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}

for (const home of createdHomes) fs.rmSync(home, { recursive: true, force: true });

async function connectorHomeSessionTest() {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const run = (tokenName, companion) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-session-base-'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-session-root-'));
    try {
      process.env.HOME = base;
      process.env.USERPROFILE = base;
      const tokenHome = path.join(base, '.spar', 'gemini-home');
      const cliDir = path.join(tokenHome, '.gemini', 'antigravity-cli');
      fs.mkdirSync(path.join(base, '.spar'), { mode: 0o700 });
      fs.mkdirSync(tokenHome, { mode: 0o700 });
      fs.mkdirSync(path.join(tokenHome, '.gemini'), { mode: 0o700 });
      fs.mkdirSync(cliDir, { mode: 0o700 });
      const now = Date.now();
      const data = { auth_method: 'google', id_token_email: 'user@example.com', token: { access_token: 'a', refresh_token: 'r', expiry: new Date(now + 3600_000).toISOString() } };
      fs.writeFileSync(tokenPath(tokenHome, tokenName), JSON.stringify(data), { mode: 0o600 });
      if (companion === 'empty') fs.writeFileSync(tokenPath(tokenHome, SESSION), '', { mode: 0o600 });
      else if (companion === 'content') fs.writeFileSync(tokenPath(tokenHome, SESSION), 'x', { mode: 0o600 });
      else if (companion === 'symlink') fs.symlinkSync(tokenPath(cliDir, tokenName), tokenPath(tokenHome, SESSION));
      const scratchHome = path.join(root, 'home');
      return { base, root, tokenHome, scratchHome, attempt: () => geminiConnectorHome(scratchHome) };
    } catch (error) {
      fs.rmSync(base, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
      throw error;
    }
  };
  const finish = ({ base, root, scratchHome }) => {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    {
      const ctx = run(UNIFIED, 'empty');
      try {
        ctx.attempt();
        const dir = path.dirname(tokenPath(ctx.scratchHome, UNIFIED));
        assert.deepEqual(fs.readdirSync(dir).sort(), [SESSION, UNIFIED].sort());
        assert.equal(fs.readFileSync(tokenPath(ctx.scratchHome, SESSION), 'utf8'), '');
        assert.equal(fs.existsSync(tokenPath(ctx.scratchHome, OLD)), false);
      } finally { finish(ctx); }
    }
    {
      const ctx = run(UNIFIED, null);
      try {
        ctx.attempt();
        assert.deepEqual(fs.readdirSync(path.dirname(tokenPath(ctx.scratchHome, UNIFIED))), [UNIFIED]);
      } finally { finish(ctx); }
    }
    {
      const ctx = run(UNIFIED, 'content');
      try { assert.throws(() => ctx.attempt(), /Invalid Gemini sign-in file/); } finally { finish(ctx); }
    }
    if (process.platform !== 'win32') {
      const ctx = run(UNIFIED, 'symlink');
      try { assert.throws(() => ctx.attempt(), /Invalid Gemini sign-in file/); } finally { finish(ctx); }
    }
    {
      const ctx = run(OLD, null);
      try {
        ctx.attempt();
        assert.deepEqual(fs.readdirSync(path.dirname(tokenPath(ctx.scratchHome, OLD))), [OLD]);
      } finally { finish(ctx); }
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousUserProfile;
  }
}

if (process.platform !== 'win32') keepBackUnifiedTest().then(connectorHomeSessionTest);
