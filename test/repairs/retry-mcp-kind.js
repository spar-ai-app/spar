'use strict';
const assert = require('node:assert/strict');
const { claudeConnectorCheck } = require('../../lib/connector-recipes.js');

const check = claudeConnectorCheck(false, () => {}, undefined, {});
assert.deepStrictEqual(
  check({ type: 'system', subtype: 'init', tools: [], mcp_servers: [{ name: 'filesystem', status: 'connected' }] }),
  { breach: 'an MCP server', kind: 'MCP server' }
);

const validCheck = claudeConnectorCheck(false, () => {}, undefined, {});
assert.deepStrictEqual(
  validCheck({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] }),
  {}
);

const stringCheck = claudeConnectorCheck(false, () => {}, undefined, {});
assert.deepStrictEqual(
  stringCheck({ type: 'system', subtype: 'init', tools: [], mcp_servers: ['filesystem'] }),
  { breach: 'an MCP server', kind: 'MCP server' }
);
