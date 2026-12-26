'use strict';
const assert = require('node:assert/strict');
const { withNotices } = require('../../lib/websync-status.js');

const summary = '3 more chat sync accounts need attention. Run spar doctor to see them.';

const unchanged = { notices: ['a', summary] };
assert.deepEqual(
  withNotices(unchanged, ['a', 'b', 'c', 'd']),
  unchanged,
);

assert.deepEqual(
  withNotices({ notices: ['x'] }, ['a', 'b']),
  { notices: ['x', 'a', 'b'] },
);
