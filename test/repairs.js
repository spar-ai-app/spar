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
  for (const name of names) {
    const result = spawnSync(process.execPath, [path.join(dir, name)], { encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(result.status, 0, name + '\nstdout: ' + result.stdout + '\nstderr: ' + result.stderr);
    ok('repair test: ' + name.slice(0, -'.js'.length));
  }
};
