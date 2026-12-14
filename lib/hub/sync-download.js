'use strict';

const path = require('node:path');
const { constants: { errno } } = require('node:os');
const child = require('node:child_process');
const { getSystemErrorMap } = require('node:util');

const waiting = 'journal downloading';
const hint = 'Make the sync folder available offline in your cloud app: Dropbox "Make available offline", iCloud "Keep Downloaded", or OneDrive "Always keep on this device".';
const macHint = "This Mac's background sync cannot download online-only files. In Dropbox (or iCloud, OneDrive), make the spar sync folder available offline.";
const hintFor = diagnostic => diagnostic?.code === 'dataless' && diagnostic.errno ? macHint : hint;
const systemCodes = new Set([...getSystemErrorMap().values()].map(([code]) => code));
systemCodes.add('EDEADLK'); // libuv can omit Darwin's dataless read errno from its map.
const safeCode = error => systemCodes.has(error.code) ? error.code : undefined;

function downloadWait(code = 'dataless', errnoName) {
  return Object.assign(new Error('Journal file is downloading.'), { code, downloadPending: true,
    ...(errnoName && { errno: errnoName }) });
}

function run(file, args, input, timeout = 2500) {
  const result = child.spawnSync(file, args, {
    input, encoding: 'utf8', windowsHide: true, shell: false, timeout, killSignal: 'SIGKILL'
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function macPlaceholder(file) {
  // Node Stats does not expose st_flags. BSD stat uses lstat without -L.
  const flags = run('/usr/bin/stat', ['-f', '%Xf', path.resolve(file)]);
  return /^[0-9a-f]+$/i.test(flags) && Boolean(parseInt(flags, 16) & 0x40000000);
}

function windowsPlaceholder(file) {
  const root = process.env.SystemRoot;
  if (!/^[A-Za-z]:\\/.test(root || '')) return false;
  const powershell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Pass the literal path through stdin. Keep it out of PowerShell source and
  // encode it as ASCII for Windows PowerShell's console input encoding.
  const script = '$ErrorActionPreference = "Stop"; ' +
    '$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); ' +
    '[int][IO.File]::GetAttributes($p)';
  const flags = run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script],
    Buffer.from(file, 'utf8').toString('base64'), 8000);
  return /^\d+$/.test(flags) && Boolean(Number(flags) & (0x400000 | 0x1000));
}

// Call only after rejecting non-regular files. Interactive reads can download
// placeholders. Background reads may be denied by macOS or the provider.
function readCloudFile(file, read, platform = process.platform) {
  try {
    return read();
  } catch (error) {
    if (error.downloadPending) throw error;
    const absolute = path.resolve(file);
    if (platform === 'darwin') {
      const deadlock = error.code === 'EDEADLK' || error.errno === -errno.EDEADLK;
      if (macPlaceholder(absolute)) {
        if (deadlock) throw downloadWait('dataless', 'EDEADLK');
        if (error.code === 'EPERM' || error.errno === -errno.EPERM) throw downloadWait('dataless', 'EPERM');
        throw downloadWait(safeCode(error));
      }
      if (deadlock) throw downloadWait('EDEADLK');
    }
    if (platform === 'win32' && windowsPlaceholder(absolute)) throw downloadWait(safeCode(error));
    throw error;
  }
}

module.exports = { waiting, macHint, hintFor, macPlaceholder, safeCode, downloadWait, readCloudFile };
