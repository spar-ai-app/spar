'use strict';
if (process.platform === 'win32') { console.log('skipped: confined players run on macOS only'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { run, NotReady } = require('../../lib/ct6c/owner.js');

const NOTE = 'the player user _sparclaude1 could not be stopped, so it was retired';
const temps = [];

function makeSite(stopExit, onCommand) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-cancel-stays-'));
  temps.push(tmp);
  const root = path.join(tmp, 'root');
  fs.mkdirSync(path.join(root, 'cli', 'claude'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({ stopExit }));
  const launcher = path.join(tmp, 'launcher.js');
  fs.writeFileSync(launcher, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const settings = JSON.parse(fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf8'));",
    "if (process.argv[2] === 'stop' && settings.stopExit !== 0) process.exitCode = settings.stopExit;",
    '',
  ].join('\n'));
  fs.chmodSync(launcher, 0o700);
  const pinFile = path.join(tmp, 'cli.bin');
  fs.writeFileSync(pinFile, 'cli');
  return {
    tmp,
    site: {
      root, launcher,
      locks: () => path.join(tmp, 'locks'),
      command: name => {
        fs.mkdirSync(path.join(root, 'runs', name, 'in'), { recursive: true });
        fs.mkdirSync(path.join(root, 'runs', name, 'out'), { recursive: true });
        if (onCommand) onCommand(name);
        return { command: process.execPath, prefix: [] };
      },
      env: () => ({ PATH: '/usr/bin:/bin' }),
    },
    pin: { files: [pinFile], digest: 'a'.repeat(64) },
  };
}

async function runWith(stopExit, launch, options = {}, onCommand) {
  const s = makeSite(stopExit, onCommand);
  try {
    const done = await run({
      provider: 'claude', pin: s.pin, stage: () => [], options, site: s.site, launch,
    });
    return { done, site: s };
  } catch (error) {
    return { error, site: s };
  }
}

(async () => {
  try {
    // Rule 1 and 4: cancel before stop, unsuccessful result, failed stop throws the reason itself,
    // with the retirement note appended and `.retired` set.
    {
      const controller = new AbortController();
      const reason = new Error('cancelled');
      const { error } = await runWith(6, async () => {
        controller.abort(reason);
        return { code: 7, stdout: '', stderr: 'secret' };
      }, { signal: controller.signal });
      assert.equal(error, controller.signal.reason);
      assert.equal(error, reason);
      assert.equal(error.message, 'cancelled; ' + NOTE);
      assert.equal(error.retired, NOTE);
    }

    // Rule 3: every reason counts, decided by `aborted` alone.
    {
      const coded = new Error('stopped by spar');
      coded.code = 'SPAR_STOPPED';
      const controller = new AbortController();
      const { error } = await runWith(6, async () => {
        controller.abort(coded);
        return { code: 7, stdout: '', stderr: '' };
      }, { signal: controller.signal });
      assert.equal(error, coded);
      assert.equal(error, controller.signal.reason);
    }
    {
      const controller = new AbortController();
      const { error } = await runWith(6, async () => {
        controller.abort();
        return { code: 7, stdout: '', stderr: '' };
      }, { signal: controller.signal });
      assert.equal(error, controller.signal.reason);
    }
    {
      const controller = new AbortController();
      const { error } = await runWith(6, async () => {
        controller.abort('user cancelled');
        return { code: 7, stdout: '', stderr: '' };
      }, { signal: controller.signal });
      assert.equal(error, 'user cancelled');
      assert.equal(error, controller.signal.reason);
    }
    {
      const controller = new AbortController();
      const { error } = await runWith(6, async () => {
        controller.abort(null);
        return { code: 7, stdout: '', stderr: '' };
      }, { signal: controller.signal });
      assert.equal(error, null);
      assert.equal(error, controller.signal.reason);
    }

    // Rule 5: reasons that cannot or must not take the note are thrown unchanged.
    {
      const reason = new Error('frozen cancel');
      Object.freeze(reason);
      const beforeMessage = reason.message;
      const beforeRetired = reason.retired;
      const controller = new AbortController();
      const { error } = await runWith(6, async () => {
        controller.abort(reason);
        return { code: 7, stdout: '', stderr: '' };
      }, { signal: controller.signal });
      assert.equal(error, reason);
      assert.equal(error.message, beforeMessage);
      assert.equal(error.retired, beforeRetired);
    }
    {
      const reason = new Error('already retired');
      reason.retired = 'earlier';
      const beforeMessage = reason.message;
      const beforeRetired = reason.retired;
      const controller = new AbortController();
      const { error } = await runWith(6, async () => {
        controller.abort(reason);
        return { code: 7, stdout: '', stderr: '' };
      }, { signal: controller.signal });
      assert.equal(error, reason);
      assert.equal(error.message, beforeMessage);
      assert.equal(error.retired, beforeRetired);
    }
    {
      const reason = new Error('sealed message');
      Object.defineProperty(reason, 'message', { value: 'sealed message', writable: false, configurable: false });
      const beforeMessage = reason.message;
      const beforeRetired = reason.retired;
      const controller = new AbortController();
      const { error } = await runWith(6, async () => {
        controller.abort(reason);
        return { code: 7, stdout: '', stderr: '' };
      }, { signal: controller.signal });
      assert.equal(error, reason);
      assert.equal(error.message, beforeMessage);
      assert.equal(error.retired, beforeRetired);
    }

    // Rule 7a: no cancel, unsuccessful result, failed stop.
    {
      const result = { code: 7, stdout: '', stderr: 'secret' };
      const { error } = await runWith(6, async () => result);
      assert.ok(error instanceof NotReady);
      assert.equal(error.message, 'the player run failed (exit code 7); ' + NOTE);
      assert.equal(error.retired, NOTE);
      assert.equal(error.result, result);
    }

    // Rule 7b: successful result, failed stop: a plain NotReady(note), or the cancellation when it came before stop.
    {
      const { error } = await runWith(6, async () => ({ code: 0, stdout: '', stderr: '' }));
      assert.ok(error instanceof NotReady);
      assert.equal(error.message, NOTE);
      assert.equal(error.retired, undefined);
      assert.equal(error.result, undefined);
    }
    {
      const controller = new AbortController();
      const reason = new Error('cancelled');
      const { error } = await runWith(6, async () => {
        controller.abort(reason);
        return { code: 0, stdout: '', stderr: '' };
      }, { signal: controller.signal });
      assert.equal(error, reason);
      assert.equal(error.message, 'cancelled; ' + NOTE);
      assert.equal(error.retired, NOTE);
    }

    // Rule 7c: cancel, unsuccessful result, stop works: run() returns done.
    {
      const controller = new AbortController();
      const { done, error } = await runWith(0, async () => {
        controller.abort(new Error('cancelled'));
        return { code: 7, stdout: '', stderr: '' };
      }, { signal: controller.signal });
      assert.equal(error, undefined);
      assert.equal(done.result.code, 7);
    }

    // Rule 2: a cancel during stop does not count; the abort happens in the command call for stop,
    // which launcherSync makes before starting the process.
    {
      let launched = false;
      let abortedInCommand = false;
      const controller = new AbortController();
      const { error } = await runWith(6, async () => {
        launched = true;
        return { code: 7, stdout: '', stderr: '' };
      }, { signal: controller.signal }, () => {
        if (launched && !abortedInCommand) {
          abortedInCommand = true;
          controller.abort(new Error('late cancel'));
        }
      });
      assert.equal(abortedInCommand, true);
      assert.equal(controller.signal.aborted, true);
      assert.ok(error instanceof NotReady);
      assert.equal(error.message, 'the player run failed (exit code 7); ' + NOTE);
      assert.equal(error.retired, NOTE);
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  }
})();
