'use strict';
if (process.platform === 'win32') { console.log('skipped: confined players run on macOS only'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, NotReady } = require('../../lib/ct6c/owner.js');

function makeSite(stopExit) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const root = path.join(tmp, 'root');
  const user = '_sparclaude1';
  fs.mkdirSync(path.join(root, 'cli', 'claude'), { recursive: true });
  fs.mkdirSync(path.join(root, 'runs', user, 'in'), { recursive: true });
  fs.mkdirSync(path.join(root, 'runs', user, 'out'), { recursive: true });
  const launcher = path.join(tmp, 'launcher');
  const calls = path.join(tmp, 'calls');
  fs.writeFileSync(launcher, '#!/bin/sh\necho "$1" >> "' + calls + '"\nif [ "$1" = stop ]; then exit ' + stopExit + '; fi\nexit 0\n');
  fs.chmodSync(launcher, 0o700);
  const pinFile = path.join(tmp, 'cli.bin');
  fs.writeFileSync(pinFile, 'cli');
  return {
    tmp, calls, user,
    site: {
      root, launcher,
      locks: () => path.join(tmp, 'locks'),
      command: () => ({ command: '/bin/sh', prefix: [] }),
      env: () => ({ PATH: '/usr/bin:/bin' }),
    },
    pin: { files: [pinFile], digest: 'a'.repeat(64) },
  };
}

function launchWriting(site, result) {
  return async (_provider, args) => {
    const outDir = path.join(site.root, 'runs', '_sparclaude1', 'out', args[1]);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'reply'), 'hello');
    return result;
  };
}

(async () => {
  const fail = makeSite(6);
  await assert.rejects(
    () => run({
      provider: 'claude', pin: fail.pin, stage: () => [], options: {}, site: fail.site,
      launch: async () => ({ code: 0, stdout: '', stderr: '' }),
    }),
    NotReady,
  );

  const ok = makeSite(0);
  const okOut = await run({
    provider: 'claude', pin: ok.pin, stage: () => [], options: {}, site: ok.site,
    outputs: ['reply'], launch: launchWriting(ok.site, { code: 0, stdout: '', stderr: '' }),
  });
  assert.deepEqual(okOut.result, { code: 0, stdout: '', stderr: '' });
  assert.equal(okOut.files.reply, 'hello');
  assert.match(fs.readFileSync(ok.calls, 'utf8'), /clean/);
  assert.equal(fs.existsSync(path.join(ok.tmp, 'locks', ok.user + '.lock')), false);

  const coded = makeSite(0);
  const codedOut = await run({
    provider: 'claude', pin: coded.pin, stage: () => [], options: {}, site: coded.site,
    launch: async () => ({ code: 7, stdout: '', stderr: '' }),
  });
  assert.equal(codedOut.result.code, 7);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
