'use strict';
if (process.platform === 'win32') {
  console.log('skipped: confined players do not run on Windows');
  process.exit(0);
}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-p34-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { run, NotReady } = require('../../lib/ct6c/owner.js');

const temps = [home];
function makeSite(stopExit) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-p34-site-'));
  temps.push(tmp);
  const root = path.join(tmp, 'root');
  const user = '_sparclaude1';
  fs.mkdirSync(path.join(root, 'cli', 'claude'), { recursive: true });
  fs.mkdirSync(path.join(root, 'runs', user, 'in'), { recursive: true });
  fs.mkdirSync(path.join(root, 'runs', user, 'out'), { recursive: true });
  const launcher = path.join(tmp, 'launcher');
  fs.writeFileSync(launcher, '#!/bin/sh\nif [ "$1" = stop ]; then exit ' + stopExit + '; fi\nexit 0\n');
  fs.chmodSync(launcher, 0o700);
  const pinFile = path.join(tmp, 'cli.bin');
  fs.writeFileSync(pinFile, 'cli');
  return {
    tmp,
    user,
    site: {
      root,
      launcher,
      locks: () => path.join(tmp, 'locks'),
      command: () => ({ command: '/bin/sh', prefix: [] }),
      env: () => ({ PATH: '/usr/bin:/bin' }),
    },
    pin: { files: [pinFile], digest: 'a'.repeat(64) },
  };
}

async function runWith(stopExit, launch) {
  const s = makeSite(stopExit);
  try {
    const done = await run({
      provider: 'claude',
      pin: s.pin,
      stage: () => [],
      options: {},
      site: s.site,
      launch,
    });
    return { done, site: s };
  } catch (error) {
    return { error, site: s };
  }
}

(async () => {
  const retiredNote = 'the player user _sparclaude1 could not be stopped, so it was retired';
  try {
    // 1. Thrown launch error + failed stop propagates the error with '; <note>' and `.retired`.
    {
      const boom = new Error('launch boom');
      const { error, site } = await runWith(6, async () => { throw boom; });
      assert.equal(error, boom);
      assert.equal(error.message, 'launch boom; ' + retiredNote);
      assert.equal(error.retired, retiredNote);
      assert.equal(fs.existsSync(path.join(site.tmp, 'locks', site.user + '.retired')), true);
    }

    // 2. Non-zero exit code + failed stop preserves non-enumerable result on NotReady without leaking raw output.
    {
      const result = { code: 7, stdout: 'raw stdout', stderr: 'secret stderr failure' };
      const { error, site } = await runWith(6, async () => result);
      assert.ok(error instanceof NotReady);
      assert.equal(error.message, 'the player run failed (exit code 7); ' + retiredNote);
      assert.equal(error.retired, retiredNote);
      assert.equal(error.result, result);
      assert.equal(Object.prototype.propertyIsEnumerable.call(error, 'result'), false);
      assert.equal(Object.keys(error).includes('result'), false);
      const serialized = JSON.stringify(error);
      assert.equal(serialized.includes('secret stderr'), false);
      assert.equal(serialized.includes('raw stdout'), false);
      assert.equal(serialized.includes('"result"'), false);
      assert.equal(error.message.includes('secret stderr'), false);
      assert.equal(error.message.includes('raw stdout'), false);
      assert.equal(fs.existsSync(path.join(site.tmp, 'locks', site.user + '.retired')), true);
    }

    // 3. Signal termination + failed stop preserves non-enumerable result without leaking raw stderr.
    {
      const result = { code: null, signal: 'SIGTERM', stdout: '', stderr: 'secret signal output' };
      const { error } = await runWith(6, async () => result);
      assert.ok(error instanceof NotReady);
      assert.equal(error.message, 'the player run failed (signal SIGTERM); ' + retiredNote);
      assert.equal(error.retired, retiredNote);
      assert.equal(error.result, result);
      assert.equal(Object.prototype.propertyIsEnumerable.call(error, 'result'), false);
      const serialized = JSON.stringify(error);
      assert.equal(serialized.includes('secret signal output'), false);
      assert.equal(serialized.includes('"result"'), false);
      assert.equal(error.message.includes('secret signal output'), false);
    }

    // 4. Untrusted signal text is not echoed into NotReady.message or JSON.stringify(error).
    {
      const result = { code: null, signal: 'SIGTERM\ninjected', stdout: '', stderr: '' };
      const { error } = await runWith(6, async () => result);
      assert.ok(error instanceof NotReady);
      assert.equal(error.message, 'the player run failed (signal); ' + retiredNote);
      assert.equal(error.retired, retiredNote);
      assert.equal(error.result, result);
      assert.equal(Object.prototype.propertyIsEnumerable.call(error, 'result'), false);
      assert.equal(JSON.stringify(error).includes('injected'), false);
      assert.equal(error.message.includes('injected'), false);
    }

    // 5. Error field on resolved result + failed stop preserves non-enumerable result without leaking raw error details.
    {
      const result = {
        code: 0,
        error: Object.assign(new Error('spawn ENOENT /private/secret'), { detail: 'secret error detail' }),
        stdout: 'secret stdout',
        stderr: 'secret stderr',
      };
      const { error } = await runWith(6, async () => result);
      assert.ok(error instanceof NotReady);
      assert.equal(error.message, 'the player run failed (error); ' + retiredNote);
      assert.equal(error.retired, retiredNote);
      assert.equal(error.result, result);
      assert.equal(Object.prototype.propertyIsEnumerable.call(error, 'result'), false);
      const serialized = JSON.stringify(error);
      assert.equal(serialized.includes('secret error detail'), false);
      assert.equal(serialized.includes('secret stdout'), false);
      assert.equal(serialized.includes('secret stderr'), false);
      assert.equal(serialized.includes('"result"'), false);
      assert.equal(error.message.includes('spawn ENOENT'), false);
      assert.equal(error.message.includes('/private/secret'), false);
      assert.equal(error.message.includes('secret stderr'), false);
    }

    // 6. Null exit code without signal/error + failed stop preserves non-enumerable result without leaking raw stderr.
    {
      const result = { code: null, signal: null, stdout: '', stderr: 'secret null output' };
      const { error } = await runWith(6, async () => result);
      assert.ok(error instanceof NotReady);
      assert.equal(error.message, 'the player run failed (exit code null); ' + retiredNote);
      assert.equal(error.retired, retiredNote);
      assert.equal(error.result, result);
      assert.equal(Object.prototype.propertyIsEnumerable.call(error, 'result'), false);
      const serialized = JSON.stringify(error);
      assert.equal(serialized.includes('secret null output'), false);
      assert.equal(serialized.includes('"result"'), false);
      assert.equal(error.message.includes('secret null output'), false);
    }

    // 7. Successful result (code 0) + failed stop stays unchanged.
    {
      const { error } = await runWith(6, async () => ({ code: 0, stdout: '', stderr: '' }));
      assert.ok(error instanceof NotReady);
      assert.equal(error.message, retiredNote);
      assert.equal(error.retired, undefined);
      assert.equal(error.result, undefined);
    }

    // 8. Result without code/signal/error + failed stop stays unchanged.
    {
      const { error } = await runWith(6, async () => ({ ok: true }));
      assert.ok(error instanceof NotReady);
      assert.equal(error.message, retiredNote);
      assert.equal(error.retired, undefined);
      assert.equal(error.result, undefined);
    }

    // 9. Unsuccessful result + successful stop still resolves with the result.
    {
      const result = { code: 7, stdout: '', stderr: 'failure' };
      const { done, error } = await runWith(0, async () => result);
      assert.equal(error, undefined);
      assert.deepEqual(done.result, result);
    }
  } finally {
    for (const dir of temps) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
})();
