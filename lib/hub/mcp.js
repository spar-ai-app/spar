'use strict';

const { createInterface } = require('node:readline');
const { parseArgs } = require('node:util');
const { version } = require('../../package.json');
const { openHub, openHubReadOnly, accountByLabel } = require('./store');
const { createTools } = require('./mcp-tools');
const { instructions, refuse: invalid } = require('./runs');
const { imageTool, imageToolName } = require('./image-tool');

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

// Recall supplies output options: results are redacted, wrapped in a quoted-data envelope, and noted
// before they are returned.
// before can refuse a call outright, and limit bounds the characters in one answer.
// A quick tunnel supplies a mask for errors that were not written for the caller.
function callTool(tools, params, output) {
  const masked = typeof output === 'string' ? output : undefined;
  const { redact, envelope, record, before, limit } = typeof output === 'string' ? {} : output ?? {};
  const tool = tools.get(params.name);
  const args = params.arguments === undefined ? {} : params.arguments;
  try {
    before?.();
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
    if (tool.richContent) return tool.generate(args).catch(error => ({
      isError: true, content: [{ type: 'text', text: boundText(String(error.message)) }],
    }));
    let result = tool.run(args);
    if (tool.directResult) return result;
    // Resume and file reads already bound their text.
    const replacer = ['spar_resume_context', 'spar_read_project_file'].includes(params.name) ? null : (_, value) => {
      if (typeof value === 'string') return boundText(redact ? redact(value) : value);
      return Array.isArray(value) ? value.slice(0, 100) : value;
    };
    const wrap = omitted => (envelope ? envelope(result, omitted) : result);
    let text = JSON.stringify(wrap(), replacer);
    if (limit && text.length > limit) {
      // Recall bounds one answer: keep the leading items that fit and say how many were left out.
      const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : [];
      let room = limit - 1024, keep = 0;
      for (const item of items) {
        room -= JSON.stringify(item, replacer).length + 1;
        if (room < 0) break;
        keep++;
      }
      if (!keep) throw new Error('That result is too large for one answer. Ask for something narrower.');
      const omitted = items.length - keep;
      result = Array.isArray(result) ? result.slice(0, keep) : { ...result, items: items.slice(0, keep) };
      text = JSON.stringify(wrap(omitted), replacer);
    }
    record?.({ tool: params.name, arguments: args, result, chars: text.length });
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    // With a mask, only an error written for the caller is shown. A database failure is masked too.
    const detail = masked !== undefined ? (err?.expose ? err.message : masked)
      : typeof err?.code === 'string' && err.code.startsWith('ERR_SQLITE') ? 'The local hub database could not complete the request.'
        : err?.message;
    const message = redact ? redact(String(detail)) : String(detail);
    try { record?.({ tool: params.name, arguments: args, error: message }); } catch { /* the refusal is returned either way */ }
    return { isError: true, content: [{ type: 'text', text: boundText(message) }] };
  }
}

async function runMcp(argv) {
  const { values } = parseArgs({ args: argv, options: {
    as: { type: 'string' }, recall: { type: 'string' }, hub: { type: 'string' }, log: { type: 'string' }, 'redact-file': { type: 'string' }
  } });
  const label = values.as ?? process.env.SPAR_ACCOUNT;
  if (!label?.trim()) throw new Error('Set the acting account with spar mcp --as <account-label> or SPAR_ACCOUNT.');
  // spar starts the recall server for a player during a match: one project, read tools only, and a
  // hub connection that cannot write. Nothing is created or upgraded on the way.
  const recall = values.recall !== undefined;
  if (!recall && (values.hub !== undefined || values.log !== undefined)) throw new Error('--hub and --log only apply to spar mcp --recall <project>.');
  if (!recall && values['redact-file'] !== undefined) throw new Error('--redact-file only applies to spar mcp --recall <project>.');
  if (recall && !values.recall.trim()) throw new Error('Name the project: spar mcp --recall <project> --as <account-label>.');
  const db = recall ? openHubReadOnly(values.hub) : openHub();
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
    const pinned = recall ? require('./recall').pinRecall(db, account, values.recall, values.log, values['redact-file']) : null;
    const tools = imageOptions => {
      if (pinned) return pinned.tools;
      const available = createTools(db, account, { connector: { stops } });
      available.set(imageToolName, imageTool(imageOptions));
      return available;
    };
    let runningImage;
    let clientName = 'local';
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    closeInput = () => lines.close();
    let initialized = false;
    const send = async (id, payload) => {
      const line = JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), ...payload }) + '\n';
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
      if (!Object.hasOwn(request, 'id')) {
        if (request.method === 'notifications/cancelled' && runningImage?.id === request.params?.requestId) runningImage?.cancel();
        continue;
      }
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
          const name = params.clientInfo?.name;
          if (typeof name === 'string' && /^[a-z0-9_-]{1,64}$/i.test(name)) clientName = name.toLowerCase();
          result = {
            protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'spar', version }, instructions: pinned?.instructions ?? instructions(db, account.id)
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
          if (method === 'tools/call' && params.name === imageToolName && !pinned) {
            if (runningImage) {
              result = { isError: true, content: [{ type: 'text', text: 'An image request is already running.' }] };
              break;
            }
            const controller = new AbortController();
            const cancel = () => controller.abort(new Error('Image generation interrupted.'));
            const token = params._meta?.progressToken;
            let step = 0;
            const progress = message => {
              if (typeof token !== 'string' && !Number.isSafeInteger(token)) return;
              void send(undefined, { method: 'notifications/progress', params: { progressToken: token, progress: ++step, message } })
                .catch(cancel);
            };
            stops.add(cancel);
            const done = Promise.resolve(callTool(tools({ origin: `connector/${clientName}`, signal: controller.signal, progress }), params))
              .then(result => send(id, { result })).catch(cancel).finally(() => {
                stops.delete(cancel);
                runningImage = undefined;
              });
            runningImage = { id, cancel, done };
            continue;
          }
          result = method === 'tools/list'
            ? { tools: Array.from(tools(), ([name, { description, inputSchema }]) =>
              ({ name, description, inputSchema, ...(pinned || name === imageToolName ? { annotations: { readOnlyHint: Boolean(pinned) } } : {}) })) }
            : callTool(tools(), params, pinned?.output);
          break;
        default:
          await error(id, -32601, 'Method not found.');
          continue;
      }
      await send(id, { result });
    }
    await runningImage?.done;
  } finally {
    for (const cancel of stops) cancel();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    db.close();
  }
}

module.exports = { runMcp, callTool, versions };
