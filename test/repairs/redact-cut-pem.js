'use strict';

const assert = require('node:assert/strict');
const { redactor } = require('../../lib/hub/redact.js');

const redact = redactor({ env: {} });

assert.strictEqual(
  redact('-----BEGIN PRIVATE KEY-----\nABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'),
  '[redacted]',
);

assert.strictEqual(
  redact('-----BEGIN PRIVATE KEY-----\nABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh1j'),
  '[redacted]',
);

assert.strictEqual(
  redact('-----BEGIN PRIVATE KEY-----\nthrowInvalidKeyError'),
  '-----BEGIN PRIVATE KEY-----\nthrowInvalidKeyError',
);

assert.strictEqual(redact('hello world'), 'hello world');
