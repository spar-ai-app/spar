'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-save-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
fs.mkdirSync(path.join(home, '.spar'), { mode: 0o700 });

const { saveAttempt, savePass } = require('../../lib/connector-probe.js');

const rename = fs.renameSync;
const file = path.join(home, '.spar', 'state.json');
const passes = path.join(home, '.spar', 'lockdown-probes.json');

function refuse(times, code, target) {
  let counts = 0;
  fs.renameSync = (from, to) => {
    if (to !== target) return rename(from, to);
    counts++;
    if (counts <= times) throw Object.assign(new Error('refused'), { code });
    return rename(from, to);
  };
  return {
    get counts() {
      return counts;
    },
  };
}

try {
  const first = refuse(3, 'EPERM', file);
  assert.doesNotThrow(() => saveAttempt(file, { status: 'passed' }));
  assert.strictEqual(first.counts, 4);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { status: 'passed' });

  const second = refuse(Infinity, 'ENOSPC', file);
  assert.throws(() => saveAttempt(file, { status: 'failed' }), { code: 'ENOSPC' });
  assert.strictEqual(second.counts, 1);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { status: 'passed' });
  assert.deepStrictEqual(
    fs.readdirSync(path.join(home, '.spar')).filter((name) => name.startsWith('state.json.')),
    []
  );

  const third = refuse(3, 'EPERM', passes);
  assert.doesNotThrow(() => savePass('codex', { id: 'r1' }, 'v1', 'e1', true, {}));
  assert.strictEqual(third.counts, 4);
  const parsedPasses = JSON.parse(fs.readFileSync(passes, 'utf8'));
  assert.strictEqual(parsedPasses.length, 1);
  assert.strictEqual(parsedPasses[0].version, 'v1');
} finally {
  fs.renameSync = rename;
  fs.rmSync(home, { recursive: true, force: true });
}
