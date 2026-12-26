'use strict';
const assert = require('node:assert/strict');
const { agentEnv } = require('../../lib/run.js');

const source = {
  CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 's',
  CLAUDE_CODE_GATEWAY_TOKEN: 's',
  CODEX_ACCESS_TOKEN: 's',
  ANTHROPIC_BASE_URL: 'u',
  CLAUDE_CODE_USE_BEDROCK: '1',
};

const coded = agentEnv(false, '/repo', {}, false, { source });
assert.equal(Object.hasOwn(coded, 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN'), false);
assert.equal(Object.hasOwn(coded, 'CLAUDE_CODE_GATEWAY_TOKEN'), false);
assert.equal(Object.hasOwn(coded, 'CODEX_ACCESS_TOKEN'), false);
assert.equal(coded.ANTHROPIC_BASE_URL, 'u');
assert.equal(coded.CLAUDE_CODE_USE_BEDROCK, '1');

const chat = agentEnv(false, null, {}, false, { source });
assert.equal(chat.CLAUDE_CODE_OAUTH_REFRESH_TOKEN, 's');
assert.equal(chat.CLAUDE_CODE_GATEWAY_TOKEN, 's');
assert.equal(chat.CODEX_ACCESS_TOKEN, 's');
assert.equal(chat.ANTHROPIC_BASE_URL, 'u');
assert.equal(chat.CLAUDE_CODE_USE_BEDROCK, '1');

const ordinary = agentEnv(false, null, {}, false, { source: { FOO: '1' } });
assert.equal(ordinary.FOO, '1');

const missing = agentEnv(false, '/repo', {}, false, { source: { FOO: '1' } });
assert.equal(missing.FOO, '1');
assert.equal(Object.hasOwn(missing, 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN'), false);
