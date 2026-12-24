'use strict';

// Front-side worker manager for spar remote start. Keeps the HTTP listener, tunnel or Tailscale
// Funnel, and OAuth sessions in the front process while swapping in a fresh worker process when
// spar's installed code changes on disk.

const os = require('node:os');
const path = require('node:path');
const { oauthSessionVersion } = require('./oauth');
const { spawn } = require('node:child_process');
const { installStamp } = require('../hub/mcp-front');
const { loadGeneration } = require('./generation');

const installRoot = path.resolve(__dirname, '..', '..');

// Load the route implementation, client policy, hub and everything they require from the installed
// files, as one generation. Only session data and the storage adapter are shared between sign-in
// handlers. dispose() is for when the handler serves nothing any more.
function loadOAuth(root) {
  const generation = loadGeneration(root);
  try {
    return { ...generation.require('./lib/remote/oauth'), hub: generation.require('./lib/hub/store'), dispose: generation.dispose };
  } catch (error) {
    generation.dispose();
    throw error;
  }
}

// What made the handler fail: the message and where it was thrown, on one line, with no secret and
// the home folder shortened.
function failureDetail(error) {
  const lines = String(error?.stack ?? '').split('\n');
  // A file that does not parse names its line first; anything else names it in the first "at" line.
  const where = (lines[0] && !lines[0].startsWith(error?.name ?? 'Error') ? lines[0] : lines.find(line => /^\s+at /.test(line))) ?? '';
  let text = [String(error?.message ?? error).split('\n')[0].slice(0, 300), where.trim()].filter(Boolean).join(' | ');
  const home = os.homedir();
  if (home) text = text.replaceAll(home, '~');
  try { text = require('../hub/matches').redactor()(text); }
  catch { text = error?.name ?? 'Error'; }
  return require('../clean').clean(text).replace(/\n/g, ' ');
}

function workerCommand(root = installRoot, { execPath = process.execPath, execArgv = process.execArgv, pathApi = path } = {}) {
  return {
    file: execPath,
    args: [...execArgv.filter(arg => !/^--inspect/.test(arg)), pathApi.join(root, 'lib', 'remote', 'worker.js')]
  };
}

function envMs(name, fallback, min = 0) {
  const raw = process.env[name];
  const value = Number(raw);
  return typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(value) && value >= min ? value : fallback;
}

const healthyAfter = 10 * 60 * 1000;
const killAfter = 3000;
const runsWait = 2000;
const defaultCheckEvery = 3000;
const defaultStartTimeout = 10_000;
const defaultMaxWait = 15 * 60 * 1000;
const defaultRetireTimeout = 60_000;

// A 503 for the bridge. site is the fixed reason code the bridge writes to the audit.
const unavailable = site => ({ status: 503, body: 'Remote service unavailable.', headers: {}, validated: false, unavailable: site });

function createRemoteFront({
  root = installRoot,
  initPayload,
  oauthOptions,
  onStateChange = () => {},
  onLog = text => process.stderr.write(`spar remote: ${text}\n`),
  onDetail = text => process.stderr.write(text),
  clock = Date.now
}) {
  const checkEvery = envMs('SPAR_REMOTE_CHECK_MS', defaultCheckEvery);
  const startTimeout = envMs('SPAR_REMOTE_START_MS', defaultStartTimeout, 100);
  const maxWait = envMs('SPAR_REMOTE_MAX_WAIT_MS', defaultMaxWait, 0);
  const retireTimeout = Math.min(envMs('SPAR_REMOTE_RETIRE_MS', defaultRetireTimeout, 100), 2 ** 31 - 1);
  const legacyMaxRetire = Math.max(retireTimeout * 2, maxWait);

  const workers = new Set();
  const swapListeners = new Set();
  let current = null;
  let generation = 1;
  let nextReqId = 0;
  let restarts = 0;
  let lastRestart = 0;
  let broken = false;
  let brokenStamp;
  let shuttingDown = false;
  let lastCheck = 0;
  let seenStamp;
  let failedStamp;
  let waitingSince = 0;
  let loggedWait = false;
  let reloadPromise = null;
  let restarting = null;
  let stopPromise = null;
  let pollTimer = null;
  let launchFailure;
  let switchedAt = null;
  let published = { version: null, stamp: null, failed_stamp: null, update_waiting: false };

  function publishState(patch) {
    const next = { ...published, ...patch };
    if (next.version === published.version && next.stamp === published.stamp &&
        next.failed_stamp === published.failed_stamp && next.update_waiting === published.update_waiting) return;
    published = next;
    try { onStateChange({ ...next }); } catch { /* status persistence is best-effort */ }
  }

  function cause(worker) {
    const lines = (worker?.stderrTail ?? '').trim().split(/\r?\n/).filter(Boolean).slice(0, 5);
    if (worker?.handlerFailure) lines.push(worker.handlerFailure);
    return lines.length ? lines.map(line => `  ${line}\n`).join('') : '';
  }

  function startWorker(stamp, candidate) {
    const { file, args } = workerCommand(root);
    const child = spawn(file, args, {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
      env: { ...process.env, SPAR_REMOTE_WORKER: '1' }
    });
    const worker = {
      child, stamp, ready: false, version: null, pid: child.pid ?? null,
      inflight: new Map(), unsettled: new Set(), work: 0,
      exited: false, discarded: false, stderrTail: ''
    };
    child.on('error', error => {
      if (worker.discarded && worker.ready && !shuttingDown) onLog(`retired worker IPC error (${error.code ?? 'unknown'}).`);
    });
    child.on('disconnect', () => {
      if (worker.discarded && !worker.drained && !worker.forceStopping && !shuttingDown) {
        worker.retiredDisconnected = true;
        // On Windows the disconnect can be handled before the worker's final 'drained'
        // acknowledgement. Decide after pending IPC messages have been delivered.
        setImmediate(() => {
          if (!worker.drained && !shuttingDown) onLog('IPC disconnected while retiring a remote worker.');
        });
      }
    });
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      chunk = require('../clean').clean(chunk);
      if (!candidate && worker === current && !worker.discarded) onDetail(chunk);
      else if (worker === current && !worker.discarded) onDetail(chunk);
      else if (worker.stderrTail.length < 4000) worker.stderrTail = (worker.stderrTail + chunk).slice(0, 4000);
    });
    child.on('message', message => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'ready') {
        worker.ready = true;
        worker.tracksWork = message.tracksWork === true;
        worker.version = typeof message.version === 'string' ? message.version : null;
        if (Number.isSafeInteger(message.pid)) worker.pid = message.pid;
        worker.onReady?.();
      } else if (message.type === 'runs') {
        const count = Number.isSafeInteger(message.count) && message.count >= 0 ? message.count : Infinity;
        // A legacy probe counts runs only. A pending request can still start one.
        if (count !== Infinity && (count > 0 || worker.tracksWork || !worker.inflight.size)) {
          worker.work = count;
        }
        worker.onRuns?.(count);
      } else if (message.type === 'settled') {
        worker.unsettled.delete(message.reqId);
        if (Number.isSafeInteger(message.count) && message.count >= 0) worker.work = message.count;
      } else if (message.type === 'drained') {
        worker.drained = true;
        worker.work = 0;
        worker.unsettled.clear();
      } else if (message.type === 'progress') {
        const pending = worker.inflight.get(message.reqId);
        pending?.onProgress?.(message.token, message.id, message.message);
      } else if (message.type === 'response') {
        const pending = worker.inflight.get(message.reqId);
        if (!pending) return;
        worker.inflight.delete(message.reqId);
        pending.resolve(message);
      }
    });
    worker.closed = new Promise(resolve => child.once('close', code => {
      worker.exited = true;
      clearTimeout(worker.retireTimer);
      worker.onRuns?.(0);
      workers.delete(worker);
      resolve(code ?? 1);
    }));
    worker.closed.then(() => workerClosed(worker));
    workers.add(worker);
    return worker;
  }

  function forceStop(worker, grace = killAfter) {
    if (worker.exited) return;
    worker.forceStopping = true;
    const failed = error => {
      if (error && worker.discarded && !shuttingDown) logIpcError('stop', error);
    };
    if (worker.child.connected) {
      try { worker.child.send({ type: 'stop' }, failed); }
      catch (error) { failed(error); }
    }
    const kill = setTimeout(() => {
      if (!worker.exited) {
        try { worker.child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }, grace);
    kill.unref();
    worker.closed.then(() => clearTimeout(kill));
  }

  function logIpcError(action, error) {
    onLog(`could not send remote worker ${action} message (${error.code ?? 'unknown'}).`);
  }

  function retire(worker) {
    worker.discarded = true;
    const retiredAt = performance.now();
    let misses = 0;
    const schedule = wait => {
      worker.retireTimer = setTimeout(() => { void reap(); }, wait);
      worker.retireTimer.unref();
    };
    async function reap() {
      if (worker.exited || shuttingDown) return;
      const count = await activeRuns(worker);
      if (worker.exited || shuttingDown) return;
      misses = count === Infinity ? misses + 1 : 0;
      // A missing reply can also mean a busy worker. Keep any worker that may still own work.
      const settled = !worker.unsettled.size && !worker.inflight.size;
      // Used legacy workers disconnect themselves after draining. The front does
      // not disconnect them on a failed retire send, since that would cancel work.
      const legacyDrained = !worker.tracksWork && worker.retireSent && worker.retiredDisconnected;
      const confirmedIdle = settled && (count === 0 || worker.drained || legacyDrained);
      const knownIdle = worker.work === 0 && settled;
      // Legacy probes count runs separately from requests. Require a fresh zero before
      // timing out an unanswered request, which may have started a run since the last probe.
      const legacyTimedOut = !worker.tracksWork && count === 0 && worker.inflight.size > 0 &&
        performance.now() - retiredAt >= legacyMaxRetire;
      if (confirmedIdle || (knownIdle && misses >= 2)) {
        onLog('stopping a retired remote worker that did not exit.');
        forceStop(worker);
      } else if (legacyTimedOut) {
        onLog('stopping a retired legacy remote worker after the maximum wait.');
        forceStop(worker);
      } else {
        schedule(Math.min(retireTimeout, runsWait));
      }
    }
    schedule(retireTimeout);
    if (!worker.child.connected) {
      if (!worker.retiredDisconnected) onLog('IPC was disconnected before retiring a remote worker.');
      return;
    }
    const sent = error => {
      if (!error) {
        worker.retireSent = true;
        return;
      }
      logIpcError('retire', error);
      if (worker.child.connected && (worker.tracksWork || !worker.legacyUsed)) {
        try { worker.child.disconnect(); }
        catch (disconnectError) { onLog(`could not disconnect retired worker IPC (${disconnectError.code ?? 'unknown'}).`); }
      }
    };
    try { worker.child.send({ type: 'retire' }, sent); }
    catch (error) { sent(error); }
  }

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
      const failed = error => {
        if (!error) return;
        if (worker.discarded && !shuttingDown) logIpcError('work check', error);
        finish(Infinity);
      };
      try { worker.child.send({ type: 'runs' }, failed); }
      catch (error) { failed(error); }
    });
  }

  async function launch(stamp, { candidate = true } = {}) {
    launchFailure = undefined;
    let worker;
    try { worker = startWorker(stamp, candidate); }
    catch { return null; }
    const started = await new Promise(resolve => {
      let settled = false;
      const done = ok => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.onReady = undefined;
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), startTimeout);
      worker.onReady = () => done(true);
      worker.closed.then(() => done(false));
      if (!worker.child.connected) return done(false);
      worker.child.send({ type: 'init', ...initPayload }, error => { if (error) done(false); });
    });
    if (!started || worker.exited || shuttingDown) {
      worker.discarded = true;
      launchFailure = worker;
      try { worker.child.kill('SIGKILL'); } catch { /* already gone */ }
      return null;
    }
    if (oauthOptions) {
      try {
        const installed = loadOAuth(root);
        worker.disposeHandler = installed.dispose;
        if (installed.oauthSessionVersion !== oauthSessionVersion) {
          throw new Error('Incompatible remote sign-in state.');
        }
        const session = current?.oauth.session;
        // openHub installs TEMP write guards for this generation only. Never replace the
        // guards on the listener's connection or on a handler still serving requests.
        const { dir, mode } = initPayload.activation;
        const db = installed.hub.openHub(dir, { synthetic: mode === 'SYNTHETIC', busyTimeout: 250, recover: false });
        worker.oauthDb = db;
        worker.newer = () => installed.hub.currentVersion(db) > installed.hub.schemaVersion;
        worker.oauth = installed.createOAuth({ ...oauthOptions, db }, session);
        if (!worker.oauth.session || (session && worker.oauth.session !== session) ||
            typeof worker.oauth.handle !== 'function' || typeof worker.oauth.authenticate !== 'function' ||
            typeof worker.oauth.sync !== 'function' || typeof worker.oauth.challenge !== 'string') {
          throw new Error('Invalid remote sign-in handler.');
        }
        if (installStamp(root) !== stamp) {
          worker.discarded = true;
          forceStop(worker);
          return null;
        }
      } catch (error) {
        worker.handlerFailure = `Could not load the remote sign-in handler: ${failureDetail(error)}`;
        worker.discarded = true;
        launchFailure = worker;
        forceStop(worker);
        return null;
      }
    }
    return worker;
  }

  function workerClosed(worker) {
    for (const pending of worker.inflight.values()) pending.resolve(unavailable('front_worker_closed'));
    worker.inflight.clear();
    // A crashed current worker still owns the live sign-in session during recovery.
    if (worker !== current || shuttingDown) release(worker);
    if (worker !== current || shuttingDown || reloadPromise || broken) return;
    recover();
  }

  // The end of a worker's sign-in handler: its hub connection and what its files added to the process.
  function release(worker) {
    worker.oauthDb?.close();
    worker.disposeHandler?.();
  }

  function promote(fresh) {
    if (current?.exited) release(current);
    current = fresh;
  }

  function giveUp(stamp, failed) {
    broken = true;
    brokenStamp = stamp;
    onLog('the remote worker stopped and could not restart.');
    const detail = cause(failed);
    if (detail) onDetail(detail);
  }

  function recover() {
    if (restarting) return;
    if (clock() - lastRestart > healthyAfter) restarts = 0;
    if (restarts >= 1) return giveUp(current?.stamp);
    restarts++;
    lastRestart = clock();
    onLog('the remote worker stopped; starting it again.');
    let stamp = current?.stamp;
    const promise = (async () => {
      stamp = installStamp(root);
      const fresh = await launch(stamp, { candidate: true });
      if (shuttingDown) {
        if (fresh) forceStop(fresh);
        return;
      }
      if (fresh && !fresh.exited) {
        const changed = fresh.stamp !== current?.stamp;
        promote(fresh);
        switchedAt = clock();
        publishState({ version: fresh.version, stamp: fresh.stamp, failed_stamp: null, update_waiting: false });
        if (changed) {
          generation++;
          for (const listener of [...swapListeners]) { try { listener(); } catch { /* keep notifying */ } }
        }
      } else {
        giveUp(stamp, launchFailure);
      }
    })().catch(error => {
      if (!shuttingDown) {
        onLog(`remote worker recovery failed (${error?.code ?? 'unknown'}).`);
        giveUp(stamp);
      }
    }).finally(() => {
      if (restarting === promise) restarting = null;
    });
    restarting = promise;
  }

  function settledStamp(since) {
    if (clock() - lastCheck < checkEvery) return;
    lastCheck = clock();
    const stamp = installStamp(root);
    if (stamp === since || stamp === failedStamp) {
      seenStamp = undefined;
      waitingSince = 0;
      loggedWait = false;
      publishState({ update_waiting: false });
      return;
    }
    if (stamp !== seenStamp) {
      seenStamp = stamp;
      publishState({ update_waiting: true });
      return;
    }
    return stamp;
  }

  async function maybeRevive() {
    const stamp = settledStamp(brokenStamp);
    if (!stamp) return;
    brokenStamp = stamp;
    const fresh = await launch(stamp, { candidate: true });
    if (shuttingDown) {
      if (fresh) forceStop(fresh);
      return;
    }
    if (!fresh || fresh.exited) {
      onLog('the updated server did not start either.');
      const detail = cause(launchFailure);
      if (detail) onDetail(detail);
      return;
    }
    const old = current;
    promote(fresh);
    switchedAt = clock();
    if (old && !old.exited) retire(old);
    broken = false;
    restarts = 0;
    generation++;
    publishState({ version: fresh.version, stamp: fresh.stamp, failed_stamp: null, update_waiting: false });
    onLog(fresh.version ? `the updated server started (version ${fresh.version}).` : 'the updated server started.');
    for (const listener of [...swapListeners]) { try { listener(); } catch { /* keep notifying */ } }
  }

  function maybeReload() {
    if (shuttingDown || !current || restarting) return Promise.resolve();
    if (reloadPromise) return reloadPromise;
    const promise = (async () => {
      if (broken) {
        await maybeRevive();
        return;
      }
      const stale = current.newer?.();
      const stamp = stale ? installStamp(root) : settledStamp(current.stamp);
      if (!stamp || stamp === failedStamp) return;
      if (!waitingSince) waitingSince = clock();
      publishState({ update_waiting: true });
      const runs = await activeRuns(current);
      if (shuttingDown) return;
      if (current.exited) {
        if (reloadPromise === promise) reloadPromise = null;
        recover();
        if (restarting) await restarting;
        return;
      }
      const timedOut = clock() - waitingSince >= maxWait;
      if (!stale && !timedOut && (runs > 0 || current.inflight.size > 0)) {
        if (runs > 0 && !loggedWait) {
          loggedWait = true;
          onLog('an update is waiting for active runs to finish.');
        }
        return;
      }
      if (timedOut && runs > 0) {
        onLog('waited the maximum time for active runs; switching new requests to the updated server.');
      }
      const fresh = await launch(stamp, { candidate: true });
      if (shuttingDown) {
        if (fresh) forceStop(fresh);
        return;
      }
      if (!fresh || fresh.exited) {
        if (current.exited) {
          if (reloadPromise === promise) reloadPromise = null;
          recover();
          if (restarting) await restarting;
          return;
        }
        failedStamp = stamp;
        seenStamp = undefined;
        waitingSince = 0;
        loggedWait = false;
        publishState({ update_waiting: false, failed_stamp: stamp });
        if (stale) return onLog(require('../hub/store').restarting);
        onLog('the updated server did not start, so the running one stays in use.');
        const detail = cause(launchFailure);
        if (detail) onDetail(detail);
        return;
      }
      const old = current;
      promote(fresh);
      switchedAt = clock();
      generation++;
      restarts = 0;
      seenStamp = undefined;
      failedStamp = undefined;
      waitingSince = 0;
      loggedWait = false;
      publishState({ version: fresh.version, stamp: fresh.stamp, failed_stamp: null, update_waiting: false });
      onLog(fresh.version && fresh.version !== old.version
        ? `switched to updated server (version ${fresh.version}).`
        : 'switched to updated server.');
      if (!old.exited) retire(old);
      for (const listener of [...swapListeners]) { try { listener(); } catch { /* keep notifying */ } }
    })().catch(error => {
      if (shuttingDown) return;
      onLog(`remote worker update check failed (${error?.code ?? 'unknown'}).`);
      if (current.exited && !broken) recover();
    }).finally(() => {
      if (reloadPromise === promise) reloadPromise = null;
    });
    reloadPromise = promise;
    return promise;
  }

  async function start() {
    const stamp = installStamp(root);
    const worker = await launch(stamp, { candidate: false });
    if (!worker || worker.exited) {
      const detail = cause(launchFailure).trim();
      throw new Error('Could not start the remote MCP worker.' + (detail ? ' ' + detail : ''));
    }
    current = worker;
    publishState({ version: worker.version, stamp: worker.stamp, failed_stamp: null, update_waiting: false });
    pollTimer = setInterval(() => { void maybeReload(); }, Math.max(checkEvery, 50));
    pollTimer.unref();
    return { version: worker.version, stamp: worker.stamp, pid: worker.pid };
  }

  async function prepare() {
    if (restarting) await restarting;
    if (!shuttingDown) await maybeReload();
    if (restarting) await restarting;
  }

  async function dispatch(payload, { signal, onProgress } = {}) {
    if (restarting) await restarting;
    const worker = current;
    if (shuttingDown || broken || !worker || worker.exited || !worker.child.connected) return unavailable('front_no_worker');
    const reqId = ++nextReqId;
    return await new Promise(resolve => {
      let settled = false;
      const finish = reply => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        worker.inflight.delete(reqId);
        resolve(reply);
      };
      const onAbort = () => {
        if (!worker.exited && worker.child.connected) worker.child.send({ type: 'hangup', reqId }, () => {});
      };
      if (signal?.aborted) {
        finish(unavailable('front_aborted'));
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.inflight.set(reqId, { resolve: finish, onProgress });
      if (worker.tracksWork) worker.unsettled.add(reqId);
      // Older workers cancel on IPC disconnect and cannot acknowledge when each request settles.
      else {
        worker.legacyUsed = true;
        worker.work = Infinity;
      }
      const failedSend = error => {
        if (!error) return;
        worker.unsettled.delete(reqId);
        finish(unavailable('front_send_failed'));
      };
      try { worker.child.send({ type: 'request', reqId, ...payload }, failedSend); }
      catch (error) { failedSend(error); }
    });
  }

  function stop() {
    if (stopPromise) return stopPromise;
    shuttingDown = true;
    if (current?.exited) release(current);
    clearInterval(pollTimer);
    pollTimer = null;
    stopPromise = (async () => {
      for (const worker of [...workers]) forceStop(worker);
      await Promise.all([...workers].map(worker => worker.closed));
    })();
    return stopPromise;
  }

  return {
    start,
    prepare,
    dispatch,
    stop,
    checkNow: maybeReload,
    onSwap: listener => { swapListeners.add(listener); return () => swapListeners.delete(listener); },
    get stale() { return current?.newer?.(); },
    get oauth() { return current?.oauth; },
    get generation() { return generation; },
    get version() { return current?.version ?? null; },
    get stamp() { return current?.stamp ?? null; },
    get updateWaiting() { return Boolean(published.update_waiting); },
    // Milliseconds since the worker was last replaced, or null if it never was.
    get lastSwitchMsAgo() { return switchedAt === null ? null : Math.max(0, clock() - switchedAt); }
  };
}

module.exports = { createRemoteFront, workerCommand, loadOAuth };
