'use strict';

// Existing Anthropic budget fixtures have no installed Keychain item.
const child = require('child_process');
const spawn = child.spawnSync;
child.spawnSync = (file, args, options) => {
  if (file === '/usr/bin/security') return { status: 44, stdout: '', stderr: '' };
  return spawn(file, args, options);
};
