'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
const bin = path.join(__dirname, '..', '..', 'bin', 'spar.js');
const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: home };
const unusedMsg = '--key anthropic=myalias is not used: no anthropic:<model> player is in this match.';

function run(args) {
  return spawnSync(process.execPath, [bin, ...args], {
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
}

function text(r) {
  return String(r.stdout || '') + String(r.stderr || '');
}

const unused = run(['--key', 'anthropic=myalias', '--left', 'claude', '--right', 'codex', 'Fixture task']);
assert.equal(unused.status, 2);
assert.ok(text(unused).includes(unusedMsg));

const used = run(['--key', 'anthropic=myalias', '--left', 'anthropic:claude-haiku-5-5@missing', '--right', 'codex', 'Fixture task']);
assert.ok(!text(used).includes('is not used'));

const none = run(['--left', 'claude', '--right', 'codex', 'Fixture task']);
assert.ok(!text(none).includes('is not used'));
