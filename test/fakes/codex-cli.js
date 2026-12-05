'use strict';
// The script the Windows npm-style shim bin/codex.cmd names. It runs the shared fake as codex.
process.argv.splice(2, 0, 'codex');
require('./fake.js');
