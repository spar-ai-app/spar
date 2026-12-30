'use strict';

// After the system date program fails once, it is not started again for that platform.
// The real /bin/date runs. Asked the macOS way ("-r SECONDS"), GNU date reads the time of the file named
// SECONDS in the current folder, so a missing file is a failure and a present one a success.
// Each scenario is a child process of this file, with a fresh module and an empty folder.
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { computerTime, clockText, resetText } = require('../../lib/reset-time');

const D = { platform: 'darwin', env: { TZ: 'UTC' } };
const L = { platform: 'linux', env: { TZ: 'UTC' } };
const P0 = { year: 1970, month: 1, day: 1, hour: 0, minute: 0 };
const P1 = { ...P0, minute: 1 };
const valid = { status: 0, stdout: '2001 02 03 04 05\n' };
const validParts = { year: 2001, month: 2, day: 3, hour: 4, minute: 5 };

function writeFile(seconds, time = seconds) {
  fs.writeFileSync(String(seconds), '');
  fs.utimesSync(String(seconds), time, time);
}

// A runner that counts its calls and answers with what `answer` returns or throws.
function runner(answer) {
  const run = () => {
    run.calls++;
    return answer();
  };
  run.calls = 0;
  return run;
}

function suppliedRunner(gnu) {
  const throwing = runner(() => { throw new Error('no date here'); });
  assert.strictEqual(computerTime(0, { ...L, run: throwing }), null);
  assert.strictEqual(computerTime(0, { ...L, run: throwing }), null);
  assert.strictEqual(throwing.calls, 2);
  if (gnu) assert.deepStrictEqual(computerTime(0, L), P0);

  const working = runner(() => valid);
  assert.deepStrictEqual(computerTime(60000, { ...L, run: working }), validParts);
  if (!gnu) return;
  assert.deepStrictEqual(computerTime(60000, L), P1);
  assert.strictEqual(computerTime(5000, D), null);
  assert.deepStrictEqual(computerTime(5000, { ...D, run: working }), validParts);
}

const scenarios = {
  '1': () => {
    assert.strictEqual(computerTime(5000, D), null);
    writeFile(65);
    writeFile(125);
    assert.strictEqual(computerTime(65000, D), null);
    assert.strictEqual(computerTime(125000, { platform: 'darwin', env: { TZ: 'America/Edmonton' } }), null);
    assert.deepStrictEqual(computerTime(0, L), P0);
  },
  '2': () => {
    assert.strictEqual(computerTime(0, { platform: 'linux', env: { TZ: 'U\0TC' } }), null);
    assert.strictEqual(clockText(0, { now: 0, ...L }), '1 Jan 00:00 (UTC+00:00)');
    assert.strictEqual(clockText(60000, { now: 0, ...L }), '1 Jan 00:01 (UTC+00:00)');
  },
  '3': () => {
    writeFile(0);
    assert.deepStrictEqual(computerTime(0, D), P0);
    assert.strictEqual(computerTime(1000, D), null);
    assert.deepStrictEqual(computerTime(999, D), P0);
    writeFile(2);
    assert.strictEqual(computerTime(2000, D), null);
  },
  '4': () => suppliedRunner(true),
  '4-supplied-only': () => suppliedRunner(false),
  '5': () => {
    const run = runner(() => valid);
    assert.strictEqual(computerTime(0, { platform: 'other', env: { TZ: 'UTC' }, run }), null);
    assert.strictEqual(run.calls, 0);
  },
  '6': () => {
    const results = {
      'timed out': { status: null, error: { code: 'ETIMEDOUT' } },
      'nonzero status': { status: 1 },
      'bad output': { status: 0, stdout: 'bad' },
      'signal': { status: null, signal: 'SIGTERM' },
      'valid output with an error': { ...valid, error: { code: 'EIO' } },
      'valid output with a signal': { ...valid, signal: 'SIGTERM' },
      'throwing stdout': { status: 0, get stdout() { throw new Error('unreadable'); } },
    };
    for (const name of Object.keys(results)) {
      const run = runner(() => results[name]);
      assert.strictEqual(computerTime(0, { ...L, run }), null, name);
      assert.strictEqual(run.calls, 1, name);
    }
  },
  '7': () => {
    assert.strictEqual(computerTime(5000, D), null);
    writeFile(60);
    assert.strictEqual(resetText(60000, { now: 0, ...D }), 'resets in 1 min, at 1 Jan 00:01 (UTC+00:00)');
  },
  '7-system-time': () => {
    assert.strictEqual(clockText(0, { now: 0, ...L }), '1 Jan 00:00');
  },
  '8': () => {
    writeFile(0);
    assert.deepStrictEqual(computerTime(0, D), P0);
    writeFile(0, 86400);
    assert.deepStrictEqual(computerTime(0, D), P0);
    for (let s = 1; s <= 199; s++) assert.ok(computerTime(s * 1000, L), `no time for second ${s}`);
    assert.deepStrictEqual(computerTime(0, D), P0);
    assert.ok(computerTime(200000, L), 'no time for second 200');
    assert.deepStrictEqual(computerTime(0, D), { ...P0, day: 2 });
  },
};

function runScenario(name) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-date-failure-'));
  try {
    const child = spawnSync(process.execPath, [__filename, name],
      { cwd, env: { PATH: process.env.PATH, TZ: 'UTC' }, encoding: 'utf8' });
    assert.strictEqual(child.status, 0, `scenario ${name}: ${child.stderr || child.error || child.signal}`);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

if (process.argv[2]) {
  scenarios[process.argv[2]]();
} else {
  const version = spawnSync('/bin/date', ['--version'], { encoding: 'utf8' });
  const gnu = version.status === 0 && version.stdout.includes('GNU');
  const names = gnu ? ['1', '2', '3', '4', '5', '6', '7', '7-system-time', '8'] : ['4-supplied-only', '5', '6'];
  for (const name of names) runScenario(name);
  console.log(gnu ? 'b-date-failure-cache: all scenarios passed'
    : 'b-date-failure-cache: /bin/date is not GNU date; ran only scenarios 5, 6 and the supplied-runner part of 4, which passed');
}
