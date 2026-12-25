'use strict';
const fs = require('node:fs');

// Makes a folder that spar accepts as private. On Windows privateWindowsStorage sets the ACL only on a folder
// it makes itself, and spar checks .spar, profiles and the profile folder, so call this once for each level.
module.exports = function privateFolder(dir) {
  if (process.platform === 'win32') require('../lib/players').privateWindowsStorage(dir);
  else fs.mkdirSync(dir, { mode: 0o700 });
};
