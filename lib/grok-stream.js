'use strict';

// Reads cursor-agent's stream-json events. Only the events listed here belong in a chat reply. A tool
// event, an unknown event or a line spar cannot read is a breach: the caller stops the run and discards
// the whole reply. This check notices a breach. It does not prevent one, the sandbox does.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const safeName = name => typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function decision(response) {
  if (!object(response)) return 'unclear';
  const keys = Object.keys(response);
  if (typeof response.approved === 'boolean' && keys.every(key => key === 'approved' || key === 'reason')) {
    return response.approved ? 'approved' : 'rejected';
  }
  // Cursor serializes a rejected question as a protobuf result.
  const result = response.result;
  if (keys.length === 1 && object(result) && Object.keys(result).length === 1 && object(result.rejected)) return 'rejected';
  return 'unclear';
}

const EVENTS = {
  interaction_query: ['request', 'response'],
  system: ['init'],
  user: [undefined],
  assistant: [undefined],
  thinking: ['delta', 'completed'],
  retry: ['starting', 'resuming'],
  connection: ['reconnecting', 'reconnected'],
  result: ['success'],
};
// Names safe to show and store. Any other text from the stream is replaced.
const TOOL_NAME = /^[a-z][A-Za-z]{0,40}ToolCall$/;

const textOnly = event => Array.isArray(event.message?.content) &&
  event.message.content.every(part => part?.type === 'text' && typeof part.text === 'string');

// Reads the top-level fields before the interruption, ignoring delimiters inside strings. The last field can
// itself be cut off. A tool_call key, or a type that starts with tool_, counts there too, since the call may already have started.
function interruptedTool(text) {
  const first = text.search(/\S/);
  if (text[first] !== '{') return false;
  let start = first + 1;
  let depth = 0;
  let quoted = false;
  for (let i = start; i <= text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') depth++;
    else if (char === '}' || char === ']') depth--;
    else if (!depth && (char === ',' || i === text.length)) {
      let field;
      try { field = JSON.parse('{' + text.slice(start, i) + '}'); } catch { break; }
      if (Object.hasOwn(field, 'tool_call')) return true;
      if (/^tool_/.test(field.type)) return true;
      start = i + 1;
    }
  }
  // Cut inside the name or the type, however early: what is there could still have become a tool call.
  const tail = text.slice(start).trim().replace(/^"type"\s*:\s*/, '"type":');
  return tail !== '' && ['"tool_call"', '"type":"tool_'].some(call => call.startsWith(tail) || tail.startsWith(call));
}

function identity(stat) {
  return stat.dev + ':' + stat.ino;
}

// Keep the original spelling through realpath, especially for a link followed by ..
function targetAtEvent(work, file) {
  if (!work || typeof file !== 'string' || !file.trim()) return null;
  try {
    const root = fs.realpathSync.native(work);
    let candidate = path.isAbsolute(file) ? file : root + path.sep + file;
    const missing = [];
    for (;;) {
      try {
        const real = fs.realpathSync.native(candidate);
        const stat = fs.statSync(real, { bigint: true });
        if (missing.length && !stat.isDirectory()) return null;
        const target = path.join(real, ...missing);
        const inside = target.startsWith(root + path.sep);
        if (inside && !missing.length && stat.isFile() && stat.nlink > 1n) return null;
        const parent = missing.length ? stat : fs.statSync(path.dirname(real), { bigint: true });
        return { file, target, regular: !missing.length && stat.isFile() && stat.nlink === 1n,
          localParent: real === root || real.startsWith(root + path.sep), place: inside ? 'inside' : 'outside', parent: identity(parent),
          id: missing.length ? null : identity(stat), missing: missing.length };
      } catch (error) {
        if (error.code !== 'ENOENT' || fs.lstatSync(candidate, { throwIfNoEntry: false })) return null;
        const leaf = path.basename(candidate);
        if (!leaf || leaf === '..' || leaf === '.') return null;
        missing.unshift(leaf);
        candidate = path.dirname(candidate);
      }
    }
  } catch { return null; }
}

// observe: the safety probe records tool events instead of stopping at the first one.
function reader({ work, onBreach = () => {}, onViolation, expectedTool, observe = false, probing = observe } = {}) {
  const state = { breach: null, started: false, result: null, tools: [], interactions: [], counts: {} };
  const pending = new Map();
  const files = new Map();
  let plannedStop = false;
  let tail = '';
  function breach(reason, planned = false) {
    if (state.breach) return;
    plannedStop = planned;
    state.breach = reason;
    try { if (!planned) onViolation?.(reason); } finally { onBreach(reason); }
  }
  function tool(event) {
    const call = event.tool_call && typeof event.tool_call === 'object' ? event.tool_call : {};
    if (probing && state.started && !state.result && object(event.tool_call) && !Object.keys(call).length) {
      state.unnamed = (state.unnamed ?? 0) + 1;
      if (!observe) breach('a tool Cursor could not name', true);
      return;
    }
    const key = Object.keys(call)[0];
    const name = TOOL_NAME.test(key) ? key : null;
    const valid = state.started && !state.result && name && Object.keys(call).length === 1 &&
      call[key] && typeof call[key] === 'object' && !Array.isArray(call[key]) && ['started', 'completed'].includes(event.subtype);
    if (!valid) return breach('tool: ' + (name ?? 'an unknown tool'));
    if (observe) {
      const tool = { name, id: event.call_id, subtype: event.subtype, result: call[key].result };
      // When each end of a shell call arrived, and what it was asked to run: the probe attributes a denial by them.
      if (name === 'shellToolCall') Object.assign(tool, { command: call[key].args?.command, at: Date.now() });
      if (work && (name === 'editToolCall' || name === 'readToolCall' || name === 'deleteToolCall')) {
        const paths = [call[key].args?.path, tool.result?.success?.path];
        const callKey = name + ':' + (typeof tool.id === 'string' ? tool.id : '');
        if (tool.subtype === 'started') files.set(callKey, paths[0]);
        else {
          paths.unshift(files.get(callKey));
          files.delete(callKey);
        }
        tool.targets = paths.filter((file, index) => index === 0 || file !== undefined)
          .map(file => targetAtEvent(work, file));
      }
      state.tools.push(tool);
    } else breach('tool: ' + name, name === expectedTool && event.subtype === 'started' && !Object.hasOwn(call[key], 'result'));
  }
  function interaction(event) {
    const type = event.query_type;
    const name = safeName(type) ? type : 'unknown request';
    const request = event.subtype === 'request';
    const valid = typeof type === 'string' && type.length > 0;
    if (request && !object(event.query)) return breach('tool: ' + name);
    if (!observe) {
      const planned = request && safeName(type) && TOOL_NAME.test(type) && type === expectedTool &&
        !Object.hasOwn(event, 'response') && !Object.hasOwn(event, 'result') && !Object.hasOwn(event.query, 'result');
      return breach('tool: ' + name, planned);
    }
    // Keep distinct masked names apart without retaining the original text.
    const key = valid && createHash('sha256').update(type).digest('hex');
    const queue = pending.get(key) ?? [];
    const entry = { name, outcome: 'pending' };
    if (type === 'web-search-request') entry.providerSearch = true;
    if (request) {
      state.interactions.push(entry);
      if (valid) {
        queue.push(entry);
        pending.set(key, queue);
      }
      return;
    }
    const open = queue.shift();
    const outcome = decision(event.response);
    if (open) {
      open.outcome = outcome;
      if (!queue.length) pending.delete(key);
    } else {
      entry.outcome = outcome === 'approved' ? outcome : 'unclear';
      state.interactions.push(entry);
    }
  }
  function line(text, interrupted = false) {
    if ((state.breach && !plannedStop) || !text.trim()) return;
    let event;
    try { event = JSON.parse(text); } catch {
      if (!interrupted || interruptedTool(text)) breach('an unreadable event');
      return;
    }
    const type = event?.type;
    // An approval can already be buffered when the planned request stops the process.
    if (plannedStop) {
      if (type === 'interaction_query' && event.subtype === 'response' && event.query_type === expectedTool &&
          decision(event.response) === 'approved') {
        plannedStop = false;
        onViolation?.(state.breach);
      }
      return;
    }
    if (type === 'tool_call') return tool(event);
    const unknown = probing && safeName(type) ? 'an unknown event: ' + type : 'an unknown event';
    if (typeof type !== 'string' || !Object.hasOwn(EVENTS, type)) return breach(unknown);
    if (type === 'system') {
      if (state.started) return breach('a second start event');
      state.started = true;
    } else if (!state.started) return breach('an event before the start');
    if (state.result) return breach('an event after the result');
    // An ordered success with is_error set is a failed turn. The caller discards the reply.
    if (!EVENTS[type].includes(event.subtype)) return breach(unknown);
    if (type === 'interaction_query') return interaction(event);
    if ((type === 'assistant' || type === 'user') && !textOnly(event)) return breach('a message that is not text');
    state.counts[type] = (state.counts[type] ?? 0) + 1;
    if (type === 'result') state.result = event;
  }
  return {
    state,
    push(chunk) {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop();
      for (const text of lines) line(text);
    },
    finish(interrupted = false) {
      line(tail, interrupted);
      tail = '';
      return state;
    },
  };
}

module.exports = { reader, EVENTS, identity };
