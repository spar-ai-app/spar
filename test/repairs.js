'use strict';
// Each file in test/repairs shows one repaired fault and runs alone.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

module.exports = function (ok) {
  const dir = path.join(__dirname, 'repairs');
  const names = fs.readdirSync(dir).filter((name) => name.endsWith('.js')).sort();
  assert.ok(names.length > 0, 'no repair tests found');
  const failed = [];
  for (const name of names) {
    const result = spawnSync(process.execPath, [path.join(dir, name)], { encoding: 'utf8', timeout: 60000 });
    if (result.status !== 0) {
      failed.push(name + '\nstdout: ' + result.stdout + '\nstderr: ' + result.stderr);
    } else {
      ok('repair test: ' + name.slice(0, -'.js'.length));
    }
  }
  assert.strictEqual(failed.length, 0, failed.join('\n\n'));
};
