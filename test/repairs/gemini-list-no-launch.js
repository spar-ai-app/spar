'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-list-'));
process.env.HOME = temp;
process.env.USERPROFILE = temp;
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));

let launches = 0;
const childProcess = require('node:child_process');
for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[method] = () => { launches += 1; throw new Error('launch blocked'); };
}
process.env.SystemRoot ??= 'C:\\Windows';
Object.defineProperty(process, 'platform', { value: 'win32' });

const { geminiConnectorSignIn } = require('../../lib/connector-gemini');

const saved = 'connector runs: sign-in saved, checked when a run starts';
const notSignedIn = 'connector runs: not signed in (run spar runs probe gemini)';
const tokenDir = () => path.join(temp, '.spar', 'gemini-home', '.gemini', 'antigravity-cli');
const makeFolders = () => fs.mkdirSync(tokenDir(), { recursive: true });
const removeAll = () => fs.rmSync(path.join(temp, '.spar'), { recursive: true, force: true });

assert.equal(geminiConnectorSignIn({ quick: true }), notSignedIn);

makeFolders();
assert.equal(geminiConnectorSignIn({ quick: true }), notSignedIn);

fs.writeFileSync(path.join(tokenDir(), 'antigravity-oauth-token'), '');
assert.equal(geminiConnectorSignIn({ quick: true }), notSignedIn);

fs.writeFileSync(path.join(tokenDir(), 'antigravity-oauth-token'), 'made-up');
assert.equal(geminiConnectorSignIn({ quick: true }), saved);

fs.rmSync(path.join(tokenDir(), 'antigravity-oauth-token'));
fs.mkdirSync(path.join(tokenDir(), 'antigravity-oauth-token'));
assert.equal(geminiConnectorSignIn({ quick: true }), notSignedIn);

fs.rmSync(path.join(tokenDir(), 'antigravity-oauth-token'), { recursive: true, force: true });
fs.writeFileSync(path.join(tokenDir(), 'antigravity-oauth-token-unified'), 'made-up');
assert.equal(geminiConnectorSignIn({ quick: true }), saved);

assert.equal(launches, 0);

assert.equal(geminiConnectorSignIn(), notSignedIn);
assert.ok(launches > 0);
