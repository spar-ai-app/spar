'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { readCloudFile } = require('./sync-download');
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

function powershell(script, input) {
  const root = process.env.SystemRoot;
  if (!/^[A-Za-z]:\\/.test(root || '')) throw new Error('Windows system directory is unavailable.');
  const file = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = "$ProgressPreference='SilentlyContinue'; " + '$ErrorActionPreference = "Stop"; ' + script;
  const args = ['-NoProfile', '-NonInteractive', '-Command', command];
  const result = spawnSync(file, args, { input, encoding: 'utf8', windowsHide: true, timeout: 8000,
    env: { SystemRoot: root, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA } });
  if (result.error || result.status !== 0) {
    // Name the failure kind only; PowerShell output is never shown, since it can echo its input.
    const why = result.error ? (result.error.code === 'ETIMEDOUT' ? 'timed out' : result.error.code || 'could not start') : 'exit ' + result.status;
    throw new Error(`Could not access Windows protected storage (${why}).`);
  }
  return result.stdout.trim();
}

function protectWindows(text) {
  return powershell(`
    $secure = ConvertTo-SecureString ([Console]::In.ReadToEnd().Trim()) -AsPlainText -Force
    ConvertFrom-SecureString $secure
  `, text);
}

function unprotectWindows(text) {
  return powershell(`
    $secure = ConvertTo-SecureString ([Console]::In.ReadToEnd().Trim())
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
  `, text);
}

function keystore(local) {
  if (process.platform === 'darwin') {
    const args = device => ['-s', 'spar-hub-sync-v1', '-a', checkDevice(device)];
    const files = fileKeystore();
    const get = settings => {
      if (settings.key_file) {
        try { return files.get(settings); }
        catch (error) {
          // Older Mac identities could record --key-file while storing the key in Keychain.
          if (error.code !== 'ENOENT' || error.downloadPending) throw error;
        }
      }
      return decode(run('/usr/bin/security', ['find-generic-password', ...args(settings.device), '-w']));
    };
    // args() holds only the item selectors (-s, -a), which delete-generic-password takes as argv too.
    const remove = settings => {
      if (settings.key_file && files.remove(settings)) return;
      const { device } = settings;
      const result = spawnSync('/usr/bin/security', ['delete-generic-password', ...args(device)],
        { encoding: 'utf8', timeout: 8000 });
      if (result.error || (result.status !== 0 && result.status !== 44 &&
          !/The specified item could not be found in the keychain/.test(result.stderr ?? ''))) {
        throw new Error(removalHint(local, { device }));
      }
    };
    return {
      get,
      put(settings, key) {
        if (settings.key_file) return files.put(settings, key);
        run('/usr/bin/security', ['-i'],
          `add-generic-password ${args(settings.device).join(' ')} -w ${key.toString('hex')}\n`);
        let verified = false;
        try { verified = get(settings).equals(key); } catch { /* reported below */ }
        if (!verified) {
          // The caller only removes keys put() reported as stored, so remove this one here.
          let message = 'Could not verify the Keychain sync key.';
          try { remove(settings); } catch { message += ' The unverified key could not be removed. ' + removalHint(local, settings); }
          throw new Error(message);
        }
      },
      remove
    };
  }
  if (process.platform === 'win32') {
    const file = device => path.join(local, `sync-${checkDevice(device)}.dpapi`);
    return {
      devices() {
        return fs.readdirSync(local, { withFileTypes: true }).flatMap(entry => {
          const match = /^sync-([a-f0-9]{32})\.dpapi$/.exec(entry.name);
          return entry.isFile() && match ? [match[1]] : [];
        });
      },
      get({ device }) {
        const name = file(device);
        require('./windows-file').checkWindowsFile(name, 'Invalid DPAPI key file.');
        const encrypted = readCloudFile(name, () => fs.readFileSync(name, 'utf8'));
        // The cached key is reused only while the file still holds the same bytes.
        const cached = windowsKeys.get(name);
        if (cached?.encrypted === encrypted) return Buffer.from(cached.key);
        const key = decode(unprotectWindows(encrypted));
        windowsKeys.set(name, { encrypted, key });
        return Buffer.from(key);
      },
      put({ device }, key) {
        const encrypted = protectWindows(key.toString('hex'));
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
        windowsKeys.set(name, { encrypted, key: Buffer.from(key) });
      },
      remove({ device }) {
        const name = file(device);
        windowsKeys.delete(name);
        fs.rmSync(name, { force: true });
      }
    };
  }
  return fileKeystore();
}

function fileKeystore() {
  function check(file) {
    if (!file || !['darwin', 'linux'].includes(process.platform)) throw new Error('Sync on Linux requires --key-file with mode 0600.');
    return file;
  }
  function checkFile(stat) {
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size !== 64) {
      throw new Error('Sync key file must be a private regular file with mode 0600.');
    }
  }
  const get = ({ key_file: file }) => {
    check(file);
    const read = () => {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        checkFile(fs.fstatSync(fd));
        return fs.readFileSync(fd, 'utf8');
      } finally { fs.closeSync(fd); }
    };
    if (process.platform !== 'darwin') return decode(read());
    checkFile(fs.lstatSync(file));
    return decode(readCloudFile(file, read));
  };
  return {
    get,
    put({ key_file: file }, key) {
      fs.writeFileSync(check(file), key.toString('hex'), { flag: 'wx', mode: 0o600 });
    },
    remove(settings) {
      const file = check(settings.key_file);
      try {
        const key = get(settings);
        if (settings.fingerprint && fingerprint(key) !== settings.fingerprint) {
          throw new Error('The key file changed.');
        }
        fs.unlinkSync(file);
        return true;
      } catch (error) {
        if (error.code !== 'ENOENT' || error.downloadPending) throw error;
        return false;
      }
    }
  };
}

const fingerprint = key => createHash('sha256').update(key).digest('hex');

function removalHint(local, { device, key_file: file }) {
  if (process.platform === 'darwin' && !file) {
    return `Delete the spar-hub-sync-v1 item for account ${checkDevice(device)} in Keychain Access.`;
  }
  if (process.platform === 'win32') file = path.join(local, `sync-${checkDevice(device)}.dpapi`);
  return `Check and remove the sync key file at ${JSON.stringify(file)}.`;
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

module.exports = { protectWindows, unprotectWindows, keystore, fingerprint, removalHint, storageWarning };
