'use strict';
const assert = require('node:assert/strict');
const { redactor } = require('../../lib/hub/redact.js');

const redact = redactor({ env: {} });

assert.strictEqual(
  redact('{"bearer":"abcdefghijklmnopqr"}'),
  '{"bearer":"[redacted]"}'
);
assert.strictEqual(
  redact('{"Bearer":"abcdefghijklmnopqr"}'),
  '{"Bearer":"[redacted]"}'
);
assert.strictEqual(
  redact('{"bearer":"abc"}'),
  '{"bearer":"abc"}'
);
assert.strictEqual(
  redact('{"bearer":"/usr/local/bearerfile"}'),
  '{"bearer":"/usr/local/bearerfile"}'
);
assert.strictEqual(
  redact('{"bearer":"config.auth.bearer"}'),
  '{"bearer":"config.auth.bearer"}'
);
assert.strictEqual(
  redact('{"bearer":"access-token-here"}'),
  '{"bearer":"access-token-here"}'
);
assert.strictEqual(
  redact('{"name":"example","count":3}'),
  '{"name":"example","count":3}'
);
assert.strictEqual(
  redact('bearer: accessToken'),
  'bearer: accessToken'
);
