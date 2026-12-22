'use strict';
const fs = require('fs'), os = require('os'), path = require('path');

// Inject one failure after the initial successful probe. Record even swallowed reads.
function vanish(step, recheck = false) {
  const root = path.join(os.homedir(), '.spar');
  const profiles = path.join(root, 'profiles');
  const target = step === 'home' ? root : profiles;
  const operation = step === 'listing' ? 'readdirSync' : 'lstatSync';
  const originals = {};
  const reads = [];
  let probes = 0, failed = false;
  for (const method of ['lstatSync', 'readdirSync', 'statSync', 'openSync', 'readFileSync', 'existsSync']) {
    originals[method] = fs[method];
    fs[method] = (file, ...args) => {
      if (failed) {
        if (!reads.length && (file === root || String(file).startsWith(root + path.sep))) reads.push([method, file]);
      } else if (probes >= (recheck ? 2 : 1) && method === operation && file === target) {
        failed = true;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      const result = originals[method](file, ...args);
      if (method === 'lstatSync' && file === profiles) probes++;
      return result;
    };
  }
  return () => {
    Object.assign(fs, originals);
    return { failed, reads };
  };
}

module.exports = vanish;
if (process.env.SPAR_TEST_VANISH) {
  const restore = vanish(process.env.SPAR_TEST_VANISH);
  process.on('exit', () => console.error(JSON.stringify(restore())));
}
