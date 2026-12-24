'use strict';

// What the two fronts share (spar mcp in lib/hub/mcp-front.js, spar remote start in lib/remote/front.js):
// how long a new worker gets, how one that did not start is tried again, what of its output is kept and
// said, and how it reports upgrade work. Both load this when they start, never later.

const fs = require('node:fs');
const os = require('node:os');
const matches = require('./matches');
const { clean } = require('../clean');

// A number of milliseconds from the environment. Anything else uses the default.
function envMs(name, fallback, min = 0) {
  const raw = process.env[name];
  const value = Number(raw);
  return typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(value) && value >= min ? value : fallback;
}

// The MCP protocol versions spar speaks, newest first, and the one answered to a client that asks.
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const negotiate = asked => versions.includes(asked) ? asked : versions[0];

// What a server answers to a message it refuses before looking further, or undefined: not JSON (undefined
// message), not a JSON-RPC request or notification, or unusable params. The server and the front both use it.
function refusal(message) {
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const answer = (id, code, text) => ({ id, error: { code, message: text } });
  if (message === undefined) return answer(null, -32700, 'Parse error.');
  if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      (Object.hasOwn(message, 'id') && message.id !== null && typeof message.id !== 'string' && !Number.isInteger(message.id))) {
    return answer(null, -32600, 'Invalid request.');
  }
  if (!Object.hasOwn(message, 'id')) return;
  const { id, method, params = {} } = message;
  if (!object(params)) return answer(id, -32602, 'Parameters must be an object.');
  if (method === 'initialize' && typeof params.protocolVersion !== 'string') return answer(id, -32602, 'Supply a protocolVersion.');
}

const defaultStartTimeout = 10_000;
// A worker that said it is upgrading its data is blocked until that is done.
const defaultUpgradeTimeout = 30 * 60 * 1000;
// A new version that did not start is tried again after this long, then twice as long each time.
const firstRetry = 30_000;
const longestRetry = 15 * 60 * 1000;
const healthyAfter = 10 * 60 * 1000;

// The install that last did not start, and when it may be tried again.
function retryRecord(clock) {
  let failed; // { stamp, tries, nextAt, since, healedAt }
  return {
    // Records a try that did not start. True for the first of a row, the one that is logged. A worker
    // stopped during upgrade work (overran) is not tried again: that would cut the same upgrade short again.
    note(stamp, worker) {
      // After it ran well for a while, a new failure of the same files starts over.
      const again = failed?.stamp === stamp && !(clock() - failed.healedAt > healthyAfter);
      const tries = again ? failed.tries + 1 : 1;
      const nextAt = worker?.overran ? Infinity : clock() + Math.min(firstRetry * 2 ** (tries - 1), longestRetry);
      failed = { stamp, tries, nextAt, since: again ? failed.since : worker?.startedAt ?? Date.now() };
      return tries === 1;
    },
    held: stamp => failed?.stamp === stamp && clock() < failed.nextAt,
    // True when this install was stopped during upgrade work, and so is not started again.
    never: stamp => failed?.stamp === stamp && failed.nextAt === Infinity,
    stamp: () => failed?.stamp,
    since: stamp => failed?.stamp === stamp ? failed.since : undefined,
    // A later try of this install started. The tries stay counted, so a worker that crashes again and
    // again is started ever more rarely.
    healed(stamp) {
      if (failed?.stamp === stamp) failed.healedAt = clock();
      else failed = undefined;
    },
    clear() { failed = undefined; }
  };
}

// The same with one record for each install, so that a failure of one never removes or shortens the
// record of another. A start of an install that never failed clears them all.
function retryRecords(clock) {
  const records = new Map();
  return {
    note(stamp, worker) {
      if (!records.has(stamp)) records.set(stamp, retryRecord(clock));
      return records.get(stamp).note(stamp, worker);
    },
    held: stamp => Boolean(records.get(stamp)?.held(stamp)),
    never: stamp => Boolean(records.get(stamp)?.never(stamp)),
    tried: stamp => records.has(stamp),
    since: stamp => records.get(stamp)?.since(stamp),
    healed(stamp) { records.has(stamp) ? records.get(stamp).healed(stamp) : records.clear(); },
    clear: () => records.clear()
  };
}

// The time a starting worker has. Each piece of upgrade work it reports gets upgradeTimeout, counted from
// the first report of it, and the end of one gets an ordinary startTimeout again. expired(overran) is called once, when the time is up.
function startDeadline(startTimeout, upgradeTimeout, expired) {
  let timer;
  let over = false;
  let upgrading = false;
  const arm = busy => {
    if (over || (busy && upgrading)) return;
    upgrading = busy;
    clearTimeout(timer);
    timer = setTimeout(() => { over = true; expired(busy); }, busy ? upgradeTimeout : startTimeout);
  };
  arm(false);
  return { report: arm, stop() { over = true; clearTimeout(timer); } };
}

// The front's end of the pipe on which a worker says when a piece of upgrade work starts and ends.
// preview: the tools and instructions it sends before it opens its data, one JSON object on a line.
function readUpgrades(pipe, report, preview) {
  let unread = '';
  pipe?.setEncoding('utf8').on('data', chunk => {
    const lines = (unread + chunk).split('\n');
    unread = lines.pop();
    for (const line of lines) {
      if (line === 'upgrading' || line === 'upgraded') report(line === 'upgrading');
      else if (line.startsWith('{')) try { preview?.(JSON.parse(line)); } catch { /* cut off */ }
    }
  }).on('error', () => { /* it closes with the worker */ });
}

// The worker's end, file descriptor 4. A long line may take several writes. While the front does not read,
// a line is given up after wait ms: at once by default, as the remote side always did.
function tellFront(line, wait = 0) {
  const bytes = Buffer.from(line + '\n');
  const end = Date.now() + wait;
  for (let at = 0; at < bytes.length;) {
    try { at += fs.writeSync(4, bytes, at); }
    catch (error) {
      if (error.code !== 'EAGAIN' || Date.now() >= end) return; // or the front is gone
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

// process.send may leave a message waiting until the process is free
// again, and an upgrade keeps it busy; writeSync on a plain pipe is out before it returns. Only for a
// worker whose front said it gave such a pipe.
const upgradeTeller = wait => busy => tellFront(busy ? 'upgrading' : 'upgraded', wait);

const unreadable = 'no readable diagnosis';

// What a candidate said, made safe for the log: no secret, the home folder shortened, no control signs.
function safeText(value) {
  let text = clean(String(value));
  const home = os.homedir();
  // A real path and a path inside JSON are spellings of the same folder.
  const spellings = [home, home.replaceAll('\\', '/'), home.replaceAll('\\', '\\\\')];
  try { spellings.unshift(fs.realpathSync(home)); } catch { /* the plain spelling is enough then */ }
  if (home.length > 1) for (const spelling of spellings) text = text.replaceAll(spelling, '~');
  return matches.redactor()(text);
}

const short = text => text.trim().slice(0, 300);

// The one line that says what went wrong in what a worker wrote: the error and where it was thrown.
// Never throws: what follows a failed start must happen whether or not it can be described.
function diagnosis(written) {
  try {
    const lines = safeText(written).split('\n').map(line => line.trim()).filter(Boolean);
    const at = lines.findIndex(line => /^(?:Uncaught )?[\w$.]*(?:Error|Exception)\b(?: \[[^\]]*\])?:/.test(line));
    if (at < 0) return lines.filter(line => !line.startsWith('at ')).slice(-3).map(short).join(' | ');
    // A file that does not parse names its line first; anything else names it in the first "at" line.
    const where = /:\d+$/.test(lines[0]) ? lines[0] : lines.slice(at + 1).find(line => line.startsWith('at '));
    return [lines[at], where ?? ''].map(short).filter(Boolean).join(' | ');
  } catch {
    return unreadable;
  }
}

// A line whose start was cut off could be half a secret, which the redactor would not know, so it is
// dropped up to its end, however late that comes. Returns what is left of the chunk after it.
function afterCutLine(worker, chunk) {
  if (!worker.cutLine) return chunk;
  const end = chunk.indexOf('\n');
  if (end < 0) return '';
  worker.cutLine = false;
  return chunk.slice(end + 1);
}

// Keeps the end of what a candidate wrote, in whole lines only.
function keepOutput(worker, chunk) {
  let text = worker.stderrTail + chunk;
  if (text.length > 16_000) {
    text = text.slice(-16_000);
    const end = text.indexOf('\n');
    worker.cutLine = end < 0;
    text = end < 0 ? '' : text.slice(end + 1);
  }
  worker.stderrTail = text;
}

module.exports = {
  versions, negotiate, refusal, tellFront, envMs, defaultStartTimeout, defaultUpgradeTimeout, healthyAfter, retryRecord, retryRecords, startDeadline, readUpgrades, upgradeTeller,
  unreadable, safeText, short, diagnosis, afterCutLine, keepOutput
};
