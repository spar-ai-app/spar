'use strict';
const { clean, json } = require('../clean');

// spar mcp runs as a small front process that forwards stdio to a worker running the real server
// (lib/hub/mcp.js). Before it forwards a request, the front checks whether the installed code
// changed since the worker started. Ordinary updates wait for two matching checks and an idle
// worker. A worker reporting a newer hub can drain its runs after the swap. The front replays
// initialize on the replacement and tells the client to read the tool list again.
// The front itself stays the same for the whole session, so keep it small: its own bugs and the
// IPC message shapes (ready, stale, retire, retiring, stop, runs, requestCancelled) last until the app restarts.

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { splitLines } = require('./lines');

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

// A number of milliseconds from the environment. Anything else uses the default.
function envMs(name, fallback, min = 0) {
  const raw = process.env[name];
  const value = Number(raw);
  return typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(value) && value >= min ? value : fallback;
}

const serverStopped = 'The spar server stopped before it answered. Try again.';
const serverGone = 'The spar server stopped. Restart the app to reconnect.';
const healthyAfter = 10 * 60 * 1000; // a crash this long after the last restart may restart again
const stopAfter = 5000; // after the client leaves, a worker gets this long before it is told to stop
const killAfter = 3000; // and this long after a stop before it is killed
const retiredFor = 60 * 1000; // grace period before checking a retired worker
const runsWait = 2000; // how long the front waits for a worker to report its runs

async function runFront(argv, { root = installRoot } = {}) {
  const direct = () => require('./mcp').runMcp(argv);
  // A recall server lives for one match, and a worker is already the real server.
  if (process.env.SPAR_MCP_WORKER === '1') {
    try { return await direct(); }
    catch (error) {
      if (error.code !== 'SPAR_HUB_NEWER' || !process.connected) throw error;
      process.send({ type: 'stale' });
      return 2;
    }
  }
  if (process.env.SPAR_MCP_NO_RELOAD === '1' ||
      argv.some(arg => ['--help', '-h'].includes(arg) || /^--(?:recall|project-id)(?:=|$)/.test(arg))) return direct();
  const updateError = { code: -32001, message: require('./store').restarting };
  const checkEvery = envMs('SPAR_MCP_CHECK_MS', 3000);
  const startTimeout = envMs('SPAR_MCP_START_MS', 10000, 100);
  const workers = new Set();
  let current;
  let restarts = 0;
  let lastRestart = 0;
  let broken = false;
  let brokenStamp; // the install that was running when the front gave up
  let shuttingDown = false;
  let exitCode = 0;
  let initLine; // the client's initialize request, replayed to each new worker
  let initializedLine; // the client's notifications/initialized
  let pendingInit; // { worker, key, line } while the client's own initialize is in flight
  let lastCheck = 0;
  let seenStamp; // a changed stamp seen once; it must read the same again before a reload
  let failedStamp;
  let reloading = false;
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
    const { file, args } = workerCommand(root, argv);
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', candidate ? 'pipe' : 'inherit', 'ipc'], windowsHide: true,
      env: { ...process.env, SPAR_MCP_WORKER: '1' } });
    child.on('error', () => { /* close follows */ });
    // Out of file handles, for example: no pipes, so no worker.
    if (!child.stdin || !child.stdout) {
      try { child.kill('SIGKILL'); } catch { /* it never ran */ }
      throw new Error('The spar server could not be started.');
    }
    const worker = { child, stamp, ready: false, version: undefined, pending: new Set(), exited: false, discarded: false, stderrTail: '' };
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      chunk = clean(chunk);
      if (worker === current && !worker.discarded) process.stderr.write(chunk);
      else worker.stderrTail = (worker.stderrTail + chunk).slice(-4000);
    });
    child.stdin.on('error', () => { /* the worker ended; its close is handled */ });
    child.on('message', message => {
      if (message?.type === 'ready') { worker.ready = true; worker.version = message.version; }
      else if (message?.type === 'stale') worker.stale = true;
      else if (message?.type === 'requestCancelled') worker.pending.delete(JSON.stringify(message.id));
      else if (message?.type === 'retiring') worker.onRetiring?.();
      else if (message?.type === 'runs') worker.onRuns?.(Number.isSafeInteger(message.count) ? message.count : Infinity);
    });
    splitLines(child.stdout, line => fromWorker(worker, line));
    worker.closed = new Promise(resolve => child.once('close', code => {
      worker.exited = true;
      workers.delete(worker);
      resolve(code ?? 1);
    }));
    worker.closed.then(code => workerClosed(worker, code));
    if (clientBlocked) child.stdout.pause();
    workers.add(worker);
    return worker;
  }

  // The last lines a worker that did not start wrote to stderr, so the message has a cause.
  function cause(worker) {
    const lines = (worker?.stderrTail ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-5);
    return lines.length ? lines.map(line => `  ${line}\n`).join('') : '';
  }

  function fromWorker(worker, line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (worker !== current || worker.discarded) {
      if (worker.internal && message?.id === worker.internal.id && !message.method) worker.internal.resolve(message);
      return;
    }
    if (message && typeof message === 'object' && Object.hasOwn(message, 'id') && !Object.hasOwn(message, 'method')) {
      const key = JSON.stringify(message.id);
      // Parse and invalid-request errors carry a null ID even when a valid null ID is in flight.
      if (message.id === null && [-32700, -32600].includes(message.error?.code)) {
        toClient(line);
        return;
      }
      if (message.error?.code === updateError.code) worker.stale = true;
      worker.pending.delete(key);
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
      }
    }
    toClient(line);
  }

  function workerClosed(worker, code) {
    if (worker.initial && !worker.ready && !worker.stale) {
      // The first worker refused to start (a wrong --as, for example). It already said why on
      // stderr, and spar mcp ends with its exit code and nothing on stdout, as it did before.
      exitCode = code || 1;
      broken = true;
      shutdown();
      return;
    }
    // Every request this worker still owed gets an answer, so the client never waits forever.
    const failure = worker.stale ? updateError : { code: -32603, message: serverStopped };
    for (const key of worker.pending) {
      toClient(json({ jsonrpc: '2.0', id: JSON.parse(key), error: failure }));
    }
    worker.pending.clear();
    if (pendingInit?.worker === worker) pendingInit = undefined;
    if (worker !== current || shuttingDown || reloading || broken || worker.stale) return;
    recover();
  }

  function giveUp(stamp, worker) {
    broken = true;
    brokenStamp = stamp;
    say(serverGone);
    process.stderr.write(cause(worker));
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
      const fresh = await (initLine ? launch(stamp) : tryStart(stamp));
      if (shuttingDown) return;
      if (fresh && !fresh.exited) {
        const changed = fresh.stamp !== current.stamp;
        current = fresh;
        if (changed && initLine) notifyToolsChanged();
      } else giveUp(stamp, launchFailure);
      restarting = undefined;
    })();
  }

  function tryStart(stamp, candidate) {
    try { return startWorker(stamp, candidate); } catch { return null; }
  }

  // Starts a worker and replays the client's initialize. Resolves to the worker, or null when it
  // did not start or did not answer in time (launchFailure then holds it, for its stderr).
  let launchFailure;
  async function launch(stamp) {
    launchFailure = undefined;
    const worker = tryStart(stamp, true);
    if (!worker) return null;
    const request = JSON.parse(initLine);
    const { id } = request;
    const reply = await new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), startTimeout);
      const done = value => { clearTimeout(timer); resolve(value); };
      worker.internal = { id, resolve: done };
      worker.closed.then(() => done(null));
      worker.child.stdin.write(initLine + '\n');
    });
    worker.internal = undefined;
    if (!reply?.result || worker.exited || shuttingDown) {
      worker.discarded = true;
      launchFailure = worker;
      worker.child.stdin.end();
      worker.child.kill('SIGKILL');
      return null;
    }
    if (initializedLine) worker.child.stdin.write(initializedLine + '\n');
    return worker;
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

  // A stale worker may still own a run. Reap it only once it is idle.
  function retire(worker) {
    worker.discarded = true;
    const reap = async () => {
      if (worker.stale && await activeRuns(worker) > 0 && !worker.exited) {
        limit = setTimeout(reap, retiredFor).unref();
      } else forceStop(worker);
    };
    let limit = setTimeout(reap, retiredFor).unref();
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
    if (stamp === since || stamp === failedStamp) {
      seenStamp = undefined;
      return;
    }
    if (stamp !== seenStamp) {
      seenStamp = stamp;
      return;
    }
    return stamp;
  }

  async function maybeReload() {
    if ((!initLine && !current.stale) || current.pending.size || pendingInit) return;
    // A migration can precede the install or race the initial stamp. Try even an unchanged
    // install once, then wait for different files before starting another candidate.
    const stamp = current.stale ? installStamp(root) : settledStamp(current.stamp);
    if (!stamp || stamp === failedStamp) return;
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
      if (current.exited && !shuttingDown) {
        recover();
        if (restarting) await restarting;
      }
      return;
    }
    const fresh = await launch(stamp);
    reloading = false;
    if (shuttingDown) return;
    if (!fresh || fresh.exited) {
      if (current.exited) {
        recover();
        if (restarting) await restarting;
        return;
      }
      failedStamp = stamp;
      if (current.stale) return say(updateError.message);
      say('the updated spar server did not start, so the running one stays in use.');
      process.stderr.write(cause(launchFailure));
      return;
    }
    const old = current;
    current = fresh;
    failedStamp = undefined;
    restarts = 0;
    if (!old.exited) retire(old);
    notifyToolsChanged();
  }

  // After the front gave up, an install that changed since then gets one try.
  async function maybeRevive() {
    if (!initLine) return;
    const stamp = settledStamp(brokenStamp);
    if (!stamp) return;
    brokenStamp = stamp;
    const fresh = await launch(stamp);
    if (shuttingDown) return;
    if (!fresh || fresh.exited) {
      say('the updated spar server did not start either.');
      process.stderr.write(cause(launchFailure));
      return;
    }
    current = fresh;
    broken = false;
    restarts = 0;
    say('the updated spar server started.');
    notifyToolsChanged();
  }

  async function handle(line) {
    if (restarting) await restarting;
    let message;
    try { message = JSON.parse(line); } catch { /* the worker answers with a parse error */ }
    const valid = message !== null && typeof message === 'object' && !Array.isArray(message) && typeof message.method === 'string';
    const request = valid && Object.hasOwn(message, 'id');
    if (request) await (broken ? maybeRevive() : maybeReload());
    if (shuttingDown) return;
    if (broken) {
      if (request) toClient(json({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: serverGone } }));
      return;
    }
    if (current.stale && current.exited) {
      if (request) toClient(json({ jsonrpc: '2.0', id: message.id, error: updateError }));
      return;
    }
    let target = current;
    if (valid && !request) {
      if (message.method === 'notifications/initialized') initializedLine = line;
      // A cancellation goes to the worker that owns the request.
      if (message.method === 'notifications/cancelled') {
        const key = JSON.stringify(message.params?.requestId);
        target = [...workers].find(worker => worker.pending.has(key)) ?? current;
      }
    }
    // Only ids the worker accepts are tracked; anything else is answered with a null id.
    const id = message?.id;
    if (request && message.jsonrpc === '2.0' && (id === null || typeof id === 'string' || Number.isInteger(id))) {
      const key = JSON.stringify(id);
      target.pending.add(key);
      if (message.method === 'initialize' && !initLine) pendingInit = { worker: target, key, line };
    }
    toWorker(target, line);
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
    stopInput?.();
    process.stdin.pause();
    for (const worker of workers) {
      // The current worker ends like a closed connection; retired ones and a signal cancel their runs.
      if ((signal || worker !== current) && worker.child.connected) worker.child.send({ type: 'stop' }, () => {});
      worker.child.stdin.end();
    }
    // A worker stuck in a tool call is told to stop after a few seconds, then killed.
    const deadline = setTimeout(() => { for (const worker of workers) forceStop(worker); }, stopAfter);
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
    stopInput = splitLines(process.stdin, line => { queue.push(line); void pump(); },
      () => { inputEnded = true; void pump(); });
    await done;
    return exitCode;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

module.exports = { runFront, installStamp, workerCommand };
