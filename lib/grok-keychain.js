'use strict';

// Grok's Cursor sign-in lives in its own keychain file, ~/.spar/grok-account/grok.keychain-db, so the
// sandbox never needs your login keychain. A random password locks that file. spar keeps the password in
// your login keychain, reads it outside the sandbox before a turn and hands it to security on stdin. It is
// never in an argument, the environment, a file or a log.

const child = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sandbox = require('./grok-sandbox');

const ITEM = ['-a', 'spar', '-s', 'spar-grok-keychain'];
const signIn = 'Grok is not signed in to Cursor. In a terminal, run spar players signin grok.';
const locked = 'spar could not unlock the Grok keychain. In a terminal, run spar players signin grok.';

const folder = dir => path.join(dir, 'grok-account');
const file = dir => path.join(folder(dir), sandbox.KEYCHAIN);

const busy = 'The Mac keychain did not answer. Nothing was changed. Try again.';

function exists(dir) {
  const stat = fs.lstatSync(file(dir), { throwIfNoEntry: false });
  return Boolean(stat?.isFile() && stat.uid === process.getuid());
}

// Stopped by the clock or never started. That says nothing about the password or the file.
function answered(result) {
  if (result.error || result.status === null) throw new Error(busy);
  return result;
}

// Your own keychain, outside the sandbox. Only spar's one item is ever named.
function owner(args, input) {
  return answered(child.spawnSync(sandbox.SECURITY, args, { input, encoding: 'utf8', timeout: 30000, shell: false,
    env: { HOME: os.homedir(), PATH: '/usr/bin:/bin' } }));
}

// A keychain for Cursor, always inside the same sandbox as a turn. account: the folder that holds it.
function confined(account, install, folders, input) {
  const profile = sandbox.profile({ install, ...folders, keychains: account });
  return answered(child.spawnSync('/usr/bin/sandbox-exec', ['-p', profile, sandbox.SECURITY, '-i'],
    { input, cwd: folders.work, encoding: 'utf8', timeout: 30000, shell: false, env: sandbox.environment(folders.home) })).status === 0;
}

function quoted(name) {
  if (/["\\\x00-\x1f]/.test(name)) throw new Error('The Grok keychain path has characters spar cannot use.');
  return '"' + name + '"';
}

// malformed: the item was read, but no keychain can have been locked with it.
function readPassword() {
  const result = owner(['find-generic-password', ...ITEM, '-w']);
  const value = result.status === 0 ? result.stdout.trim() : '';
  const secret = /^[0-9a-f]{64}$/.test(value) ? value : null;
  return { secret, malformed: result.status === 0 && !secret };
}
const password = () => readPassword().secret;

// macOS asks the person at the Mac for the password when a program needs a locked keychain. Only unlock-keychain
// with a password never does: it fails instead. So it goes first and alone, and again in the call that changes a
// setting. No timeout and no lock on sleep: a turn can outlast both, and Cursor must not meet a locked keychain.
function open(account, install, folders) {
  const secret = password();
  if (!secret) return false;
  const target = quoted(path.join(account, sandbox.KEYCHAIN));
  const unlocked = `unlock-keychain -p ${secret} ${target}\n`;
  return confined(account, install, folders, unlocked) && confined(account, install, folders, `${unlocked}set-keychain-settings ${target}\n`);
}

// Before a turn. The caller holds the lock.
function unlock(dir, install, folders) {
  if (!exists(dir)) throw new Error(signIn);
  if (!open(folder(dir), install, folders)) throw new Error(locked);
}

// A new keychain for a sign-in, in a private folder of that sign-in. The one in use is not touched. Both have the
// same password, so a password it may still need is never replaced.
function create(dir, account, install, folders) {
  const { secret: previous, malformed } = readPassword();
  const secret = previous || crypto.randomBytes(32).toString('hex');
  if (!previous) {
    // -T names the one program that may read the item without asking you.
    const update = exists(dir) && !malformed ? '' : '-U ';
    const saved = owner(['-i'], `add-generic-password ${update}${ITEM.join(' ')} -T ${sandbox.SECURITY} -w ${secret}\n`);
    if (saved.status !== 0 || password() !== secret) throw new Error('spar could not save the Grok keychain password in your login keychain.');
  }
  const target = path.join(account, sandbox.KEYCHAIN);
  // One call, so the new keychain has no time to lock itself in between.
  if (!confined(account, install, folders, `create-keychain -p ${secret} ${quoted(target)}\nset-keychain-settings ${quoted(target)}\n`)) throw new Error('spar could not create the Grok keychain.');
  fs.chmodSync(target, 0o600);
  if (!open(account, install, folders)) throw new Error(locked);
}

// The sign-in and the model list have worked: its keychain takes the place of the one in use, in one step. What the
// owner recorded about billing is about the account before, and spar cannot tell whether this is the same one. It
// goes first: a stop in between leaves the old account without it, never a new account with it.
function replace(dir, account) {
  for (const answer of ['grok-limit', 'grok-credits']) fs.rmSync(path.join(dir, answer), { force: true });
  fs.renameSync(path.join(account, sandbox.KEYCHAIN), file(dir));
}

module.exports = { folder, file, exists, unlock, create, replace, signIn, locked, busy };
