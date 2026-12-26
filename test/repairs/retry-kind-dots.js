'use strict';
const assert = require('node:assert/strict');
const { breachKind } = require('../../lib/connector-recipes.js');
assert.equal(breachKind({ item: { type: 'example.com' } }), 'example');
assert.equal(breachKind({ item: { type: 'WebSearch' } }), 'WebSearch');
assert.equal(breachKind({ item: { type: 'mcp__foo.bar' } }), 'mcp__foo');
assert.equal(breachKind({ item: { type: 123 } }), 'unknown item');
