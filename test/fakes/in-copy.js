'use strict';

// Required first by stand-ins that change spar's own modules. The server behind spar mcp runs from a
// private copy of the install (lib/hub/install-copy.js), so in such a process the stand-ins get the
// modules of that copy, the ones the server uses, and not a second set beside them.
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const lib = path.join(__dirname, '..', '..', 'lib') + path.sep;
const copy = path.resolve(process.argv[1] ?? '').match(/^.*[\\/]worker-code[\\/][a-f0-9-]{36}(?=[\\/])/)?.[0];
if (copy) {
  const own = path.join(fs.realpathSync(copy), 'lib') + path.sep;
  const resolve = Module._resolveFilename;
  Module._resolveFilename = function (...args) {
    const file = resolve.apply(this, args);
    return file.startsWith(lib) ? own + file.slice(lib.length) : file;
  };
}
