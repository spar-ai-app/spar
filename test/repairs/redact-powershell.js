'use strict';

const assert = require('node:assert/strict');
const { redactor } = require('../../lib/hub/redact.js');

const redact = redactor({ env: {} });

assert.equal(
  redact('Run $env:API_KEY = AbCd1234EfGh5678XyZ9 now'),
  'Run $env:API_KEY = [redacted] now'
);

assert.equal(
  redact('$env:API_KEY = "AbCd1234EfGh5678XyZ9"'),
  '$env:API_KEY = "[redacted]"'
);

assert.equal(
  redact('API_KEY=AbCd1234EfGh5678XyZ9'),
  'API_KEY=[redacted]'
);

assert.equal(
  redact('Run $env:EDITOR = notepad now'),
  'Run $env:EDITOR = notepad now'
);

assert.equal(
  redact('$env:API_KEY = $config.Keys2026'),
  '$env:API_KEY = $config.Keys2026'
);
