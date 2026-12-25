'use strict';
// Preloaded into spar: the Codex sign-in link is refused as on Windows without Developer Mode, so spar
// makes its private copy. The platform reads as win32 only until that copy is written.
const fs = require('node:fs');
const path = require('node:path');
require('../../lib/players').privateWindowsAcl = () => {};
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const { symlinkSync, writeFileSync } = fs;
let pending = null;
fs.symlinkSync = (source, target, type) => {
  if (path.basename(String(target)) !== 'auth.json') return symlinkSync(source, target, type);
  pending = String(target);
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  throw Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' });
};
fs.writeFileSync = (file, ...rest) => {
  if (String(file) !== pending) return writeFileSync(file, ...rest);
  pending = null;
  Object.defineProperty(process, 'platform', platform);
  writeFileSync(path.join(process.env.FAKE_STATE, 'copied'), String(file));
  return writeFileSync(file, ...rest);
};
