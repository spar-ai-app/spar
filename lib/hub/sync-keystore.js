'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const windowsKeys = new Map();

function run(file, args, input) {
  const result = spawnSync(file, args, { input, encoding: 'utf8', windowsHide: true, timeout: 8000 });
  if (result.error || result.status !== 0) throw new Error('Could not access the OS sync key store.');
  return result.stdout.trim();
}

function decode(text) {
  if (!/^[a-f0-9]{64}$/.test(text)) throw new Error('Invalid stored sync key.');
  return Buffer.from(text, 'hex');
}

function checkDevice(device) {
  if (typeof device !== 'string' || !/^[a-f0-9]{32}$/.test(device)) throw new Error('Invalid sync device.');
  return device;
}

function keystore(local) {
  if (process.platform === 'darwin') {
    const args = device => ['-s', 'spar-hub-sync-v1', '-a', checkDevice(device)];
    const get = ({ device }) => decode(run('/usr/bin/security', ['find-generic-password', ...args(device), '-w']));
    // args() holds only the item selectors (-s, -a), which delete-generic-password takes as argv too.
    const remove = settings => { run('/usr/bin/security', ['delete-generic-password', ...args(settings.device)]); };
    return {
      get,
      put(settings, key) {
        run('/usr/bin/security', ['-i'],
          `add-generic-password ${args(settings.device).join(' ')} -w ${key.toString('hex')}\n`);
        let verified = false;
        try { verified = get(settings).equals(key); } catch { /* reported below */ }
        if (!verified) {
          // The caller only removes keys put() reported as stored, so remove this one here.
          let message = 'Could not verify the Keychain sync key.';
          try { remove(settings); } catch { message += ' The unverified key could not be removed from the Keychain.'; }
          throw new Error(message);
        }
      },
      // Only for a key put() stored in a setup that then failed.
      remove
    };
  }
  if (process.platform === 'win32') {
    const file = device => path.join(local, `sync-${checkDevice(device)}.dpapi`);
    const powershell = (script, input) => {
      const root = process.env.SystemRoot;
      if (!/^[A-Za-z]:\\/.test(root || '')) throw new Error('Windows system directory is unavailable.');
      return run(path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference = "Stop"; ' + script], input);
    };
    return {
      get({ device }) {
        const name = file(device);
        const cached = windowsKeys.get(name);
        if (cached) return Buffer.from(cached);
        const { privateWindowsAcl } = require('../players');
        if (!fs.lstatSync(name).isFile()) throw new Error('Invalid DPAPI key file.');
        privateWindowsAcl(name);
        const encrypted = fs.readFileSync(name, 'utf8');
        const key = decode(powershell(`
          $secure = ConvertTo-SecureString ([Console]::In.ReadToEnd().Trim())
          $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
          try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
          finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
        `, encrypted));
        windowsKeys.set(name, key);
        return Buffer.from(key);
      },
      put({ device }, key) {
        const encrypted = powershell(`
          $secure = ConvertTo-SecureString ([Console]::In.ReadToEnd().Trim()) -AsPlainText -Force
          ConvertFrom-SecureString $secure
        `, key.toString('hex'));
        const name = file(device);
        fs.writeFileSync(name, encrypted, { flag: 'wx' });
        // The caller only removes keys put() reported as stored, so a file this
        // call created and could not make private is removed here.
        try { require('../players').privateWindowsAcl(name); }
        catch (error) {
          try { fs.rmSync(name, { force: true }); }
          catch (cleanup) { error.message += ` Delete ${name} (${cleanup.message}).`; }
          throw error;
        }
        windowsKeys.set(name, Buffer.from(key));
      },
      // Only for a key put() stored in a setup that then failed.
      remove({ device }) {
        const name = file(device);
        windowsKeys.delete(name);
        fs.rmSync(name, { force: true });
      }
    };
  }
  function check(file) {
    if (process.platform !== 'linux' || !file) throw new Error('Sync on Linux requires --key-file with mode 0600.');
    return file;
  }
  return {
    get({ key_file: file }) {
      const fd = fs.openSync(check(file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size !== 64) {
          throw new Error('Sync key file must be a private regular file with mode 0600.');
        }
        return decode(fs.readFileSync(fd, 'utf8'));
      } finally { fs.closeSync(fd); }
    },
    put({ key_file: file }, key) {
      fs.writeFileSync(check(file), key.toString('hex'), { flag: 'wx', mode: 0o600 });
    },
    // Only for a key file put() created (it refuses an existing file) in a setup that then failed.
    remove({ key_file: file }) { fs.rmSync(check(file), { force: true }); }
  };
}

function storageWarning(local) {
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/bin/fdesetup', ['status'], { encoding: 'utf8', timeout: 1500 });
    if (/^FileVault is On\./i.test(result.stdout ?? '')) return null;
    if (/^FileVault is Off\./i.test(result.stdout ?? '')) return 'FileVault is off. The local hub is plaintext.';
    return 'FileVault status is unknown. Check disk encryption.';
  }
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot;
    const drive = path.parse(local).root.slice(0, 2);
    if (/^[A-Za-z]:\\/.test(root ?? '') && /^[A-Za-z]:$/.test(drive ?? '')) {
      const result = spawnSync(path.join(root, 'System32', 'manage-bde.exe'), ['-status', drive],
        { encoding: 'utf8', timeout: 1500, windowsHide: true });
      if (/Protection Status:\s+Protection On/i.test(result.stdout ?? '')) return null;
      if (/Protection Status:\s+Protection Off/i.test(result.stdout ?? '')) return 'BitLocker is off. The local hub is plaintext.';
    }
    return 'BitLocker status is unknown. Check device encryption and the hub volume.';
  }
  return 'Check disk encryption. The local hub is plaintext.';
}

module.exports = { keystore, storageWarning };
