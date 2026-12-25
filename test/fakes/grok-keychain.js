'use strict';
// Every security command a Grok test runs on a throwaway keychain. macOS asks the person at the Mac for the
// password when a command needs a locked keychain, so a command here never meets one: the keychain is opened
// with its password first, a wrong password or a damaged file fails the test, and the same call opens it again
// right before the command.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const path = require('node:path');
const sandbox = require('../../lib/grok-sandbox');

// place: install, home, work and the folder of the keychain, as a turn has them.
module.exports = (place, password) => {
  const file = path.join(place.keychains, sandbox.KEYCHAIN);
  const send = (...lines) => cp.spawnSync('/usr/bin/sandbox-exec', ['-p', sandbox.profile(place), sandbox.SECURITY, '-i'],
    { input: lines.map(line => line.replaceAll('$K', '"' + file + '"') + '\n').join(''), encoding: 'utf8', timeout: 30000, env: sandbox.environment(place.home) });
  const unlock = `unlock-keychain -p ${password} $K`;
  return {
    // A new keychain locks itself after five minutes and on sleep. Both are off before anything else can use it.
    create() { assert.equal(send(`create-keychain -p ${password} $K`, 'set-keychain-settings $K').status, 0, 'sandbox-exec and security must work here'); },
    // Needs no open keychain.
    lock() { assert.equal(send('lock-keychain $K').status, 0); },
    run(command) {
      assert.equal(send(unlock).status, 0, 'the test keychain does not open with its password');
      const result = send(unlock, command);
      assert.equal(result.status, 0, result.stderr);
      return result;
    },
  };
};
