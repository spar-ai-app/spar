'use strict';

const fs = require('fs');
const path = require('path');
const child = require('child_process');
const { legacyPaths, readPrivate } = require('./anthropic-budget');

const validSecret = value => typeof value === 'string' && /^[!-~]{1,8192}$/.test(value);
const legacyFile = () => path.join(legacyPaths().dir, 'anthropic-api-key');
const legacyRef = 'legacy-anthropic';
const legacyService = 'spar-anthropic-api';

function security(args, input) {
  if (process.env.SPAR_TEST_DISABLE_API_KEYCHAIN === '1') {
    if (args[0] === 'find-generic-password') return { status: 44, stdout: '' };
    throw new Error('Keychain access is disabled.');
  }
  const result = child.spawnSync('/usr/bin/security', args, {
    input, shell: false, env: {}, encoding: 'utf8', timeout: 5000,
  });
  if (result.error) throw new Error('Could not access Keychain.');
  return result;
}

function keychainFind(selectors) {
  const result = security(['find-generic-password', ...selectors, '-w']);
  if (result.status !== 0) throw new Error('Could not read the Keychain entry.');
  return result.stdout.trim();
}

function legacyExists() {
  if (process.platform === 'win32') return false;
  if (process.platform !== 'darwin') return Boolean(fs.lstatSync(legacyFile(), { throwIfNoEntry: false }));
  const result = security(['find-generic-password', '-s', legacyService]);
  if (result.status !== 0 && result.status !== 44) throw new Error('Could not check for the existing Claude API key.');
  return result.status === 0;
}

function legacyPresent() {
  if (process.platform === 'win32') return false;
  if (process.platform === 'darwin') return legacyExists();
  const file = legacyFile();
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) return false;
  fs.accessSync(file, fs.constants.R_OK);
  return true;
}

function directory(dir, create = false, legacy = false) {
  let created = false;
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); created = true; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid &&
      (stat.uid !== process.getuid() || (legacy ? stat.mode & 0o022 : (stat.mode & 0o7777) !== 0o700)))) {
    throw new Error('Claude API key storage requires private directories.');
  }
  if (process.platform === 'win32') {
    try { require('./players').privateWindowsAcl(dir, created); }
    catch (error) {
      if (created) try { fs.rmdirSync(dir); } catch { /* keep the ACL error */ }
      throw error;
    }
  }
}

const newRef = () => process.platform === 'darwin' ? 'keychain' : process.platform === 'win32' ? 'dpapi' : 'file';

function store(provider, record, dir) {
  const { id, secretRef } = record;
  const legacy = secretRef === legacyRef;
  if (secretRef === 'keychain' || (legacy && process.platform === 'darwin')) {
    const service = legacy ? legacyService : `spar-api/${provider}/${id}`;
    const selectors = ['-s', service, ...(legacy ? [] : ['-a', 'spar'])];
    const remove = () => {
      if (![0, 44].includes(security(['delete-generic-password', ...selectors]).status)) {
        throw new Error('Could not delete the Keychain entry.');
      }
    };
    const read = () => {
      const stored = keychainFind(selectors);
      if (legacy) return stored;
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stored) || stored.length % 4 !== 0) {
        throw new Error('Could not read the Keychain entry.');
      }
      return Buffer.from(stored, 'base64').toString('utf8');
    };
    return {
      read, remove,
      write(secret) {
        // Base64 keeps the password a single token in security's interactive command parser.
        const encoded = Buffer.from(secret).toString('base64');
        const result = security(['-i'], `add-generic-password ${selectors.join(' ')} -w ${encoded}\n`);
        if (result.status === 0 && read() === secret) return;
        throw new Error('Could not verify the Keychain entry.');
      },
    };
  }

  const file = legacy ? legacyFile() : path.join(dir, 'secret');
  const checkDir = () => {
    if (!legacy) {
      directory(path.dirname(path.dirname(dir)));
      directory(path.dirname(dir));
      directory(dir);
    }
  };
  const remove = () => { checkDir(); fs.rmSync(file, { force: true }); };
  if (secretRef === 'dpapi') {
    const { protectWindows, unprotectWindows } = require('./hub/sync-keystore');
    return {
      read() {
        checkDir();
        const hex = unprotectWindows(readPrivate(file, true));
        if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new Error('Could not read the protected key.');
        return Buffer.from(hex, 'hex').toString('utf8');
      },
      write(secret) {
        checkDir();
        fs.writeFileSync(file, protectWindows(Buffer.from(secret).toString('hex')), { flag: 'wx' });
        require('./players').privateWindowsAcl(file, false, { fresh: true });
      },
      remove,
    };
  }
  return {
    read() { checkDir(); return readPrivate(file); },
    write(secret) { checkDir(); fs.writeFileSync(file, secret, { flag: 'wx', mode: 0o600 }); },
    remove,
  };
}

module.exports = { directory, legacyExists, legacyPresent, legacyRef, newRef, store, validSecret };
