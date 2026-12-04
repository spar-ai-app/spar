'use strict';

const { createInterface } = require('node:readline');
const { parseArgs } = require('node:util');
const { version } = require('../../package.json');
const { openHub, accountByLabel } = require('./store');
const { createTools } = require('./mcp-tools');
const { instructions, refuse: invalid } = require('./runs');

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const boundText = value => {
  const prefix = value.slice(0, 8192);
  return prefix.length < value.length ? prefix.replace(/[\uD800-\uDBFF]$/, '') : prefix;
};

function validateValue(name, value, schema) {
  const { type, minLength, maxLength, minimum, maximum, maxItems, items } = schema;
  if (type === 'object') {
    if (!object(value)) throw invalid('Expected an object.');
    for (const key of schema.required) if (!Object.hasOwn(value, key)) throw invalid('Missing required field.');
    for (const [key, field] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) throw invalid('Unknown field.');
      validateValue(key, field, schema.properties[key]);
    }
    return;
  }
  const valid = type === 'string'
    ? typeof value === 'string' && (!minLength || value.trim().length >= minLength) &&
      (!maxLength || value.length <= maxLength) && (!schema.enum || schema.enum.includes(value))
    : type === 'integer'
      ? Number.isSafeInteger(value) && value >= minimum && (maximum === undefined || value <= maximum)
      : type === 'boolean' ? typeof value === 'boolean' : Array.isArray(value) && value.length <= maxItems;
  if (!valid) throw invalid(`Invalid value for "${name}". See the tool input schema.`);
  if (items) for (const item of value) validateValue(name, item, items);
}

// masked: the text sent in place of any error that was not written for the caller.
function callTool(tools, params, masked) {
  const tool = tools.get(params.name);
  const args = params.arguments === undefined ? {} : params.arguments;
  try {
    if (!tool) throw invalid('Unknown tool. Use tools/list to see available tools.');
    if (!object(args)) throw invalid('Tool arguments must be an object.');
    const { required, properties } = tool.inputSchema;
    for (const name of required) {
      if (!Object.hasOwn(args, name)) throw invalid(`Missing required argument "${name}".`);
    }
    for (const [name, value] of Object.entries(args)) {
      if (!Object.hasOwn(properties, name)) throw invalid('Unknown tool argument.');
      validateValue(name, value, properties[name]);
    }
    const result = tool.run(args);
    // Resume and file reads already bound their text.
    const replacer = ['spar_resume_context', 'spar_read_project_file'].includes(params.name) ? null : (_, value) => {
      if (typeof value === 'string') return boundText(value);
      return Array.isArray(value) ? value.slice(0, 100) : value;
    };
    return { content: [{ type: 'text', text: JSON.stringify(result, replacer) }] };
  } catch (err) {
    // With a mask, only an error written for the caller is shown. A database failure is masked too.
    const message = masked !== undefined ? (err?.expose ? err.message : masked)
      : typeof err?.code === 'string' && err.code.startsWith('ERR_SQLITE') ? 'The local hub database could not complete the request.'
        : err?.message;
    return { isError: true, content: [{ type: 'text', text: boundText(String(message)) }] };
  }
}

async function runMcp(argv) {
  const { values } = parseArgs({ args: argv, options: { as: { type: 'string' } } });
  const label = values.as ?? process.env.SPAR_ACCOUNT;
  if (!label?.trim()) throw new Error('Set the acting account with spar mcp --as <account-label> or SPAR_ACCOUNT.');
  const db = openHub();
  const stops = new Set();
  let closeInput;
  const stop = () => {
    for (const cancel of stops) cancel();
    closeInput?.();
    process.stdin.pause();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const account = accountByLabel(db, label);
    // Built for each request, so a grant the owner adds or removes shows up without a restart.
    const tools = () => createTools(db, account, { connector: { stops } });
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    closeInput = () => lines.close();
    let initialized = false;
    const send = async (id, payload) => {
      const line = JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n';
      await new Promise((resolve, reject) => {
        process.stdout.write(line, error => error ? reject(error) : resolve());
      });
    };
    const error = (id, code, message) => send(id, { error: { code, message } });
    for await (const line of lines) {
      let request;
      try { request = JSON.parse(line); }
      catch { await error(null, -32700, 'Parse error.'); continue; }
      if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
          (Object.hasOwn(request, 'id') && request.id !== null &&
            typeof request.id !== 'string' && !Number.isInteger(request.id))) {
        await error(null, -32600, 'Invalid request.');
        continue;
      }
      // MCP notifications, including notifications/initialized, receive no response.
      if (!Object.hasOwn(request, 'id')) continue;
      const { id, method, params = {} } = request;
      if (!object(params)) {
        await error(id, -32602, 'Parameters must be an object.');
        continue;
      }
      let result;
      switch (method) {
        case 'initialize':
          if (typeof params.protocolVersion !== 'string') {
            await error(id, -32602, 'Supply a protocolVersion.');
            continue;
          }
          initialized = true;
          result = {
            protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'spar', version }, instructions: instructions(db, account.id)
          };
          break;
        case 'ping':
          result = {};
          break;
        case 'tools/list':
        case 'tools/call':
          if (!initialized) {
            await error(id, -32002, 'Initialize the server first.');
            continue;
          }
          result = method === 'tools/list'
            ? { tools: Array.from(tools(), ([name, { description, inputSchema }]) => ({ name, description, inputSchema })) }
            : callTool(tools(), params);
          break;
        default:
          await error(id, -32601, 'Method not found.');
          continue;
      }
      await send(id, { result });
    }
  } finally {
    for (const cancel of stops) cancel();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    db.close();
  }
}

module.exports = { runMcp, callTool, versions };
