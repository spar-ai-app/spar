'use strict';
const assert = require('node:assert/strict');
const { agentEnv } = require('../../lib/run.js');

// With top, CLAUDE_CODE_SESSION_ACCESS_TOKEN must be deleted.
{
  const env = agentEnv(false, '/repo', {}, false, {
    source: { CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'tok-123', PATH: '/usr/bin' },
    win: false,
  });
  assert.equal(env.CLAUDE_CODE_SESSION_ACCESS_TOKEN, undefined);
}

// With top, an ordinary valid entry goes through and is kept.
{
  const env = agentEnv(false, '/repo', {}, false, {
    source: { CLAUDE_CODE_USE_BEDROCK: '1', PATH: '/usr/bin' },
    win: false,
  });
  assert.equal(env.CLAUDE_CODE_USE_BEDROCK, '1');
}

// With top, an already-listed code token stays deleted.
{
  const env = agentEnv(false, '/repo', {}, false, {
    source: { CLAUDE_CODE_GATEWAY_TOKEN: 'gw-1' },
    win: false,
  });
  assert.equal(env.CLAUDE_CODE_GATEWAY_TOKEN, undefined);
}

// Without top, the session token keeps its current handling.
{
  const env = agentEnv(false, null, {}, false, {
    source: { CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'tok-123' },
    win: false,
  });
  assert.equal(env.CLAUDE_CODE_SESSION_ACCESS_TOKEN, 'tok-123');
}
