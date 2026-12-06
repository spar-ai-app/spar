'use strict';

// Reads Gemini CLI chats through `agy acp` (JSON-RPC, one object per line) and prints one JSON result.
// capture-gemini.js runs this file with spawnSync so the hub capture stays synchronous. Input on stdin:
// { launch: { command, prefix }, known: { [sessionId]: updatedAt }, callMs, overallMs }.
// Only initialize, session/list and session/load are sent. session/load replays history without
// running the model; nothing that could start a turn is ever sent.

const os = require('node:os');
const { spawn } = require('node:child_process');
const { spawnPlan, killTree } = require('../run');

const signedOut = /auth|sign.?in|log.?in|credential|unauthori[sz]ed/i;
const kinds = { user_message_chunk: 'user', agent_message_chunk: 'assistant' };

function readInput() {
  const chunks = [];
  return new Promise((resolve, reject) => {
    process.stdin.on('data', chunk => chunks.push(chunk));
    process.stdin.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
    });
  });
}

// Joins replayed chunks: consecutive text chunks of one role make one message. Thoughts, tool calls and
// command lists are skipped; a skipped update between two chunks of one role keeps them in one message
// separated by a blank line.
function joinUpdates(updates) {
  const messages = [];
  let current = null, gap = false;
  for (const update of updates) {
    const role = kinds[update?.sessionUpdate];
    if (!role) { if (current) gap = true; continue; }
    const text = update.content?.type === 'text' && typeof update.content.text === 'string' ? update.content.text : '';
    if (!text) continue;
    if (current?.role === role) current.text += (gap ? '\n\n' : '') + text;
    else messages.push(current = { role, text });
    gap = false;
  }
  return messages;
}

async function main() {
  const { launch, known = {}, callMs = 30000, overallMs = 120000 } = await readInput();
  const result = { status: 'completed', sessions: [], problems: [] };
  const plan = spawnPlan(launch, ['acp'], { cwd: os.homedir(), env: process.env });
  const child = spawn(plan.command, plan.args, { ...plan.options, stdio: ['pipe', 'pipe', 'ignore'] });
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    try { child.stdin.end(); } catch { /* closed */ }
    killTree(child);
    process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0));
  };
  const stop = (status, reason) => { Object.assign(result, { status, reason }); finish(); };
  const overall = setTimeout(() => {
    result.problems.push({ code: 'timeout', message: `agy acp did not finish within ${overallMs} ms.` });
    stop(result.sessions.length ? 'partial' : 'failed', 'agy acp timed out.');
  }, overallMs);
  overall.unref?.();

  const pending = new Map();
  let nextId = 1, buffer = '', notifications = null;
  child.on('error', error => stop('skipped', error.code === 'ENOENT' ? 'agy is not installed.' : `agy could not start: ${error.message}`));
  child.on('close', () => {
    for (const { reject } of pending.values()) reject(Object.assign(new Error('agy acp exited.'), { exited: true }));
    pending.clear();
  });
  child.stdin.on('error', () => { /* exited early */ });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', data => {
    buffer += data;
    for (let newline; (newline = buffer.indexOf('\n')) !== -1;) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (!message || typeof message !== 'object') continue;
      if (message.method && message.id !== undefined) {
        // A request from the agent (permission, file access): refuse it.
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Not supported.' } }) + '\n');
      } else if (message.method === 'session/update') {
        notifications?.push(message.params?.update);
      } else if (pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(Object.assign(new Error(String(message.error.message ?? 'agy acp error')), { rpc: message.error }));
        else resolve(message.result ?? {});
      }
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Object.assign(new Error(`${method} timed out after ${callMs} ms.`), { timedOut: true }));
    }, callMs);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    let init;
    try { init = await call('initialize', { protocolVersion: 1, clientCapabilities: {} }); }
    catch (error) {
      if (error.timedOut || error.exited) return stop('skipped', 'agy acp did not answer initialize (agy too old or not working).');
      return stop('skipped', signedOut.test(error.message) ? 'agy is signed out.' : `agy acp refused initialize: ${error.message}`);
    }
    const caps = init?.agentCapabilities;
    if (caps?.loadSession !== true) return stop('skipped', 'agy is too old: its ACP server cannot load sessions.');
    const sessions = [];
    try {
      let cursor;
      for (let page = 0; page < 1000; page++) {
        const listed = await call('session/list', cursor ? { cursor } : {});
        if (Array.isArray(listed?.sessions)) sessions.push(...listed.sessions);
        cursor = typeof listed?.nextCursor === 'string' && listed.nextCursor ? listed.nextCursor : null;
        if (!cursor) break;
      }
    } catch (error) {
      if (!error.timedOut && !error.exited && signedOut.test(error.message)) return stop('skipped', 'agy is signed out.');
      result.problems.push({ code: error.timedOut ? 'timeout' : 'list_failed', message: error.message });
      return stop('failed', `agy acp could not list sessions: ${error.message}`);
    }
    for (const session of sessions) {
      const { sessionId, cwd, title, updatedAt } = session ?? {};
      if (typeof sessionId !== 'string' || !sessionId) continue;
      const time = Date.parse(updatedAt);
      const seen = Date.parse(known[sessionId]);
      if (Number.isFinite(seen) && Number.isFinite(time) && time <= seen) continue;
      notifications = [];
      try {
        await call('session/load', { sessionId, cwd, mcpServers: [] });
      } catch (error) {
        notifications = null;
        result.problems.push({ code: error.timedOut ? 'timeout' : 'load_failed', session: sessionId, message: error.message });
        // A stuck or exited server cannot answer later loads.
        if (error.timedOut || error.exited) return stop('partial', error.message);
        continue;
      }
      const messages = joinUpdates(notifications);
      notifications = null;
      result.sessions.push({ sessionId, cwd: typeof cwd === 'string' ? cwd : null,
        title: typeof title === 'string' ? title : null, updatedAt: typeof updatedAt === 'string' ? updatedAt : null, messages });
    }
    if (result.problems.length) result.status = 'partial';
    finish();
  } catch (error) {
    stop('failed', error.message);
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stdout.write(JSON.stringify({ status: 'failed', reason: error.message, sessions: [], problems: [] }) + '\n',
      () => process.exit(0));
  });
}

module.exports = { joinUpdates };
