'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-line-lock-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const store = require('../../lib/api-key-store');
store.directory = dir => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const { withSlot } = require('../../lib/local-slot');

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');

function busy(code) {
  return Object.assign(new Error('busy'), { code });
}

async function runCase(name, stub, check) {
  const originals = {};
  for (const key of Object.keys(stub)) {
    originals[key] = fs[key];
    fs[key] = stub[key](originals[key]);
  }
  try {
    const result = await withSlot('http://127.0.0.1:9/v1', undefined, async () => {}, async () => 'answer');
    await check(result);
  } finally {
    for (const key of Object.keys(originals)) fs[key] = originals[key];
  }
}

async function main() {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    let failures = 0;
    await runCase('rename twice', { renameSync: real => function renameSync(...args) {
      const target = args[1];
      if (typeof target === 'string' && target.endsWith('.json') && failures < 2) {
        failures += 1;
        throw busy('EPERM');
      }
      return real.apply(fs, args);
    } }, async result => {
      assert.equal(result, 'answer');
      assert.equal(failures, 2);
    });

    let reads = 0;
    await runCase('read twice', { readFileSync: real => function readFileSync(...args) {
      const target = args[0];
      if (typeof target === 'string' && target.includes('local-slots') && target.endsWith('.json') && reads < 2) {
        reads += 1;
        throw busy('EBUSY');
      }
      return real.apply(fs, args);
    } }, async result => {
      assert.equal(result, 'answer');
      assert.equal(reads, 2);
    });

    let attempts = 0;
    await runCase('enospc', { renameSync: real => function renameSync(...args) {
      const target = args[1];
      if (typeof target === 'string' && target.endsWith('.json')) {
        attempts += 1;
        throw busy('ENOSPC');
      }
      return real.apply(fs, args);
    } }, async () => {
      assert.fail('withSlot should have rejected');
    }).catch(async error => {
      assert.equal(error.code, 'local_queue');
      assert.equal(attempts, 1);
    });

    console.log('ok a ticket that is open for a moment on Windows does not end the turn');
  } finally {
    if (platformDescriptor) {
      Object.defineProperty(process, 'platform', platformDescriptor);
    } else {
      delete process.platform;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
