'use strict';
// Where the Grok tests run. What is installed on the computer never counts: a cursor-agent, a home or a sign-in that
// is really there would give another answer on every machine.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { rmSync } = fs;

// Puts only the system's own programs and one new folder on PATH. A test adds its stand-in cursor-agent there.
function madeUpPath(programs) {
  fs.mkdirSync(programs, { recursive: true });
  const { SystemRoot } = process.env;
  const system = process.platform === 'win32' ? [path.join(SystemRoot, 'System32'), SystemRoot] : ['/usr/bin', '/bin'];
  process.env.PATH = [programs, ...system].join(path.delimiter);
  // Set when a player of spar runs the tests. It would refuse the made-up sign-in.
  delete process.env.SPAR_PLAYER;
}

let home;
// For the test files that need no home of their own shape. The files that load each other share one.
function madeUpHome() {
  if (home) return;
  require('./grok-keychain-guard');
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-grok-home-')));
  process.on('exit', () => cleanUp(home));
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.SPAR_HUB_DIR = path.join(home, 'hub');
  madeUpPath(path.join(home, 'programs'));
}

// For an exit handler. Windows can hold a file for a moment after its program ended, so the removal is tried again.
// The test has its result by then: a folder that stays is named, and does not change that result.
function cleanUp(dir) {
  for (let attempt = 1; ; attempt++) {
    try { return rmSync(dir, { recursive: true, force: true }); }
    catch (error) {
      if (attempt === 10) return process.stderr.write('Clean-up only, not a test failure: ' + dir + ' could not be removed. ' + error.message + '\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
    }
  }
}

module.exports = { madeUpPath, madeUpHome, cleanUp };
