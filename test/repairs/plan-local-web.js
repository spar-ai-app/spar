'use strict';

const assert = require('node:assert/strict');
const { rosterLines } = require('../../lib/plan.js');

// With web search in play, a local player must be marked as having no web search.
assert.deepEqual(
  rosterLines([{ id: 'local:qwen', optIn: true }], { web: true }),
  ['- local:qwen (local): research 2 without web search, writing 2'],
);

// Without the web option, the default output is unchanged.
assert.deepEqual(
  rosterLines([{ id: 'local:qwen', optIn: true }]),
  ['- local:qwen (local): research 2, writing 2'],
);

// When Grok is present, both Grok and local research lines carry the annotation.
const withGrok = rosterLines([{ id: 'local:qwen', optIn: true }, { id: 'grok', optIn: true }]);
assert.ok(withGrok[0].includes('research 2 without web search'), withGrok[0]);
assert.ok(withGrok[1].includes('research 2 without web search'), withGrok[1]);

// An ordinary player is unchanged: research with no web qualification.
const claude = rosterLines([{ id: 'claude', optIn: true }]);
assert.equal(claude.length, 1);
assert.ok(claude[0].includes('research 2'), claude[0]);
assert.ok(!claude[0].includes('without web search'), claude[0]);

// An empty roster stays empty.
assert.deepEqual(rosterLines([]), []);

// The planner must pass whether web search is on, or the roster annotation never reaches spar plan.
const sparSrc = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'bin', 'spar.js'), 'utf8');
assert.ok(sparSrc.includes('plan.rosterLines(pool, { code: o.code, web: !o.noWeb })'));
