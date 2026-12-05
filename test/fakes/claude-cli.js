'use strict';
// The script the Windows npm-style shim bin/claude.cmd names. It runs the shared fake as claude.
process.argv.splice(2, 0, 'claude');
require('./fake.js');
