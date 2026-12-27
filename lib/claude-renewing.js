'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { privateJson } = require('./private-json');

const PATTERN = /another Claude Code process is refreshing it|exited mid-refresh/i;
const DEFAULT_WAIT_MS = 65000;
const DEFAULT_MIN_LEFT_MS = 60000;
const DEFAULT_MAX_WAIT_MS = 125000;
const DEFAULT_LOOK_MS = 5000;
const TEST_LOOK_MS = 50;
const STEP_MS = 3000;
const JITTER_MS = 20000;
const SEEN_FRESH_MS = 5 * 60 * 1000;
const LOCK_FRESH_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TOO_FAR = Symbol('too_far');

const listText = 'renewing its sign-in, try again in about a minute';

function said(text) {
  return typeof text === 'string' && PATTERN.test(text);
}

function dirOf(agent) {
  return (agent && agent.configDir) || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function who(agent) {
  return !agent || agent.id === 'claude' ? 'Claude' : agent.id;
}

function waitText(agent) {
  return `${who(agent)} is renewing its sign-in. spar asks again in about a minute.`;
}

function failure({ begun = false, sure = false } = {}) {
  const error = new Error();
  error.renewing = true;
  error.again = Boolean(sure && !begun);
  error.begun = Boolean(begun);
  error.runFailure = 'sign_in_renewing';
  return error;
}

function allowance() {
  return { used: false };
}

function explain(error, { agent, model, connector = false, second = false } = {}) {
  const name = who(agent);
  let message;
  if (error.begun) {
    message = `${name}'s sign-in renewal interrupted ${model ? 'this check' : 'this turn'}. spar did not ask again.`;
  } else {
    const what = model ? `so model ${model} was not checked` : 'so this turn did not start';
    if (second) {
      const login = !agent || agent.id === 'claude' ? 'claude auth login' : agent.login;
      const signIn = connector || !login ? 'sign in again on that computer' : `sign in again: ${login}`;
      message = `${name} is still renewing its sign-in, ${what}. Try again in a few minutes. If it stays, close other Claude Code programs or ${signIn}.`;
    } else {
      message = `${name} is renewing its sign-in, ${what}. Try again in a few minutes.`;
    }
  }
  error.message = message;
  if (!error.runFailure) error.runFailure = 'sign_in_renewing';
  if (model) error.modelRefusal = message;
  return error;
}

function timing() {
  if (process.env.SPAR_TEST_DISABLE_AUTO_PROBE === '1' && process.env.SPAR_TEST_CLAUDE_RENEWAL_MS) {
    const value = Number(process.env.SPAR_TEST_CLAUDE_RENEWAL_MS);
    if (Number.isFinite(value) && value > 0) {
      return {
        waitMs: value,
        minLeftMs: value * 0.9,
        maxWaitMs: value * 2 + JITTER_MS,
        lookMs: TEST_LOOK_MS,
      };
    }
  }
  return {
    waitMs: DEFAULT_WAIT_MS,
    minLeftMs: DEFAULT_MIN_LEFT_MS,
    maxWaitMs: DEFAULT_MAX_WAIT_MS,
    lookMs: DEFAULT_LOOK_MS,
  };
}

const maxWait = () => timing().maxWaitMs;
function note() {
  return privateJson(os.homedir(), 'claude-renewing');
}

function keyOf(agent) {
  return crypto.createHash('sha256').update(path.resolve(dirOf(agent))).digest('hex').slice(0, 16);
}

function prune(data, now) {
  const cutoff = now - DAY_MS;
  for (const key of Object.keys(data)) {
    const entry = data[key];
    if (!entry || typeof entry !== 'object') {
      delete data[key];
      continue;
    }
    const seen = typeof entry.seen === 'number' ? entry.seen : 0;
    const next = typeof entry.next === 'number' ? entry.next : 0;
    if (Math.max(seen, next) < cutoff) delete data[key];
  }
}

function hasDeadline(deadlineAt) {
  return typeof deadlineAt === 'number' && Number.isFinite(deadlineAt);
}

function markSeen(agent) {
  try {
    const key = keyOf(agent);
    note().update((data) => {
      const now = Date.now();
      prune(data, now);
      const entry = data[key] && typeof data[key] === 'object' ? data[key] : {};
      data[key] = { ...entry, seen: now };
    });
  } catch {
    // Best effort only.
  }
}

function clear(agent) {
  try {
    const store = note();
    const key = keyOf(agent);
    const current = store.read();
    const entry = current[key];
    if (!entry || typeof entry !== 'object' || entry.seen == null) return;
    store.update((data) => {
      const now = Date.now();
      prune(data, now);
      const item = data[key];
      if (!item || typeof item !== 'object') return;
      const rest = { ...item };
      delete rest.seen;
      if (!(typeof rest.next === 'number' && rest.next > now)) delete rest.next;
      if (Object.keys(rest).length) data[key] = rest;
      else delete data[key];
    });
  } catch {
    // Best effort only.
  }
}

function reserve(agent, { deadlineAt, markSeen: writeSeen = false, requireWaiting = false } = {}) {
  const t = timing();
  const key = keyOf(agent);
  const NOT_WAITING = {};
  try {
    return note().update((data) => {
      const now = Date.now();
      const entry = data[key] && typeof data[key] === 'object' ? data[key] : {};
      const currentNext = typeof entry.next === 'number' ? entry.next : 0;
      if (requireWaiting && !(currentNext > now)) throw NOT_WAITING;
      const second = Math.max(now + t.waitMs, currentNext + STEP_MS);
      const blocked = second > now + t.maxWaitMs || (hasDeadline(deadlineAt) && deadlineAt - second < t.minLeftMs);
      if (blocked) {
        if (!writeSeen) throw TOO_FAR;
        prune(data, now);
        data[key] = { ...entry, seen: now };
        return null;
      }
      prune(data, now);
      data[key] = writeSeen ? { ...entry, seen: now, next: second } : { ...entry, next: second };
      return second;
    });
  } catch (error) {
    if (error === NOT_WAITING) return 0;
    if (error === TOO_FAR) return null;
    return Date.now() + t.waitMs + Math.random() * JITTER_MS;
  }
}

function checkSignal(signal) {
  if (!signal) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  else if (signal.aborted) throw signal.reason;
}

function waitUntil(until, { signal, tick, lookMs }) {
  if (signal && signal.aborted) return Promise.reject(signal.reason);
  const remaining = until - Date.now();
  if (remaining <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer;
    function cleanup() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    function onAbort() {
      cleanup();
      reject(signal.reason);
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    function step() {
      timer = undefined;
      if (signal && signal.aborted) {
        cleanup();
        reject(signal.reason);
        return;
      }
      try {
        if (tick) tick();
      } catch (error) {
        cleanup();
        reject(error);
        return;
      }
      const left = until - Date.now();
      if (left <= 0) {
        cleanup();
        resolve();
        return;
      }
      timer = setTimeout(step, Math.min(lookMs, left));
    }
    timer = setTimeout(step, Math.min(lookMs, remaining));
  });
}

async function twice(agent, options, call) {
  const {
    allowance: allowOption,
    signal,
    deadlineAt,
    say,
    tick,
    beforeAgain,
    model,
    connector = false,
    subscription = true,
    keepSeen = false,
  } = options || {};
  const allow = allowOption || { used: false };
  try {
    const result = await call();
    if (!keepSeen) clear(agent);
    return result;
  } catch (error) {
    if (!error || !error.renewing) throw error;
    const alreadyUsed = Boolean(allow.used);
    if (!error.again || !subscription || alreadyUsed) {
      markSeen(agent);
      throw explain(error, { agent, model, connector, second: alreadyUsed });
    }
    if (signal && signal.aborted) {
      markSeen(agent);
      checkSignal(signal);
    }
    const t = timing();
    const second = reserve(agent, { deadlineAt, markSeen: true });
    if (second === null || (hasDeadline(deadlineAt) && deadlineAt - second < t.minLeftMs)) {
      throw explain(error, { agent, model, connector, second: false });
    }
    allow.used = true;
    if (say) say(waitText(agent));
    await waitUntil(second, { signal, tick, lookMs: t.lookMs });
    if (beforeAgain) await beforeAgain();
    checkSignal(signal);
    try {
      const result = await call();
      if (!keepSeen) clear(agent);
      return result;
    } catch (error2) {
      if (!error2 || !error2.renewing) throw error2;
      markSeen(agent);
      throw explain(error2, { agent, model, connector, second: true });
    }
  }
}

async function queue(agent, options) {
  const { signal, say, tick, noWait = false } = options || {};
  let waiting = false;
  try {
    const data = note().read();
    const entry = data[keyOf(agent)];
    waiting = Boolean(entry && typeof entry.next === 'number' && entry.next > Date.now());
  } catch {
    if (state(agent).renewing) {
      if (noWait) throw Object.assign(explain(failure(), { agent }), { deferred: true });
      checkSignal(signal);
      if (say) say(waitText(agent));
      await waitUntil(Date.now() + timing().waitMs + Math.random() * JITTER_MS, { signal, tick, lookMs: timing().lookMs });
    }
    return;
  }
  if (!waiting) return;
  if (noWait) throw Object.assign(explain(failure(), { agent }), { deferred: true });
  checkSignal(signal);
  const second = reserve(agent, { requireWaiting: true });
  if (second === 0) return;
  if (second === null) throw explain(failure(), { agent });
  if (say) say(waitText(agent));
  await waitUntil(second, { signal, tick, lookMs: timing().lookMs });
}

function state(agent, readNote = true) {
  const now = Date.now();
  let seen = 0;
  let next = 0;
  if (readNote) try {
    const data = note().read();
    const entry = data[keyOf(agent)];
    if (entry && typeof entry === 'object') {
      if (typeof entry.seen === 'number') seen = entry.seen;
      if (typeof entry.next === 'number') next = entry.next;
    }
  } catch {
    // Never throws, never writes.
  }
  let lockFresh = false;
  try {
    const stat = fs.lstatSync(path.join(dirOf(agent), '.oauth_refresh.lock'));
    if (stat.isDirectory()) lockFresh = now - stat.mtimeMs < LOCK_FRESH_MS;
  } catch {
    // Never throws, never writes.
  }
  return {
    renewing: (seen > 0 && now - seen < SEEN_FRESH_MS) || lockFresh,
    waiting: next > now,
  };
}

module.exports = {
  said,
  dirOf,
  who,
  failure,
  allowance,
  twice,
  queue,
  state,
  listText,
  waitText,
  explain,
  reserve,
  markSeen,
  maxWait,
};
