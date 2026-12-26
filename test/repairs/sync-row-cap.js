'use strict';
const assert = require('node:assert/strict');
const sync = require('../../lib/hub/sync');

// Exported chunkRows must be the internal 200 cap used by stage/receive.
assert.strictEqual(sync.chunkRows, 200);

// Ordinary valid inputs unaffected by the export: existing exported constants.
assert.deepStrictEqual(sync.limits, { file: 67108864, bytes: 4194304, changes: 2048 });
assert.strictEqual(sync.timing.leaseMs, 90000);

// chunkRows must be a usable numeric row budget, not undefined/null.
assert.strictEqual(typeof sync.chunkRows, 'number');
assert.ok(Number.isInteger(sync.chunkRows) && sync.chunkRows > 0);
