'use strict';

const assert = require('node:assert/strict');

module.exports = function handoffUrl(html) {
  const refresh = html.match(/<meta http-equiv="refresh" content="0;url=([^"]+)">/);
  assert.ok(refresh, 'Expected an OAuth hand-off URL');
  return new URL(refresh[1].replace(/&amp;/g, '&'));
};
