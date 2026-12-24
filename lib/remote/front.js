'use strict';

// Front-side worker manager for spar remote start. Keeps the HTTP listener, tunnel or Tailscale
// Funnel, and OAuth sessions in the front process while swapping in a fresh worker process when
// spar's installed code changes on disk.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { oauthSessionVersion } = require('./oauth');
const { spawn } = require('node:child_process');
const { installStamp } = require('../hub/mcp-front');
// Everything the running front may need after an install is loaded here, never later: a file read then
// would be the new version among old ones.
const { redactor } = require('../hub/matches');
const { restarting: hubRestarting } = require('../hub/store');
const { clean } = require('../clean');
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

const unreadable = 'no readable diagnosis';

// What a candidate said, made safe for the log: no secret, the home folder shortened, no control signs.
function safeText(value) {
  let text = clean(String(value));
  const home = os.homedir();
  // A real path and a path inside JSON are spellings of the same folder.
  const spellings = [home, home.replaceAll('\\', '/'), home.replaceAll('\\', '\\\\')];
  try { spellings.unshift(fs.realpathSync(home)); } catch { /* the plain spelling is enough then */ }
  if (home.length > 1) for (const spelling of spellings) text = text.replaceAll(spelling, '~');
  return redactor()(text);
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

// The same for an error caught in the front, where a new handler is loaded.
function failureDetail(error) {
  try {
    const lines = String(error?.stack ?? '').split('\n');
    const where = (lines[0] && !lines[0].startsWith(error?.name ?? 'Error') ? lines[0] : lines.find(line => /^\s+at /.test(line))) ?? '';
    const message = safeText(error?.message ?? error).split('\n')[0];
    return [message, safeText(where)].map(short).filter(Boolean).join(' | ');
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
// A candidate that said it is upgrading its data is blocked until that is done.
const defaultUpgradeTimeout = 30 * 60 * 1000;
// A new version that did not start is tried again after this long, then twice as long each time.
const firstRetry = 30_000;
const longestRetry = 15 * 60 * 1000;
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
  const upgradeTimeout = Math.min(envMs('SPAR_REMOTE_UPGRADE_MS', defaultUpgradeTimeout, 100), 2 ** 31 - 1);
  const maxWait = envMs('SPAR_REMOTE_MAX_WAIT_MS', defaultMaxWait, 0);
  const retireTimeout = Math.min(envMs('SPAR_REMOTE_RETIRE_MS', defaultRetireTimeout, 100), 2 ** 31 - 1);
  const legacyMaxRetire = Math.max(retireTimeout * 2, maxWait);

  const overran = then => `the updated server was still updating its data after ${Math.round(upgradeTimeout / 1000)} seconds, ` +
    `so it was stopped and ${then}. It is not tried again until spar is installed again or restarted.`;
  // Said after a swap is complete. The version is what a worker sent; nothing here may throw.
  const logSwap = (what, version) => {
    let named = '';
    try { if (version) named = ` (version ${safeText(version)})`; } catch { /* said without it */ }
    try { onLog(`${what}${named}.`); } catch { /* the swap stands */ }
  };
  const stays = 'the running one stays in use';
  const nothing = 'nothing is serving';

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
  let failed; // { stamp, tries, nextAt, since, healedAt }: the install that last did not start
  let superseded = false;
  let waitUntil = null; // while a candidate starts: how long requests wait for it, all of them together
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
    const line = worker?.handlerFailure ?? (worker?.stderrTail ? diagnosis(worker.stderrTail) : '');
    return line ? `  ${line}\n` : '';
  }

  // Records a try of this install that did not start. True for the first of a row, the one that is logged.
  // A candidate stopped at the upper limit is not tried again: that would cut the same upgrade short again.
  function noteFailure(stamp, worker) {
    // After it ran well for a while, a new failure of the same files starts over.
    const again = failed?.stamp === stamp && !(clock() - failed.healedAt > healthyAfter);
    const tries = again ? failed.tries + 1 : 1;
    const nextAt = worker?.overran ? Infinity : clock() + Math.min(firstRetry * 2 ** (tries - 1), longestRetry);
    failed = { stamp, tries, nextAt, since: again ? failed.since : worker?.startedAt ?? Date.now() };
    return !again;
  }

  const held = stamp => failed?.stamp === stamp && clock() < failed.nextAt;

  function startWorker(stamp, candidate) {
    const { file, args } = workerCommand(root);
    const child = spawn(file, args, {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc', 'pipe'],
      windowsHide: true,
      env: { ...process.env, SPAR_REMOTE_WORKER: '1' }
    });
    const worker = {
      child, stamp, startedAt: Date.now(), ready: false, version: null, pid: child.pid ?? null,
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
      chunk = afterCutLine(worker, clean(chunk));
      if (!chunk) return;
      if (!candidate && worker === current && !worker.discarded) onDetail(chunk);
      else if (worker === current && !worker.discarded) onDetail(chunk);
      else keepOutput(worker, chunk);
    });
    // The worker says on a pipe of its own when a piece of upgrade work starts and ends.
    let unread = '';
    child.stdio?.[4]?.setEncoding('utf8').on('data', chunk => {
      const lines = (unread + chunk).split('\n');
      unread = lines.pop();
      for (const line of lines) {
        if (line === 'upgrading' || line === 'upgraded') worker.onUpgrade?.(line === 'upgrading');
      }
    }).on('error', () => { /* it closes with the worker */ });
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

  async function launch(stamp, options) {
    waitUntil = performance.now() + startTimeout;
    try { return await startCandidate(stamp, options); }
    finally { waitUntil = null; }
  }

  async function startCandidate(stamp, { candidate = true } = {}) {
    launchFailure = undefined;
    superseded = false;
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
        worker.onUpgrade = undefined;
        resolve(ok);
      };
      let timer = setTimeout(() => done(false), startTimeout);
      // Killing a candidate that upgrades would undo the upgrade, so each piece of upgrade work is let
      // finish up to the upper limit. The running worker serves meanwhile. A hang before, between or after
      // the pieces gets the ordinary start limit again, and is an ordinary failure.
      worker.onUpgrade = busy => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (busy) worker.overran = true;
          done(false);
        }, busy ? upgradeTimeout : startTimeout);
      };
      worker.onReady = () => done(true);
      worker.closed.then(() => done(false));
      if (!worker.child.connected) return done(false);
      // Another try of an install that did not start keeps no further backup of the data if it fails again.
      const retry = failed?.stamp === stamp ? { retrySince: failed.since } : {};
      worker.child.send({ type: 'init', ...initPayload, upgradePipe: true, ...retry }, error => { if (error) done(false); });
    });
    if (!started || worker.exited || shuttingDown) {
      worker.discarded = true;
      worker.forceStopping = true; // killed here, so its IPC closing is no news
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
          superseded = true;
          worker.discarded = true;
          forceStop(worker);
          return null;
        }
      } catch (error) {
        // Stop it first: what follows only describes the failure.
        worker.discarded = true;
        launchFailure = worker;
        forceStop(worker);
        // Files that changed while they were read say nothing about the new version.
        try { superseded = installStamp(root) !== stamp; }
        catch { /* then it counts as a failure of this install, and is tried again */ }
        worker.handlerFailure = `Could not load the remote sign-in handler: ${failureDetail(error)}`;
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

  function giveUp(stamp, worker) {
    broken = true;
    brokenStamp = stamp;
    noteFailure(stamp, worker);
    onLog(worker?.overran ? `the remote worker stopped. ${overran(nothing)}`
      : 'the remote worker stopped and could not restart. It is tried again by itself.');
    const detail = cause(worker);
    if (detail) onDetail(detail);
  }

  function recover() {
    if (restarting) return;
    // An upgrade of these files was already stopped at the upper limit, while the worker that ended here
    // was still serving. A restart would run it again and cut it short again.
    let installed, unread;
    try { installed = installStamp(root); }
    catch (error) { unread = error; }
    if (!unread && failed?.stamp === installed && failed.nextAt === Infinity) {
      broken = true;
      brokenStamp = installed;
      onLog(`the remote worker stopped. ${overran(nothing)}`);
      return;
    }
    if (clock() - lastRestart > healthyAfter) restarts = 0;
    if (restarts >= 1) return giveUp(current?.stamp);
    restarts++;
    lastRestart = clock();
    onLog('the remote worker stopped; starting it again.');
    let stamp = current?.stamp;
    const promise = (async () => {
      if (unread) throw unread;
      stamp = installed;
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
    if (stamp === since || held(stamp)) {
      seenStamp = undefined;
      waitingSince = 0;
      loggedWait = false;
      publishState({ update_waiting: false });
      return;
    }
    // An install due for another try was already read the same twice.
    if (stamp === failed?.stamp) return stamp;
    if (stamp !== seenStamp) {
      seenStamp = stamp;
      publishState({ update_waiting: true });
      return;
    }
    return stamp;
  }

  async function maybeRevive() {
    // The install that did not start is tried again when its pause is over.
    const stamp = settledStamp(failed?.stamp === brokenStamp ? undefined : brokenStamp);
    if (!stamp) return;
    const fresh = await launch(stamp, { candidate: true });
    // Files that changed while it started leave the last failed install as it was, to be tried.
    if (!superseded) brokenStamp = stamp;
    if (shuttingDown) {
      if (fresh) forceStop(fresh);
      return;
    }
    if (!fresh || fresh.exited) {
      if (superseded) return;
      const first = noteFailure(stamp, launchFailure);
      if (launchFailure?.overran) return onLog(overran(nothing));
      if (!first) return;
      onLog('the updated server did not start either. It is tried again by itself.');
      const detail = cause(launchFailure);
      if (detail) onDetail(detail);
      return;
    }
    const old = current;
    promote(fresh);
    switchedAt = clock();
    // The tries stay counted, so a worker that crashes again and again is started ever more rarely.
    if (failed?.stamp === stamp) failed.healedAt = clock();
    else failed = undefined;
    if (old && !old.exited) retire(old);
    broken = false;
    restarts = 0;
    generation++;
    publishState({ version: fresh.version, stamp: fresh.stamp, failed_stamp: null, update_waiting: false });
    for (const listener of [...swapListeners]) { try { listener(); } catch { /* keep notifying */ } }
    logSwap('the updated server started', fresh.version);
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
      if (!stamp || held(stamp)) return;
      const retrying = failed?.stamp === stamp;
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
        if (runs > 0 && !loggedWait && !retrying) {
          loggedWait = true;
          onLog('an update is waiting for active runs to finish.');
        }
        return;
      }
      if (timedOut && runs > 0 && !retrying) {
        onLog('waited the maximum time for active runs; switching new requests to the updated server.');
      }
      const fresh = await launch(stamp, { candidate: true });
      if (shuttingDown) {
        if (fresh) forceStop(fresh);
        return;
      }
      if (!fresh || fresh.exited) {
        // Noted before a crash restart looks, when the old worker ended meanwhile.
        if (current.exited && launchFailure?.overran) noteFailure(stamp, launchFailure);
        if (current.exited) {
          if (reloadPromise === promise) reloadPromise = null;
          recover();
          if (restarting) await restarting;
          return;
        }
        seenStamp = undefined;
        waitingSince = 0;
        loggedWait = false;
        // Newer files landed while it started. They are read next; nothing failed.
        if (superseded) return;
        const first = noteFailure(stamp, launchFailure);
        publishState({ update_waiting: false, failed_stamp: stamp });
        if (launchFailure?.overran) return onLog(overran(stays));
        if (!first) return;
        if (stale) return onLog(hubRestarting);
        onLog('the updated server did not start, so the running one stays in use. It is tried again by itself.');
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
      failed = undefined;
      waitingSince = 0;
      loggedWait = false;
      publishState({ version: fresh.version, stamp: fresh.stamp, failed_stamp: null, update_waiting: false });
      if (!old.exited) retire(old);
      for (const listener of [...swapListeners]) { try { listener(); } catch { /* keep notifying */ } }
      logSwap('switched to updated server', fresh.version !== old.version ? fresh.version : null);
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

  // Requests wait for a new worker only until the time a usual start takes is over, counted once for the
  // candidate. A longer upgrade goes on by itself, and they are answered by the worker there is.
  function soon(promise) {
    const wait = waitUntil === null ? startTimeout : Math.max(0, waitUntil - performance.now());
    let timer;
    return Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, wait); })])
      .finally(() => clearTimeout(timer));
  }

  async function prepare() {
    if (restarting) await soon(restarting);
    if (!shuttingDown) await soon(maybeReload());
    if (restarting) await soon(restarting);
  }

  async function dispatch(payload, { signal, onProgress } = {}) {
    if (restarting) await soon(restarting);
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
