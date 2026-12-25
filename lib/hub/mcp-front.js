'use strict';
const { clean, json } = require('../clean');

// spar mcp runs as a small front process that forwards stdio to a worker running the real server
// (lib/hub/mcp.js). Before it forwards a request, the front checks whether the installed code
// changed since the worker started. Ordinary updates wait for two matching checks and an idle
// worker. A worker reporting a newer hub can drain its runs after the swap. The front replays
// initialize on the replacement and tells the client to read the tool list again.
// A replacement that upgrades its data first may take long. The old worker serves meanwhile, and the
// new one takes over between two requests, when the old one owes no answer and owns no run. A first
// worker has no old one: the client waits for it.
// The front itself stays the same for the whole session, so keep it small: its own bugs and the
// IPC message shapes (ready, stale, retire, retiring, stop, runs, requestCancelled) and the upgrade pipe
// last until the app restarts.

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { splitLines } = require('./lines');
// Loaded now, not when first needed: a file read after an install would be the new one among old ones.
const {
  negotiate, refusal, envMs, defaultStartTimeout, defaultUpgradeTimeout, healthyAfter, retryRecords, startDeadline, readUpgrades,
  safeText, diagnosis, afterCutLine, keepOutput
} = require('./front-common');
const { restarting: hubRestarting, updating } = require('./store');
const { workerRoot, startFrom } = require('./install-copy');
const { version } = require('../../package.json');

const installRoot = path.resolve(__dirname, '..', '..');

// Only code and data files count, so a .DS_Store or an editor swap file does not start a reload.
const codeFile = name => /\.(?:js|json)$/i.test(name);

// Fingerprint the paths, contents and file metadata so a changed file with an older timestamp still counts.
function installStamp(root = installRoot) {
  let version = '';
  try { version = String(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version); }
  catch { /* an unreadable package.json still has an mtime below */ }
  const files = createHash('sha256');
  const note = file => {
    try {
      const { size, mtimeMs, ctimeMs } = fs.statSync(file);
      files.update(JSON.stringify([file, size, mtimeMs, ctimeMs]));
      files.update(fs.readFileSync(file));
    } catch { /* removed meanwhile */ }
  };
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && codeFile(entry.name)) note(file);
    }
  };
  note(path.join(root, 'package.json'));
  walk(path.join(root, 'bin'));
  walk(path.join(root, 'lib'));
  return `${version}:${files.digest('hex')}`;
}

// The worker is the installed bin/spar.js run by the same Node with the same flags (for example
// --experimental-sqlite). No shell is involved, so spaces and backslashes in paths are safe.
function workerCommand(root, argv, { execPath = process.execPath, execArgv = process.execArgv, pathApi = path } = {}) {
  return { file: execPath, args: [...execArgv.filter(arg => !/^--inspect/.test(arg)), pathApi.join(root, 'bin', 'spar.js'), 'mcp', ...argv] };
}

const serverStopped = 'The spar server stopped before it answered. Try again.';
const serverGone = 'The spar server stopped. Restart the app to reconnect.';
const stopAfter = 5000; // after the client leaves, a worker gets this long before it is told to stop
const killAfter = 3000; // and this long after a stop before it is killed
const closeWithin = 2000; // how long after a worker ended its output may stay open in another process
const retiredFor = 60 * 1000; // how often a retired worker is asked whether it still owns a run
const runsWait = 2000; // how long the front waits for a worker to report its runs
const startedAgain = ' It is also started again by itself after a pause.';
const upgradingText = 'spar is upgrading your history, try again in a minute.';
// A start that failed for a reason that may pass: a busy or full disk, or files half installed.
const passing = error => error.message === updating || error instanceof SyntaxError ||
  ['MODULE_NOT_FOUND', 'EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM', 'ENOSPC'].includes(error.code) ||
  [5, 6, 10, 13].includes((error.errcode ?? error.cause?.errcode) & 255);

async function runFront(argv, { root = installRoot } = {}) {
  const direct = () => require('./mcp').runMcp(argv);
  // A recall server lives for one match, and a worker is already the real server.
  if (process.env.SPAR_MCP_WORKER === '1') {
    try { return await direct(); }
    catch (error) {
      // Exit code 1 says passing by itself, so a report that cannot be sent loses nothing.
      if (passing(error)) {
        process.stderr.write(clean(require('node:util').inspect(error)) + '\n');
        return 1;
      }
      if (!process.connected) throw error;
      if (error.code !== 'SPAR_HUB_NEWER') {
        // Waited for, so that it is out before this process ends, also on Windows.
        await new Promise(resolve => {
          setTimeout(resolve, 2000).unref();
          process.send({ type: 'refused', reason: safeText(error.message) }, resolve);
        });
        throw error;
      }
      process.send({ type: 'stale' });
      return 2;
    }
  }
  if (process.env.SPAR_MCP_NO_RELOAD === '1' ||
      argv.some(arg => ['--help', '-h'].includes(arg) || /^--(?:recall|project-id)(?:=|$)/.test(arg))) return direct();
  const updateError = { code: -32001, message: hubRestarting };
  const checkEvery = envMs('SPAR_MCP_CHECK_MS', 3000);
  const startTimeout = envMs('SPAR_MCP_START_MS', defaultStartTimeout, 100);
  const upgradeTimeout = Math.min(envMs('SPAR_MCP_UPGRADE_MS', defaultUpgradeTimeout, 100), 2 ** 31 - 1);
  const retireCheck = Math.min(envMs('SPAR_MCP_RETIRE_MS', retiredFor, 100), 2 ** 31 - 1);
  // The client's first initialize and tools/list are answered this long after the start at the latest.
  const answerAfter = envMs('SPAR_MCP_ANSWER_MS', 5000);
  const retry = retryRecords(() => Date.now());
  let answering; // while the client's first initialize has no answer: { done, release, timer }
  let preview; // the tools and instructions the first worker sent ahead
  let fronted; // the front answered initialize itself; told: the tool list it then gave
  const workers = new Set();
  let current;
  let restarts = 0;
  let lastRestart = 0;
  let broken = false;
  let brokenStamp; // the install that was running when the front gave up
  let lost = serverGone; // what is true to say while the front has given up
  let shuttingDown = false;
  let exitCode = 0;
  let initLine; // the client's initialize request, replayed to each new worker
  let initializedLine; // the client's notifications/initialized
  let pendingInit; // { worker, key, line } while the client's own initialize is in flight
  let lastCheck = 0;
  let seenStamp; // a changed stamp seen once; it must read the same again before a reload
  let reloading = false;
  // A new worker that is starting, or has started and waits for a moment to take over.
  let launching; // { kind: 'reload' | 'recover' | 'revive', stamp, worker, done, finished }
  let restarting;
  let stopInput;
  let inputEnded = false;

  const say = text => process.stderr.write(`spar: ${clean(text)}\n`);

  // A slow client pauses the workers' output, and a slow worker pauses the client's input, so the
  // front never buffers without limit.
  let clientBlocked = false;
  const toClient = line => {
    if (process.stdout.write(line + '\n') || clientBlocked) return;
    clientBlocked = true;
    for (const worker of workers) worker.child.stdout.pause();
    process.stdout.once('drain', () => {
      clientBlocked = false;
      for (const worker of workers) worker.child.stdout.resume();
    });
  };
  let inputBlocked = false;
  const toWorker = (worker, line) => {
    if (worker.child.stdin.write(line + '\n') || inputBlocked || worker.exited) return;
    inputBlocked = true;
    process.stdin.pause();
    let resumed = false;
    const resume = () => {
      if (resumed) return;
      resumed = true;
      inputBlocked = false;
      if (!shuttingDown && !inputEnded) process.stdin.resume();
    };
    worker.child.stdin.once('drain', resume);
    worker.closed.then(resume);
  };

  function startWorker(stamp = installStamp(root), candidate = false) {
    const from = workerRoot(root, () => installStamp(root) === stamp, { candidate, say });
    const { file, args } = workerCommand(from, argv);
    // Another try of an install that did not start keeps no further backup of the data if it fails again.
    const since = retry.since(stamp);
    const child = startFrom(from, root, () => spawn(file, args, { stdio: ['pipe', 'pipe', candidate ? 'pipe' : 'inherit', 'ipc', 'pipe'], windowsHide: true,
      env: { ...process.env, SPAR_MCP_WORKER: '1', SPAR_MCP_UPGRADE_PIPE: '1', ...(!initLine && { SPAR_MCP_PREVIEW: '1' }),
        ...(since !== undefined && { SPAR_MCP_RETRY_SINCE: String(since) }) } }));
    child.on('error', () => { /* close follows */ });
    // Out of file handles, for example: no pipes, so no worker.
    if (!child.stdin || !child.stdout) {
      try { child.kill('SIGKILL'); } catch { /* it never ran */ }
      throw new Error('The spar server could not be started.');
    }
    const worker = { child, stamp, startedAt: Date.now(), ready: false, version: undefined, pending: new Set(),
      exited: false, gone: child.pid === undefined, discarded: false, stderrTail: '', upgrading: false };
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      chunk = afterCutLine(worker, clean(chunk));
      if (!chunk) return;
      if (worker === current && !worker.discarded) process.stderr.write(chunk);
      else keepOutput(worker, chunk);
    });
    child.stdin.on('error', () => { /* the worker ended; its close is handled */ });
    // Another process may hold the output open for ever. It is read for a while, then closed, so that
    // every request is answered and a refused start ends spar mcp.
    child.once('exit', () => {
      worker.gone = true;
      const cut = () => {
        if (worker.exited) return;
        if (clientBlocked) return setTimeout(cut, closeWithin).unref(); // paused output is not yet read
        for (const stream of child.stdio) stream?.destroy();
        if (child.connected) child.disconnect();
      };
      setTimeout(cut, closeWithin).unref();
    });
    // The time it has to start. It is longer only while a reported piece of upgrade work runs.
    worker.expired = new Promise(resolve => {
      worker.deadline = startDeadline(startTimeout, upgradeTimeout, overran => { worker.overran = overran; resolve(null); });
    });
    worker.released = new Promise(resolve => { worker.release = resolve; });
    worker.expired.then(() => { if (shuttingDown) forceStop(worker); });
    readUpgrades(child.stdio[4], busy => {
      worker.upgrading = busy;
      worker.deadline.report(busy);
      if (!busy) return;
      worker.release();
    }, sent => { preview = sent; });
    child.on('message', message => {
      if (message?.type === 'ready') {
        worker.ready = true;
        if (worker.swept) forceStop(worker);
        worker.version = message.version;
        // A candidate has until it answered initialize, any other worker until here.
        if (!candidate) worker.deadline.stop();
      } else if (message?.type === 'stale') worker.stale = true;
      else if (message?.type === 'refused') worker.refused = message;
      else if (message?.type === 'requestCancelled') worker.pending.delete(JSON.stringify(message.id));
      else if (message?.type === 'retiring') worker.onRetiring?.();
      else if (message?.type === 'runs') worker.onRuns?.(Number.isSafeInteger(message.count) ? message.count : Infinity);
    });
    splitLines(child.stdout, line => fromWorker(worker, line));
    worker.closed = new Promise(resolve => child.once('close', code => {
      worker.exited = true;
      worker.deadline.stop();
      workers.delete(worker);
      resolve(code ?? 1);
    }));
    worker.closed.then(code => workerClosed(worker, code));
    if (clientBlocked) child.stdout.pause();
    workers.add(worker);
    return worker;
  }

  // What a worker that did not start wrote to stderr, to end the line that says so.
  function cause(worker) {
    const line = worker?.stderrTail ? diagnosis(worker.stderrTail) : '';
    return line ? `  Cause: ${line}` : '';
  }

  // True for a worker that ended, or says it will, for a reason that stays: it refused, or exited with a
  // code of its own. One that could not be started, was killed, ended with 1, or had its files changed may do
  // better next time, as may one from older files that says so.
  const lasting = (worker, code = worker.child.exitCode) => installStamp(root) === worker.stamp && worker.child.pid !== undefined &&
    (worker.refused ? !worker.refused.passing : Boolean(worker.gone && !worker.child.signalCode && code !== 1));

  function fromWorker(worker, line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (worker.internal && message?.id === worker.internal.id && !message.method) return worker.internal.resolve(message);
    if (worker !== current || worker.discarded) return;
    if (message && typeof message === 'object' && Object.hasOwn(message, 'id') && !Object.hasOwn(message, 'method')) {
      const key = JSON.stringify(message.id);
      // Parse and invalid-request errors carry a null ID even when a valid null ID is in flight.
      if (message.id === null && [-32700, -32600].includes(message.error?.code)) {
        toClient(line);
        return;
      }
      if (message.error?.code === updateError.code) worker.stale = true;
      worker.pending.delete(key);
      // The front answered this initialize: the worker's answer only says that it serves now.
      if (worker.swallow === key) {
        if (worker.stale || shuttingDown) return;
        worker.swallow = undefined;
        worker.ready = true;
        if (initializedLine) worker.child.stdin.write(initializedLine + '\n');
        return void confirmList();
      }
      if (pendingInit?.worker === worker && pendingInit.key === key) {
        if (message.result && typeof message.result === 'object') {
          initLine = pendingInit.line;
          // The front announces tool list changes and reports the version of the code that answers.
          const { capabilities = {}, serverInfo = {} } = message.result;
          message.result.capabilities = { ...capabilities, tools: { ...capabilities.tools, listChanged: true } };
          message.result.serverInfo = { ...serverInfo, version: worker.version ?? serverInfo.version };
          line = JSON.stringify(message);
        }
        pendingInit = undefined;
        release();
      }
    }
    toClient(line);
  }

  function release() {
    clearTimeout(answering?.timer);
    answering?.release();
    answering = undefined;
  }

  // Waits for the first worker's answer to initialize, but not past the deadline.
  function hold(worker) {
    const left = answerAfter - process.uptime() * 1000;
    if (left <= 0 && worker.ready) return;
    answering = { timer: setTimeout(() => {
      if (pendingInit?.worker === current && !current.stale && !lasting(current)) answerFirst();
    }, Math.max(0, left)) };
    answering.done = new Promise(resolve => { answering.release = resolve; });
  }

  // What the first worker sent ahead, or else the full list built at the start.
  const offered = () => preview ?? fallback;

  // Answers the client's initialize here. Each worker from now on gets it replayed.
  function answerFirst(line = pendingInit.line) {
    const { id, params } = JSON.parse(line);
    initLine = line;
    fronted = {};
    current.swallow = JSON.stringify(id);
    current.pending.delete(current.swallow);
    pendingInit = undefined;
    toClient(json({ jsonrpc: '2.0', id, result: { protocolVersion: negotiate(params.protocolVersion),
      capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'spar', version }, instructions: offered()?.instructions } }));
    release();
  }

  // True while the client has its initialize from here and no worker can take its requests yet.
  const unready = () => fronted !== undefined && current.swallow !== undefined;

  // Once a worker serves and the client is initialized: says so when the real list is not the one told.
  async function confirmList() {
    const mine = fronted;
    if (!mine || mine.asking || !initializedLine || unready() || shuttingDown) return;
    if (mine.told === undefined) { fronted = undefined; return; }
    mine.asking = true;
    const reply = await ask(current, '{"jsonrpc":"2.0","id":"spar-front-tools","method":"tools/list"}', null);
    mine.asking = false;
    if (!reply || fronted !== mine) return;
    fronted = undefined;
    // told is null after an error: any list is news then.
    if (JSON.stringify(reply.result?.tools) !== JSON.stringify(mine.told)) notifyToolsChanged();
  }

  function workerClosed(worker, code) {
    if (worker.initial && worker === current && !worker.ready && !worker.stale) {
      const stays = lasting(worker, code);
      if (shuttingDown || (stays && !fronted)) {
        // The first worker refused to start (a wrong --as, for example). It already said why on
        // stderr, and spar mcp ends with its exit code and nothing on stdout, as it did before.
        exitCode = code || 1;
        broken = true;
        shutdown();
        return;
      }
      if (pendingInit?.worker === worker) answerFirst();
      if (stays) {
        giveUp(worker.stamp, worker);
        if (worker.refused) lost = `The spar server could not start: ${worker.refused.reason}`;
      }
    }
    // Every request this worker still owed gets an answer, so the client never waits forever.
    const failure = worker.stale ? updateError : { code: -32603, message: serverStopped };
    for (const key of worker.pending) {
      toClient(json({ jsonrpc: '2.0', id: JSON.parse(key), error: failure }));
    }
    worker.pending.clear();
    if (pendingInit?.worker === worker) {
      pendingInit = undefined;
      release();
    }
    if (worker !== current || shuttingDown || reloading || launching || broken || worker.stale) return;
    recover();
  }

  function giveUp(stamp, worker) {
    broken = true;
    brokenStamp = stamp;
    // Recorded, so that the same files are started again only after a growing pause.
    if (!retry.never(stamp)) retry.note(stamp, worker);
    // Before initialize, or with files stopped at the upgrade limit, only a restart helps.
    lost = serverGone + (initLine && !retry.never(installStamp(root)) ? startedAgain : '');
    say(lost + cause(worker));
  }

  function recover() {
    // Two crashes far apart are not a pattern, so the restart allowance comes back after a while.
    if (Date.now() - lastRestart > healthyAfter) restarts = 0;
    if (restarts >= 1) return giveUp(current.stamp);
    restarts++;
    lastRestart = Date.now();
    say('the spar server stopped; starting it again.');
    restarting = (async () => {
      const stamp = installStamp(root);
      if (retry.never(stamp)) giveUp(stamp);
      else if (initLine) await start('recover', stamp);
      else {
        const fresh = tryStart(stamp);
        if (fresh) (current = fresh).initial = true;
        else giveUp(stamp);
      }
      restarting = undefined;
    })();
  }

  function tryStart(stamp, candidate) {
    try { return startWorker(stamp, candidate); } catch { return null; }
  }

  // Writes one request to a worker the client does not see yet. Its answer, or null when the worker
  // ended or its time was up (within; a worker that already serves has none).
  function ask(worker, line, within = worker.expired) {
    return new Promise(resolve => {
      const done = value => { worker.internal = undefined; resolve(value); };
      worker.internal = { id: JSON.parse(line).id, resolve: done };
      worker.closed.then(() => done(null));
      within?.then(done);
      worker.child.stdin.write(line + '\n');
    });
  }

  function drop(worker) {
    worker.discarded = true;
    worker.deadline.stop();
    worker.child.stdin.end();
    worker.child.kill('SIGKILL');
  }

  // Starts a worker, replaying the client's initialize, and returns as soon as it is ready or says it is
  // upgrading. A ready one takes over at once if the old one is free.
  async function start(kind, stamp) {
    const worker = tryStart(stamp, true);
    const launch = launching = { kind, stamp, worker, done: false };
    reloading = false;
    launch.finished = (worker ? ask(worker, initLine) : Promise.resolve(null)).then(reply => {
      worker?.deadline.stop();
      launch.done = true;
      if (reply?.result && !worker.exited && !shuttingDown) return;
      if (worker) drop(worker);
      if (launching === launch && !shuttingDown) failed(launch);
    });
    // Behind an initialize answered here, a worker takes over without waiting for a request.
    launch.finished.then(() => { if (fronted) void settle(); });
    if (worker) await Promise.race([launch.finished, worker.released]);
    else await launch.finished;
    if (launch.done) await settle();
  }

  // A new worker did not start.
  function failed(launch) {
    const { kind, stamp, worker } = launch;
    launching = undefined;
    const overran = `the spar server was still updating its data after ${Math.round(upgradeTimeout / 1000)} seconds, so it was ` +
      `stopped${kind === 'reload' && !current.exited ? ' and the running one stays in use' : ''}. ` +
      'It is not tried again until spar is installed again or the app restarts.';
    // The old worker ended meanwhile: that is a crash, and recover() takes it from here.
    if (kind === 'reload' && current.exited) {
      if (worker?.overran) {
        retry.note(stamp, worker);
        say(overran);
      }
      return recover();
    }
    // Newer files landed while it started. They are read next; nothing failed.
    if (installStamp(root) !== stamp) {
      // After a crash that leaves no worker at all, so the newer files are read like after giving up.
      if (kind === 'recover') {
        broken = true;
        brokenStamp = stamp;
        lost = serverGone + startedAgain;
      }
      return;
    }
    if (kind === 'recover') return giveUp(stamp, worker);
    const first = retry.note(stamp, worker);
    if (worker?.overran) return say(overran);
    if (!first) return;
    if (kind === 'reload' && current.stale) return say(updateError.message + cause(worker));
    say((kind === 'reload' ? 'the updated spar server did not start, so the running one stays in use. It is tried again by itself.'
      : `${stamp === current.stamp ? 'the spar server did not start again' : 'the updated spar server did not start either'}. It is tried again by itself.`) + cause(worker));
  }

  // Puts a new worker that is ready in place of the old one, unless that one still has work: a run lives
  // in the worker that started it, with its cancel and its players, and an answer it owes would be lost.
  async function settle() {
    const launch = launching;
    if (!launch?.done) return;
    const { kind, worker: fresh } = launch;
    if (!current.exited) {
      if (current.pending.size || pendingInit) return;
      if (!current.stale && await activeRuns(current) > 0) return;
    }
    if (shuttingDown || launching !== launch) return;
    launching = undefined;
    if (fresh.exited) return failed(launch);
    if (initializedLine) fresh.child.stdin.write(initializedLine + '\n');
    const old = current;
    current = fresh;
    if (kind === 'reload') retry.clear();
    else retry.healed(fresh.stamp);
    if (kind === 'reload' || kind === 'revive') restarts = 0;
    broken = false;
    if (!old.exited) retire(old);
    if (kind === 'revive') say(fresh.stamp === old.stamp ? 'the spar server started again.' : 'the updated spar server started.');
    // The first takeover compares, once the client is initialized. A later update is said at once.
    const updated = kind !== 'recover' || fresh.stamp !== old.stamp;
    if (fronted && (old.swallow !== undefined || !updated)) void confirmList();
    else if (updated) {
      fronted = undefined;
      notifyToolsChanged();
    }
  }

  // A request while no worker can take it: the old one ended while the new one upgrades.
  function answerHere(message, line) {
    const request = typeof message?.method === 'string' && Object.hasOwn(message, 'id');
    const reply = payload => toClient(json({ jsonrpc: '2.0', id: request ? message.id : null, ...payload }));
    if (!request) {
      if (message.method === 'notifications/initialized') initializedLine = line;
      return;
    }
    if (message.method === 'ping') return reply({ result: {} });
    const tools = message.method === 'tools/list' && fronted && offered()?.tools;
    if (tools) return reply({ result: { tools: fronted.told = tools } });
    if (message.method === 'tools/list' && fronted) fronted.told = null; // told an error: any list is news
    if (message.method === 'tools/call') return reply({ result: { isError: true, content: [{ type: 'text', text: upgradingText }] } });
    reply({ error: { code: -32603, message: upgradingText } });
  }

  // Tells a worker to stop (it cancels its runs), and kills it if it is still there after grace.
  function forceStop(worker, grace = killAfter) {
    if (worker.exited) return;
    if (worker.child.connected) worker.child.send({ type: 'stop' }, () => {});
    worker.child.stdin.end();
    const kill = setTimeout(() => { if (!worker.exited) worker.child.kill('SIGKILL'); }, grace);
    kill.unref();
    worker.closed.then(() => clearTimeout(kill));
  }

  // A retired worker may still own a run. It is stopped only once it reports none.
  function retire(worker) {
    worker.discarded = true;
    const reap = async () => {
      if (await activeRuns(worker) > 0 && !worker.exited) limit = setTimeout(reap, retireCheck).unref();
      else forceStop(worker);
    };
    let limit = setTimeout(reap, retireCheck).unref();
    worker.closed.then(() => clearTimeout(limit));
    let ended = false;
    const end = () => { if (!ended) { ended = true; worker.child.stdin.end(); } };
    if (!worker.child.connected) return end();
    worker.onRetiring = end;
    worker.child.send({ type: 'retire' }, error => { if (error) end(); });
    setTimeout(end, 5000).unref();
  }

  // How many runs a worker owns. No answer in time counts as busy, so the worker is kept.
  function activeRuns(worker) {
    if (worker.exited) return Promise.resolve(0);
    if (!worker.child.connected) return Promise.resolve(Infinity);
    return new Promise(resolve => {
      let settled = false;
      const finish = count => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.onRuns = undefined;
        resolve(count);
      };
      const timer = setTimeout(() => finish(Infinity), runsWait);
      worker.onRuns = finish;
      worker.closed.then(() => finish(0));
      worker.child.send({ type: 'runs' }, error => { if (error) finish(Infinity); });
    });
  }

  function notifyToolsChanged() {
    toClient(json({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
  }

  // A stamp that differs from since and read the same on the previous check, or undefined. A
  // half-written update (a git pull in progress, say) changes between checks, so it waits.
  function settledStamp(since) {
    if (Date.now() - lastCheck < checkEvery) return;
    lastCheck = Date.now();
    const stamp = installStamp(root);
    if (stamp === since || retry.held(stamp)) {
      seenStamp = undefined;
      return;
    }
    // A later try of files that did not start needs no second reading.
    if (retry.tried(stamp)) return stamp;
    if (stamp !== seenStamp) {
      seenStamp = stamp;
      return;
    }
    return stamp;
  }

  async function maybeReload() {
    if (launching) return settle();
    // Nothing can take over from a first worker that is still on its way.
    if (unready() && !current.stale) return;
    if ((!initLine && !current.stale) || current.pending.size || pendingInit) return;
    // A migration can precede the install or race the initial stamp. Try even an unchanged
    // install once, then at growing pauses until the files differ.
    const stamp = current.stale ? installStamp(root) : settledStamp(current.stamp);
    if (!stamp || retry.held(stamp)) return;
    if (!initLine) {
      // The hub was already ahead during startup. The client owns initialize until it succeeds.
      if (stamp === current.stamp) return;
      const fresh = tryStart(stamp);
      if (!fresh) return;
      if (!current.exited) retire(current);
      current = fresh;
      current.initial = true;
      return;
    }
    // A run lives in the worker that started it, with its cancel and its players. That worker
    // stays until its runs end unless the hub is too new for it to serve any more calls.
    // Mark the reload before asking, so a worker that dies meanwhile is handled by recover() alone.
    reloading = true;
    const busy = !current.stale && await activeRuns(current) > 0;
    if (busy || shuttingDown || current.exited) {
      reloading = false;
      // workerClosed skipped recovery while the reload was marked, so do it here.
      if (current.exited && !shuttingDown) recover();
      return;
    }
    await start('reload', stamp);
  }

  // After the front gave up, an install that changed since then gets a try, and one that did not start is
  // tried again after the pauses.
  async function maybeRevive() {
    if (!initLine) return;
    const stamp = settledStamp(retry.tried(brokenStamp) ? undefined : brokenStamp);
    if (!stamp) return;
    brokenStamp = stamp;
    await start('revive', stamp);
  }

  // Its process is over, though what it wrote may still be on the way. A first worker that refuses to
  // start is left to its close.
  const gone = worker => worker.exited || (worker.gone && !(worker.initial && !worker.ready));

  const parsed = line => {
    try { return JSON.parse(line); } catch { return undefined; } // refused, here or by the worker
  };

  // The one gate. A line that will not go to a worker that is ready and alive gets what a server would
  // refuse here, before anything is read, changed or answered for it. True when it did.
  const turnedAway = line => {
    if (initLine && !broken && !unready() && current.ready && !gone(current)) return false;
    const refused = refusal(parsed(line));
    if (refused) toClient(json({ jsonrpc: '2.0', ...refused }));
    return Boolean(refused);
  };

  async function handle(line) {
    if (turnedAway(line)) return;
    const message = parsed(line);
    const valid = message !== null && typeof message === 'object' && !Array.isArray(message) && typeof message.method === 'string';
    const request = valid && Object.hasOwn(message, 'id');
    // Kept also while no worker is there, for the next one.
    if (valid && !request && message.method === 'notifications/initialized') initializedLine = line;
    // Behind the first initialize, everything but a ping waits for its answer, so no call is passed to a
    // worker that may turn out to be upgrading.
    if (answering) {
      if (request && message.method === 'ping') return answerHere(message, line);
      await answering.done;
    }
    if (restarting && !unready()) await restarting;
    const first = request && message.method === 'initialize' && !initLine;
    // No worker is left to answer the first initialize.
    if (first && broken) return answerFirst(line);
    if (request) await (broken && !launching ? maybeRevive() : maybeReload());
    if (restarting && !unready()) await restarting;
    // The worker can have ended during those waits, so the gate is asked again.
    if (shuttingDown || turnedAway(line)) return;
    if (!broken && (unready() || (gone(current) && launching))) return answerHere(message, line);
    if (broken) {
      if (fronted && message?.method === 'tools/list') fronted.told = null;
      if (request) toClient(json({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: lost } }));
      return;
    }
    let target = current;
    if (valid && !request) {
      // A cancellation goes to the worker that owns the request.
      if (message.method === 'notifications/cancelled') {
        const key = JSON.stringify(message.params?.requestId);
        target = [...workers].find(worker => worker.pending.has(key)) ?? current;
      }
    }
    // Nothing is written to a worker that has ended, and no id is kept for it: it would never be answered.
    if (gone(target)) {
      const error = target.stale ? updateError : { code: -32603, message: serverStopped };
      if (request) toClient(json({ jsonrpc: '2.0', id: message.id, error }));
      return;
    }
    // Only ids the worker accepts are tracked; anything else is answered with a null id.
    const id = message?.id;
    if (request && message.jsonrpc === '2.0' && (id === null || typeof id === 'string' || Number.isInteger(id))) {
      const key = JSON.stringify(id);
      target.pending.add(key);
      if (message.method === 'initialize' && !initLine) {
        pendingInit = { worker: target, key, line };
        if (first && target.initial) hold(target);
      }
    }
    toWorker(target, line);
    if (message?.method === 'notifications/initialized') void confirmList();
  }

  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  async function shutdown(signal) {
    if (shuttingDown) {
      // A second signal does not wait: stop every worker now and kill what is left soon after.
      if (signal) for (const worker of workers) forceStop(worker, 1000);
      return;
    }
    shuttingDown = true;
    release();
    stopInput?.();
    process.stdin.pause();
    for (const worker of workers) {
      // The current worker ends like a closed connection; retired ones and a signal cancel their runs.
      if ((signal || worker !== current) && worker.child.connected) worker.child.send({ type: 'stop' }, () => {});
      worker.child.stdin.end();
    }
    // A worker stuck in a tool call is told to stop after a few seconds, then killed.
    // One that is upgrading its data is let finish that piece, unless a signal ends spar.
    const deadline = setTimeout(() => {
      // overran: its time ran out before the client left, so no later limit will stop it.
      for (const worker of workers) {
        if (signal || !worker.upgrading || worker.overran) forceStop(worker);
        else worker.swept = true; // left to finish: stopped when it is ready
      }
    }, stopAfter);
    await Promise.all([...workers].map(worker => worker.closed));
    clearTimeout(deadline);
    resolveDone();
  }

  try { current = startWorker(); }
  catch {
    // This machine does not let spar start a child process: serve directly, without reloading.
    return direct();
  }
  current.initial = true;
  // Loaded and built now, while the worker starts: the files may be half installed when it is needed.
  let fallback;
  try { fallback = require('./mcp').offline(argv); } catch { /* the worker sends its own */ }

  const onSignal = () => shutdown(true);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const queue = [];
    let pumping = false;
    const pump = async () => {
      if (pumping) return;
      pumping = true;
      while (queue.length && !shuttingDown) await handle(queue.shift());
      pumping = false;
      if (inputEnded) shutdown();
    };
    // Also asked as a line arrives, so a refused one does not wait its turn.
    const arrive = line => {
      if (turnedAway(line)) return;
      queue.push(line);
      void pump();
    };
    stopInput = splitLines(process.stdin, arrive,
      () => { inputEnded = true; void pump(); });
    await done;
    return exitCode;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

module.exports = { runFront, installStamp, workerCommand };
