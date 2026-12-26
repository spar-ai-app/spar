'use strict';

const assert = require('node:assert/strict');
const { redactor } = require('../../lib/hub/redact.js');

const redact = redactor({ env: {} });

assert.equal(
  redact('api_key: Abcd1234/Efgh5678'),
  'api_key: [redacted]'
);

assert.equal(
  redact('api_key: Qrst5678/UVwx9012'),
  'api_key: [redacted]'
);

assert.equal(
  redact('API_KEY=config2/keys3'),
  'API_KEY=config2/keys3'
);

assert.equal(
  redact('API_KEY=secrets/prod-2026/key1'),
  'API_KEY=secrets/prod-2026/key1'
);

assert.equal(
  redact('api_key: /home/user/key'),
  'api_key: /home/user/key'
);
