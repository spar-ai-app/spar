'use strict';

const assert = require('node:assert/strict');
const { redactor } = require('../../lib/hub/redact.js');

const redact = redactor({ env: {} });

assert.equal(
  redact('bot 123456789:' + 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw end'),
  'bot [redacted] end'
);

assert.equal(
  redact('https://api.telegram.org/bot123456789:' + 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/getMe'),
  'https://api.telegram.org/bot[redacted]/getMe'
);

assert.equal(redact('123:short'), '123:short');

assert.equal(
  redact('1703497200:da39a3ee5e6b4b0d3255bfef95601890afd80709'),
  '1703497200:da39a3ee5e6b4b0d3255bfef95601890afd80709'
);
