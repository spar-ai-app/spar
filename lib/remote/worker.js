'use strict';

// Worker process for spar remote start. Runs the MCP tool handler from the installed code on disk
// so the front process can swap in a fresh worker on code updates without dropping the HTTP
// listener, tunnel, Tailscale Funnel, or OAuth sessions.

const { performance } = require('node:perf_hooks');
const { openHub } = require('../hub/store');
const { startCleaner } = require('../hub/run-keep');
const { upgradeTeller } = require('../hub/front-common');
const { storage } = require('./state');
const tunnel = require('./tunnel');
const { operationLock, readDeadline, sendBusy, maxResponse, createMcpHandler, acceptsMedia, errorClassName } = require('./bridge');

if (process.env.SPAR_REMOTE_WORKER !== '1' || typeof process.send !== 'function') {
  process.stderr.write('spar remote worker must be started by the remote front process.\n');
  process.exit(2);
}
delete process.env.SPAR_REMOTE_WORKER;

const stops = new Set();
const inflight = new Map();
let store;
let db;
let handler;
let stopCleaner = () => {};
let retiring = false;
let stopping = false;
let exited = false;
let retireTimer;

function sendIpc(message) {
  if (process.connected) process.send(message, () => {});
}

function finishExit() {
  if (exited) return;
  exited = true;
  void stopCleaner();
  clearInterval(retireTimer);
  try { db?.close(); } catch { /* already closed */ }
  if (process.connected) {
    try { process.disconnect(); } catch { /* already disconnected */ }
  }
}

function maybeFinishRetire() {
  if (!retiring || exited || inflight.size || stops.size) return;
  exited = true;
  void stopCleaner();
  clearInterval(retireTimer);
  try { db?.close(); } catch { /* already closed */ }
  if (!process.connected) {
    process.exit(0);
    return;
  }
  const done = error => {
    if (process.connected) {
      try { process.disconnect(); } catch { /* already disconnected */ }
    }
    if (error) process.exit(0);
  };
  try { process.send({ type: 'drained' }, done); }
  catch (error) { done(error); }
}

function retire() {
  retiring = true;
  maybeFinishRetire();
  if (!exited && !retireTimer) retireTimer = setInterval(maybeFinishRetire, 100);
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const cancel of [...stops]) {
    try { cancel(); } catch { /* already stopped */ }
  }
  for (const controller of inflight.values()) controller.abort();
  finishExit();
}

const locked = (work, end) => operationLock(store, work, end, () => !stopping);

function initialize(message) {
  const { activation, setup, identity, realIdentity, allowGlobal = false, boundProject } = message;
  store = storage();
  // An upgrade blocks this process, so the front is told before each piece of work and gives it longer,
  // and told again when the piece is over. A front that gives no pipe for that is not written to.
  const hubOptions = { onUpgrade: message.upgradePipe ? upgradeTeller() : undefined, retrySince: message.retrySince };
  if (activation.mode === 'RUNS') {
    db = openHub(activation.dir, { ...hubOptions, busyTimeout: 250 });
  } else if (activation.mode === 'PRIVATE') {
    ({ db } = store.openPrivate(setup.hub, setup.project, setup.checkpointWrite, true, setup.allProjects, hubOptions));
  } else {
    ({ db } = store.openSynthetic(activation.dir, false, hubOptions));
  }
  const checkPrivate = () => {
    if (JSON.stringify(store.setup()) !== JSON.stringify(setup)) throw new Error('Private setup changed.');
    tunnel.checkFiles(store, setup);
    const current = store.realIdentity(setup.hub);
    if (current.dev !== setup.hubIdentity.dev || current.ino !== setup.hubIdentity.ino) {
      throw new Error('The private hub changed. Reset and run spar remote setup.');
    }
  };
  const checkRuns = () => {
    const current = store.realIdentity(activation.dir);
    if (current.dev !== realIdentity.dev || current.ino !== realIdentity.ino) throw new Error('Run ledger changed.');
  };
  handler = createMcpHandler({
    activation, db, identity, store, checkPrivate, allowGlobal, checkRuns, stops, boundProject, listChanged: true
  });
  // The test hub of a synthetic bridge holds nobody's runs.
  if (activation.mode !== 'SYNTHETIC') stopCleaner = startCleaner(() => db);
  sendIpc({ type: 'ready', version: handler.version, pid: process.pid, tracksWork: true });
  require('../connector-probe').startProbeChecks();
}

async function handleRequest(message) {
  const { reqId, clientId, raw, accept = '', acceptsSse = false, protocolVersion = null, elapsedMs = 0, listChangedSent = false } = message;
  if (!handler || stopping || retiring) {
    // The code tells the bridge why: the audit records it with the 503.
    const site = retiring ? 'worker_refused_retiring' : stopping ? 'worker_refused_stopping' : 'worker_refused_not_ready';
    sendIpc({ type: 'response', reqId, status: 503, body: 'Remote service unavailable.', headers: {}, validated: false, unavailable: site });
    sendIpc({ type: 'settled', reqId, count: inflight.size + stops.size });
    return;
  }
  const hangup = new AbortController();
  inflight.set(reqId, hangup);
  const arrived = Math.min(performance.now() - Math.max(0, Number(elapsedMs) || 0),
    (message.arrivedAt ?? Infinity) - performance.timeOrigin);
  const deadline = readDeadline(raw, arrived);
  let replied = false;
  let progressSent = 0;
  let streaming = Boolean(listChangedSent);
  let negotiatedVersion = null;

  // failure is { site, errorClass } when the worker itself answers 503 (a reason code and an error class name).
  const send = (status, body, headers = {}, failure) => {
    if (replied) return;
    if (status !== 503 && performance.now() >= deadline && sendBusy(send, raw, 'worker_exception', true)) return;
    replied = true;
    let active = true;
    let inactiveClass;
    if (status < 400) {
      try { active = handler.active(); } catch (error) { active = false; inactiveClass = errorClassName(error); }
    }
    if (!active) {
      sendIpc({
        type: 'response', reqId, status: 503, body: 'Remote service unavailable.',
        headers: { Connection: 'close' }, validated: false, unavailable: 'worker_inactive',
        ...(inactiveClass && { errorClass: inactiveClass })
      });
      return;
    }
    sendIpc({
      type: 'response', reqId, status, body, headers, negotiatedVersion, validated: status < 400,
      ...(failure && { unavailable: failure.site, ...(failure.errorClass && { errorClass: failure.errorClass }) })
    });
  };
  const json = (status, data, headers) => {
    const body = JSON.stringify(data);
    if (Buffer.byteLength(body) > maxResponse) return send(500, 'Response too large.');
    return send(status, body, { 'Content-Type': 'application/json', ...headers });
  };
  const progress = acceptsSse ? (token, id) => text => {
    if (hangup.signal.aborted || replied || stopping) return;
    try { if (!handler.active()) return; } catch { return; }
    streaming = true;
    progressSent++;
    sendIpc({ type: 'progress', reqId, token, id, message: text });
  } : undefined;
  const transportAudit = () => {
    const media = [];
    if (acceptsMedia(accept, 'application/json')) media.push('json');
    if (acceptsSse) media.push('sse');
    return {
      accept: media.join('+') || (accept.trim() ? 'other' : 'none'),
      protocol_version: protocolVersion,
      response: streaming ? 'sse' : 'json',
      progress_sent: progressSent
    };
  };

  try {
    const outcome = await locked(() => {
      const config = handler.activeConfig();
      const client = config.clients.find(item => item.id === clientId && item.approved && !item.revoked);
      if (!client) return json(401, { error: 'invalid_token' });
      return handler.handle(client, raw, config, send, json, hangup.signal, arrived, progress, transportAudit, {
        onBusy: () => sendBusy(send, raw, 'worker_exception'),
        onInitialize: version => { negotiatedVersion = version; }
      });
    }, deadline);
    if (typeof outcome?.afterLock === 'function') await outcome.afterLock(locked);
    else await outcome;
  } catch (error) {
    if (error.code === 'REMOTE_BUSY' && sendBusy(send, raw, 'worker_exception')) return;
    send(503, 'Remote service unavailable.', {}, { site: 'worker_exception', errorClass: errorClassName(error) });
  } finally {
    inflight.delete(reqId);
    if (!replied) send(503, 'Remote service unavailable.', {}, { site: 'worker_no_reply' });
    sendIpc({ type: 'settled', reqId, count: inflight.size + stops.size });
    maybeFinishRetire();
  }
}

process.on('message', message => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'init') {
    try { initialize(message); }
    catch (error) {
      process.stderr.write(require('../clean').clean(error?.stack || error?.message || String(error)) + '\n');
      shutdown();
      process.exit(1);
    }
    return;
  }
  if (message.type === 'request') { void handleRequest(message); return; }
  if (message.type === 'hangup') { inflight.get(message.reqId)?.abort(); return; }
  if (message.type === 'runs') { sendIpc({ type: 'runs', count: inflight.size + stops.size }); return; }
  if (message.type === 'retire') { retire(); return; }
  if (message.type === 'stop') shutdown();
});

process.on('disconnect', () => { if (!exited) retire(); });
for (const signal of tunnel.stopSignals) process.on(signal, shutdown);
