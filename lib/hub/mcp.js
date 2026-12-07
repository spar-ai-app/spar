'use strict';

const { parseArgs } = require('node:util');
const { version } = require('../../package.json');
const { openHub, openHubReadOnly, accountByLabel } = require('./store');
const { createTools } = require('./mcp-tools');
const { instructions, refuse: invalid, localAccount, runTools } = require('./runs');
const { imageTool, imageToolName } = require('./image-tool');
const { readLines } = require('./lines');
const { runAccessName } = require('./run-access');

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// The hub open waits 250 ms for each write it makes (upgrade, recovery). While another process holds
// the write lock (a sync, for example), the whole open is retried with backoff for up to total ms, as
// a run start is, and the last busy error is thrown after that.
async function openWhenFree(open, total = 5000) {
  const end = Date.now() + total;
  for (let backoff = 100; ; backoff = Math.min(backoff * 2, 1000)) {
    try { return open(); }
    catch (error) {
      if (((error.errcode & 255) !== 5 && error.code !== 'SQLITE_BUSY') || Date.now() >= end) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(backoff, Math.max(0, end - Date.now()))));
    }
  }
}
// Only run tool calls are answered in the background over stdio. Images have their own path.
const backgrounded = (name, result) => runTools.has(name) && typeof result?.then === 'function';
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
  const complete = result => {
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
  };
  const failure = err => {
    // With a mask, only an error written for the caller is shown. A database failure is masked too.
    const detail = masked !== undefined ? (err?.expose ? err.message : masked)
      : typeof err?.code === 'string' && err.code.startsWith('ERR_SQLITE') ? 'The local hub database could not complete the request.'
        : err?.message;
    const message = redact ? redact(String(detail)) : String(detail);
    try { record?.({ tool: params.name, arguments: args, error: message }); } catch { /* the refusal is returned either way */ }
    return { isError: true, content: [{ type: 'text', text: boundText(message) }] };
  };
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
    const result = tool.run(args);
    if (tool.directResult) return result;
    return typeof result?.then === 'function' ? Promise.resolve(result).then(complete).catch(failure) : complete(result);
  } catch (error) {
    return failure(error);
  }
}

async function runMcp(argv, { runAccessPrompt } = {}) {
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
  const db = recall ? openHubReadOnly(values.hub) : await openWhenFree(() => openHub(undefined, { busyTimeout: 250 }));
  const stops = new Set();
  // Aborted when the chat app closes its end, so an open run access prompt is closed and an Allow
  // that arrives later grants nothing.
  const hangup = new AbortController();
  let closeInput;
  const stop = () => {
    for (const cancel of stops) cancel();
    closeInput?.();
    process.stdin.pause();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // Under the front process (lib/hub/mcp-front.js) the worker talks to it over an IPC channel.
  // retire: the front sends no more requests, so finish the runs this process owns, then exit.
  // stop: end like a closed connection does. runs: report how many runs this process owns, so
  // the front never swaps a worker that has one. A lost channel means the front died: cancel the
  // runs like a stop, and exit soon even if something hangs.
  const front = process.env.SPAR_MCP_WORKER === '1' && typeof process.send === 'function' ? process : null;
  // Not passed on to the players a run starts: a spar mcp started from one is a front again.
  delete process.env.SPAR_MCP_WORKER;
  let retiring = false;
  let finished = false;
  const onMessage = message => {
    if (message?.type === 'retire') {
      retiring = true;
      front.send({ type: 'retiring' }, () => {});
    } else if (message?.type === 'stop') {
      retiring = false;
      stop();
    } else if (message?.type === 'runs') {
      front.send({ type: 'runs', count: stops.size }, () => {});
    }
  };
  const onDisconnect = () => {
    if (finished) return;
    retiring = false;
    stop();
    setTimeout(() => process.exit(1), 3000).unref();
  };
  try {
    const account = accountByLabel(db, label);
    // Built for each request, so a grant the owner adds or removes shows up without a restart.
    const pinned = recall ? require('./recall').pinRecall(db, account, values.recall, values.log, values['redact-file']) : null;
    const tools = imageOptions => {
      if (pinned) return pinned.tools;
      // The only caller that passes local: true. Every other caller is treated as remote.
      const available = createTools(db, account, { local: true, connector: { stops, runAccessPrompt, hangup: hangup.signal },
        runAccess: 'local' });
      // Images from a local account's chat carry no project, so they are filed under Chats when saved,
      // also when runs everywhere is off (an image is not a run). A remote account used over stdio
      // cannot read Chats, so its images are filed as before, by folder or as unfiled.
      available.set(imageToolName, imageTool({ ...imageOptions, chats: localAccount(db, account.id) }));
      return available;
    };
    if (front) {
      front.on('message', onMessage);
      front.on('disconnect', onDisconnect);
      front.send({ type: 'ready', version }, () => {});
    }
    let runningImage;
    const asking = new Set();
    const waiting = new Set();
    let clientName = 'local';
    const lines = readLines(process.stdin);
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
            // spar mcp always has the run tools; a pinned recall server has its own instructions.
            serverInfo: { name: 'spar', version }, instructions: pinned?.instructions ?? instructions(db, account.id, true, tools().has('spar_run'))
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
          // The owner has up to a minute to answer the prompt. Other requests are answered meanwhile.
          if (method === 'tools/call' && params.name === runAccessName && !pinned) {
            const done = Promise.resolve(callTool(tools(), params)).then(result => send(id, { result }))
              .catch(() => send(id, { result: { isError: true, content: [{ type: 'text', text: 'The run access request failed.' }] } }))
              .catch(() => { /* the chat app is gone */ })
              .finally(() => asking.delete(done));
            asking.add(done);
            continue;
          }
          result = method === 'tools/list'
            ? { tools: Array.from(tools(), ([name, { description, inputSchema }]) =>
              ({ name, description, inputSchema, ...(pinned || name === imageToolName ? { annotations: { readOnlyHint: Boolean(pinned) } } : {}) })) }
            : callTool(tools(), params, pinned?.output);
          if (backgrounded(params.name, result)) {
            // A run tool can wait up to 50 seconds, so it answers when ready and other requests go on.
            // callTool turns a failed run into an error result, so only a broken pipe ends up in catch.
            const done = result.then(result => send(id, { result }),
              () => send(id, { result: { isError: true, content: [{ type: 'text', text: 'The run request failed.' }] } }))
              .catch(() => { /* the chat app is gone */ }).finally(() => waiting.delete(done));
            waiting.add(done);
            continue;
          }
          // Any other promise (none today) is awaited in line, as before run waits existed.
          if (typeof result?.then === 'function') result = await result;
          break;
        default:
          await error(id, -32601, 'Method not found.');
          continue;
      }
      await send(id, { result });
    }
    // The chat app closed its end: close any open run access prompt before waiting for it.
    hangup.abort();
    // Waiting spar_get_run calls stop on the hangup above and answer at once.
    await Promise.all(waiting);
    await runningImage?.done;
    await Promise.all(asking);
    // A retired worker lets its runs and checks end on their own. A stop from the front cancels them.
    while (retiring && stops.size) await new Promise(resolve => setTimeout(resolve, 200));
  } finally {
    for (const cancel of stops) cancel();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    db.close();
    if (front) {
      finished = true;
      front.off('message', onMessage);
      front.off('disconnect', onDisconnect);
      if (front.connected) front.disconnect();
    }
  }
}

module.exports = { runMcp, callTool, versions, backgrounded, openWhenFree };
