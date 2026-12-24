'use strict';

// A module registry of its own for one generation of spar's installed files. The process's require cache
// would keep every file at the version it first read, and a require() that runs later, inside a function,
// would mix versions. Here every code file under lib/ and package.json is read once at load, so a
// generation stays whole for as long as something uses it, whatever is installed afterwards. Node's
// cache is not touched, and the registry is collected with the last thing that refers to it.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function readFiles(dir, sources) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) readFiles(file, sources);
    else if (entry.isFile() && /\.(?:js|json)$/i.test(entry.name)) sources.set(file, fs.readFileSync(file, 'utf8'));
  }
}

// Listeners a file adds while it loads would keep its generation alive for ever.
function processListeners() {
  const found = [];
  for (const target of [process, process.stdin, process.stdout, process.stderr]) {
    for (const event of target.eventNames()) {
      for (const listener of target.rawListeners(event)) found.push({ target, event, listener });
    }
  }
  return found;
}

function loadGeneration(root) {
  const base = fs.realpathSync(root);
  const lib = path.join(base, 'lib') + path.sep;
  const manifest = path.join(base, 'package.json');
  const sources = new Map([[manifest, fs.readFileSync(manifest, 'utf8')]]);
  readFiles(lib, sources);
  const modules = new Map();
  const added = [];

  // A file of this install, or null for what Node itself loads, such as node:fs.
  function resolve(from, id) {
    if (!id.startsWith('.') && !path.isAbsolute(id)) return null;
    const wanted = path.resolve(path.dirname(from), id);
    for (const file of [wanted, wanted + '.js', wanted + '.json', path.join(wanted, 'index.js')]) {
      if (sources.has(file)) return file;
    }
    // Never fall back to the disk: that would be another version's file.
    if (wanted.startsWith(lib)) throw Object.assign(new Error(`Cannot find module '${id}'`), { code: 'MODULE_NOT_FOUND' });
    return null;
  }

  function requireFrom(from) {
    const node = createRequire(from);
    const own = id => {
      const file = resolve(from, id);
      return file ? load(file) : node(id);
    };
    own.resolve = id => resolve(from, id) ?? node.resolve(id);
    own.main = require.main;
    return own;
  }

  function load(file) {
    const known = modules.get(file);
    if (known) return known.exports;
    const module = { id: file, filename: file, exports: {} };
    modules.set(file, module);
    try {
      if (file.endsWith('.json')) module.exports = JSON.parse(sources.get(file));
      else {
        const run = vm.compileFunction(sources.get(file).replace(/^#!.*/, ''),
          ['exports', 'require', 'module', '__filename', '__dirname'], { filename: file });
        const before = new Set(processListeners().map(entry => entry.listener));
        try { run.call(module.exports, module.exports, requireFrom(file), module, file, path.dirname(file)); }
        finally { added.push(...processListeners().filter(entry => !before.has(entry.listener))); }
      }
    } catch (error) {
      modules.delete(file);
      throw error;
    }
    return module.exports;
  }

  return {
    require: requireFrom(manifest),
    // Called when nothing is served by this generation any more. Removing a listener twice does nothing.
    dispose() {
      for (const { target, event, listener } of added.splice(0)) target.removeListener(event, listener);
    }
  };
}

module.exports = { loadGeneration };
