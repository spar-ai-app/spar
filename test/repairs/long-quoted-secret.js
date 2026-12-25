'use strict';
const assert = require('node:assert/strict');
const { redactCredentials } = require('../../lib/hub/redact');
const long = 'a1'.repeat(2500);
for (const quote of ['"', "'"]) {
  const text = 'docker run -e API_KEY=' + quote + long + quote + ' img';
  const result = redactCredentials(text, {});
  assert.equal(typeof result, 'string');
  assert.equal(result.includes('a1a1a1a1'), false);
  assert.equal(result.endsWith(' img'), true);
}
const dataText = 'run data="' + long + '" now';
assert.equal(redactCredentials(dataText, {}), dataText);
const hugeText = 'docker run -e API_KEY="' + 'b2'.repeat(4000000) + '" img';
const hugeResult = redactCredentials(hugeText, {});
assert.equal(typeof hugeResult, 'string');
assert.equal(hugeResult.includes('b2b2b2b2'), false);
const unclosedText = 'docker run -e API_KEY="' + long + ' img';
assert.doesNotThrow(() => redactCredentials(unclosedText, {}));
