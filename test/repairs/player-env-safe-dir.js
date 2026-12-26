'use strict';
const assert = require('node:assert/strict');
const { playerEnv } = require('../../lib/run.js');

function envFor(value) {
  return playerEnv({
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: value,
  }, 'claude', false);
}

// Valid POSIX path containing '@' must be preserved.
{
  const out = envFor('/Users/user@example.com/repo');
  assert.equal(out.GIT_CONFIG_COUNT, '2');
  assert.equal(out.GIT_CONFIG_KEY_0, 'safe.directory');
  assert.equal(out.GIT_CONFIG_VALUE_0, '/Users/user@example.com/repo');
  assert.equal(out.GIT_CONFIG_KEY_1, 'credential.helper');
}

// Ordinary valid POSIX path must be preserved.
{
  const out = envFor('/home/user/repo');
  assert.equal(out.GIT_CONFIG_COUNT, '2');
  assert.equal(out.GIT_CONFIG_KEY_0, 'safe.directory');
  assert.equal(out.GIT_CONFIG_VALUE_0, '/home/user/repo');
}

// Non-absolute value must still be dropped.
{
  const out = envFor('relative/repo');
  assert.equal(out.GIT_CONFIG_COUNT, '1');
  assert.equal(out.GIT_CONFIG_KEY_0, 'credential.helper');
}

// Colon and '=' must still be dropped, even with '@' present.
for (const value of ['/user:pass@host/repo', '/token=x', '/home/user/a:b=c#d?e/repo']) {
  const out = envFor(value);
  assert.equal(out.GIT_CONFIG_COUNT, '1', value);
  assert.equal(out.GIT_CONFIG_KEY_0, 'credential.helper', value);
}
