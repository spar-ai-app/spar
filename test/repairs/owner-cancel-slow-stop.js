'use strict';
if (process.platform === 'win32') { console.log('skipped: confined players run on macOS only'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { run } = require('../../lib/ct6c/owner.js');

// The launcher ends by itself after 25 seconds, so its late file can only be judged after that.
const LAUNCHER = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const settings = JSON.parse(fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf8'));",
  "if (process.argv[2] === 'stop') {",
  '  process.exitCode = settings.stopExit;',
  "  if (settings.stopHangs) setTimeout(() => fs.writeFileSync(path.join(__dirname, 'ended-by-itself'), ''), 25000);",
  '}',
  '',
].join('\n');
const LOOK_AFTER_MS = 27000;

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-cancel-slow-stop-'));
  try {
    const root = path.join(tmp, 'root');
    const locks = path.join(tmp, 'locks');
    const launcher = path.join(tmp, 'launcher.js');
    const pinFile = path.join(tmp, 'cli.bin');
    const setStop = settings => fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify(settings));
    fs.mkdirSync(path.join(root, 'cli', 'claude'), { recursive: true });
    fs.writeFileSync(launcher, LAUNCHER);
    fs.chmodSync(launcher, 0o700);
    fs.writeFileSync(pinFile, 'cli');

    let users = new Set();
    let stopIsNext = false;
    let stopBegan;
    const site = {
      root, launcher,
      locks: () => locks,
      command: name => {
        if (stopIsNext) {
          stopIsNext = false;
          stopBegan = performance.now();
        }
        users.add(name);
        fs.mkdirSync(path.join(root, 'runs', name, 'in'), { recursive: true });
        fs.mkdirSync(path.join(root, 'runs', name, 'out'), { recursive: true });
        return { command: process.execPath, prefix: [] };
      },
      env: () => ({ PATH: '/usr/bin:/bin' }),
    };
    const pin = { files: [pinFile], digest: 'a'.repeat(64) };

    // First run: cancelled before the stop, and the launcher never answers the stop.
    setStop({ stopHangs: true, stopExit: 6 });
    const controller = new AbortController();
    let user, lock, inputDir, thrown;
    try {
      await run({
        provider: 'claude', pin, site,
        options: { signal: controller.signal },
        stage: paths => { inputDir = paths.in; return []; },
        launch: async () => {
          assert.equal(users.size, 1, 'exactly one user is known at launch');
          [user] = users;
          lock = path.join(locks, user + '.lock');
          assert.ok(fs.existsSync(lock), 'the lock is held during the run');
          assert.ok(fs.existsSync(inputDir), 'the input folder is there during the run');
          controller.abort(new Error('cancelled by the test'));
          stopIsNext = true;
          return { code: 7, stdout: '', stderr: '' };
        },
      });
    } catch (error) {
      thrown = error;
    }
    const took = performance.now() - stopBegan;

    assert.ok(controller.signal.aborted, 'launch got as far as the cancel');
    assert.equal(thrown, controller.signal.reason);
    const note = 'the player user ' + user + ' could not be stopped, so it was retired';
    assert.equal(thrown.message, 'cancelled by the test; ' + note);
    assert.ok(Object.prototype.hasOwnProperty.call(thrown, 'retired'));
    assert.equal(thrown.retired, note);
    assert.ok(!fs.existsSync(inputDir), 'the input folder is removed');
    assert.ok(fs.existsSync(path.join(locks, user + '.retired')), 'the user is retired');
    assert.ok(!fs.existsSync(lock), 'the lock is free again');
    assert.ok(took >= 14000 && took <= 20000, 'the stop took ' + Math.round(took) + ' ms');

    // Second run on the same site: the stop works, and another user is taken.
    setStop({ stopHangs: false, stopExit: 0 });
    users = new Set();
    const done = await run({
      provider: 'claude', pin, site, options: {}, stage: () => [],
      launch: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
    });
    assert.equal(done.result.code, 0);
    assert.equal(users.size, 1, 'the second run uses exactly one user');
    assert.ok(!users.has(user), 'the second run takes another user');

    // A launcher that outlived the limit would have written its file by now.
    while (performance.now() - stopBegan < LOOK_AFTER_MS) {
      const left = LOOK_AFTER_MS - (performance.now() - stopBegan);
      await new Promise(resolve => setTimeout(resolve, Math.ceil(left)));
    }
    assert.ok(!fs.existsSync(path.join(tmp, 'ended-by-itself')), 'the limit ended the launcher');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
