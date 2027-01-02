'use strict';

const http = require('node:http');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { transaction, now, ambiguousProject, matchGrantedProject, restarting, refusal } = require('../hub/store');
const { redactor } = require('../hub/matches');
const { getProject } = require('../hub/continuity');
const { createTools } = require('../hub/mcp-tools');
const { busyError, faultText, logDatabaseError } = require('../hub/mcp-errors');
const searchProcess = require('../hub/search-process');
const readCheck = require('./read-check');
const { historyGrant } = require('../hub/search');
const { websyncNotices } = require('../websync-status');
const { howLong } = require('../reset-time');
const { callTool, versions } = require('../hub/mcp');
const { explicitRunWait, maxResponse, progressBudget } = require('../hub/run-status');
const { createOAuth } = require('./oauth');
const { displayClientString, remoteApps } = require('./state');
const { instructions, canSave, grantArgument, historyScope, runScope, runTools, selectProject, refuse } = require('../hub/runs');
const { remoteImages, imageToolName, imagePollName, imageDailyCap, imageOptIn } = require('../hub/image-tool');
const { runAccessName } = require('../hub/run-access');
const { addMailboxTools } = require('../hub/mailbox-tools');
const { version } = require('../../package.json');

const routes = new Map([
  ['/mcp', ['POST', 'GET']],
  ['/register', ['POST']],
  ['/authorize', ['GET', 'POST']],
  ['/token', ['POST']],
  ['/revoke', ['POST']],
  ['/.well-known/oauth-protected-resource', ['GET']],
  ['/.well-known/oauth-protected-resource/mcp', ['GET']],
  ['/.well-known/oauth-authorization-server', ['GET']]
]);
const checkpointWrite = 'spar_create_checkpoint';
const readTools = new Set([
  'spar_health', 'spar_enterprise_context',
  'spar_list_projects', 'spar_get_project', 'spar_list_conversations', 'spar_get_conversation',
  'spar_search_history', 'spar_get_messages', 'spar_search_memory', 'spar_get_memory',
  'spar_resume_context', 'spar_get_checkpoint', 'spar_get_working_state',
  'spar_list_project_files', 'spar_search_project_files', 'spar_read_project_file'
]);
const maxBody = 64 * 1024;
// Bound authenticated run requests, including 32 escaped paths and a 32,000-character task.
const maxRunBody = 272 * 1024;
const longTaskTools = new Set(['spar_run', 'spar_plan_run', 'spar_start_run']);
function acceptsMedia(accept, mediaType) {
  return accept.split(',').some(range => {
    const [type, ...parameters] = range.split(';').map(part => part.trim());
    if (type.toLowerCase() !== mediaType) return false;
    const quality = parameters.find(part => /^q\s*=/i.test(part));
    if (quality === undefined) return true;
    const value = quality.slice(quality.indexOf('=') + 1).trim();
    return /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value) && Number(value) > 0;
  });
}

function auditClientString(value) {
  return typeof value === 'string'
    ? displayClientString(value.replace(/spar_(?:access|refresh|code|csrf)_[a-f0-9]{48}/gi, '[redacted]'), 100)
    : null;
}

// Run tools that can wait for a run, and so send progress.
const waitTools = new Set(['spar_run', 'spar_consult', 'spar_plan_run', 'spar_start_run', 'spar_get_run']);
// maxResponse is spar's own byte ceiling. The 16 Dec audit has no get_run_result
// call, and the largest such success in the audit (35,116 bytes) only proves
// serialization. The "502" in remote-start.log is part of an approval ID.
// The known timeout is res.destroy() at 55 s below (run waits stop at 50 s).
// To isolate a gateway failure, replay identical synthetic responses directly
// and via Funnel, varying bytes at fixed latency, then latency around 55 s at
// fixed size. Compare HTTP status, elapsed time, received bytes and worker exits.
const maxConcurrent = 16;
const maxWaits = maxConcurrent - 4;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const toolError = text => ({ isError: true, content: [{ type: 'text', text }] });
const denied = 'Tool request invalid, unavailable or access denied.';
const staleToolsNote = "Note for the user: spar's tools changed since this chat app loaded them, so some options are missing. To fix it, open this app's connector settings for spar and choose Refresh tool list (or disconnect and reconnect spar).";
const staleNudgeCooldown = 6 * 60 * 60 * 1000;

// Why the connector answered 503. The audit keeps one of these fixed codes and never a message.
const unavailableSites = new Set([
  'bridge_inactive', 'bridge_stream_error', 'bridge_exception', 'bridge_not_ready', 'bridge_limit', 'bridge_stream_limit', 'bridge_unlabelled',
  'front_no_worker', 'front_aborted', 'front_send_failed', 'front_worker_closed',
  'worker_refused_retiring', 'worker_refused_stopping', 'worker_refused_not_ready',
  'worker_inactive', 'worker_exception', 'worker_no_reply', 'worker_unreported'
]);
const maxUnavailableAudits = 60;
const className = name => typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) ? name : 'Error';
const bridgeErrorCodes = new Set([
  'ENOENT', 'EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE', 'ECONNRESET', 'EPIPE', 'ERR_INVALID_URL',
  'ERR_SQLITE_ERROR', 'ERR_STREAM_DESTROYED', 'ERR_HTTP_HEADERS_SENT', 'ERR_IPC_CHANNEL_CLOSED'
]);

function bridgeErrorDetails(error) {
  const code = error?.code;
  const result = code === 'ERR_SQLITE_ERROR' ? error.errcode : undefined;
  return {
    error_code: bridgeErrorCodes.has(code) ? code : 'other',
    ...(Number.isSafeInteger(result) && { sqlite_code: result })
  };
}

const errorClassName = error => className(error?.constructor?.name);

// The JSON-RPC method of a request body, for the audit. Unknown when the body was not read or not JSON-RPC.
function rpcMethodName(raw) {
  let method;
  try {
    const parsed = JSON.parse(raw);
    method = Array.isArray(parsed) ? parsed[0]?.method : parsed?.method;
  } catch { return 'unknown'; }
  if (typeof method !== 'string') return 'unknown';
  return /^[A-Za-z0-9_./-]{1,64}$/.test(method) ? method : 'other';
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(item => item === undefined ? 'null' : canonicalJson(item)).join(',') + ']';
  if (object(value)) {
    return '{' + Object.keys(value).sort().flatMap(key =>
      value[key] === undefined ? [] : [JSON.stringify(key) + ':' + canonicalJson(value[key])]
    ).join(',') + '}';
  }
  return JSON.stringify(value);
}

function toolListFingerprint(visible) {
  const payload = [...visible]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ name, inputSchema }) => ({ name, inputSchema }));
  return createHash('sha256').update(canonicalJson(payload)).digest('hex').slice(0, 16);
}

const hasTable = (db, name) => Boolean(db.prepare(
  'SELECT 1 FROM sqlite_schema WHERE name = ? UNION ALL SELECT 1 FROM sqlite_temp_schema WHERE name = ? LIMIT 1'
).get(name, name));

const canRunPrivatelyFor = (db, mode, client) => mode === 'PRIVATE' && hasTable(db, 'connector_permissions') && Boolean(db.prepare(
  'SELECT 1 FROM connector_permissions WHERE account_id = ? AND scope = ? LIMIT 1'
).get(client.id, runScope));

function visibleToolsFromMap(db, mode, client, tools) {
  const runsOnly = mode === 'RUNS';
  const canWrite = !runsOnly && hasTable(db, 'remote_checkpoint_grants') && Boolean(db.prepare(`SELECT 1 FROM remote_checkpoint_grants w JOIN access_grants g
    ON g.provider_account_id = w.account_id AND g.project_id = w.project_id WHERE w.account_id = ? LIMIT 1`).get(client.id));
  const hideImages = (mode === 'PRIVATE' || runsOnly) && client.images !== true;
  // The run access tool only refuses here, so it is not listed.
  return [...tools]
    .filter(([name, tool]) => (canWrite || name !== checkpointWrite) && (!hideImages || (name !== imageToolName && name !== imagePollName)) && !tool.unlisted)
    .map(([name, { description, inputSchema }]) => ({
      name, description, inputSchema,
      annotations: {
        readOnlyHint: name.startsWith('spar_mailbox_')
          ? /_(list|status)$/.test(name)
          : runsOnly || runTools.has(name)
            ? /^spar_(list|get)_/.test(name)
            : name !== checkpointWrite && name !== imageToolName
      }
    }));
}

// stops is used by test/remote-reload.js, which injects fixture tools after the delete loop below.
function buildRemoteTools({ db, mode, allowGlobal = false, client, account, connector, authorizeCheckpoint, stops = new Set(), imageTools, includeDisabledImages = false, apart }) {
  const runsOnly = mode === 'RUNS';
  const privateRuns = canRunPrivatelyFor(db, mode, client);
  const privateSave = mode === 'PRIVATE' && canSave(db, client.id);
  account ??= { id: client.id, provider: 'remote', remoteApp: clientApp(client) };
  const tools = createTools(db, account, {
    remote: true, runsOnly,
    connector: connector ?? (runsOnly || privateRuns || privateSave ? {} : undefined),
    authorizeCheckpoint, runAccess: 'remote', allowGlobalHistory: allowGlobal, apart,
    // The owner's paused chat syncs reach them on the phone too (lib/websync-status.js).
    ...((mode === 'PRIVATE' || runsOnly) && { syncNotices: websyncNotices })
  });
  for (const name of tools.keys()) {
    if (!runsOnly && runTools.has(name) && !privateRuns) tools.delete(name);
    if (privateSave && name === 'spar_save_conversation') continue;
    if (!runsOnly && !readTools.has(name) && name !== checkpointWrite && !runTools.has(name) && name !== runAccessName) tools.delete(name);
  }
  // Only for an account the owner gave a role in a mailbox (spar mailbox role add).
  addMailboxTools(db, account, tools);
  if (mode === 'PRIVATE' || runsOnly) {
    const enabled = client.images === true;
    if (enabled || includeDisabledImages) {
      const { start, poll } = imageTools
        ? imageTools(enabled)
        : remoteImages(new Set(), Date.now, 1024)({ enabled, account: client.id, authorize: () => false, reserve: () => {} });
      tools.set(imageToolName, start);
      tools.set(imagePollName, poll);
    }
  }
  return tools;
}

function visibleRemoteTools({ db, mode, allowGlobal = false, client, account, tools, connector, authorizeCheckpoint, imageTools }) {
  const map = tools ?? buildRemoteTools({ db, mode, allowGlobal, client, account, connector, authorizeCheckpoint, imageTools });
  return visibleToolsFromMap(db, mode, client, map);
}

function readBody(req, res, limit) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('error', reject);
    req.on('close', () => { if (!req.complete) reject(new Error('Request closed.')); });
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > limit) {
        req.pause();
        res.once('finish', () => req.destroy());
        return resolve(null);
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const maxSseStreams = 16;
const maxClientSseStreams = 4;
const event = body => `event: message\ndata: ${body}\n\n`;
const listChangedEvent = event(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));

const appNames = new Map(Object.entries(remoteApps).flatMap(([app, aliases]) =>
  [app.toLowerCase(), ...aliases].map(name => [name, app])));
const knownApp = name => typeof name === 'string' && name.length <= 100
  ? appNames.get(name.toLowerCase()) : undefined;
const clientApp = client => knownApp(client.name) ?? knownApp(client.initializedApp) ?? 'Remote';

function readDeadline(raw, arrived) {
  let request;
  try { request = JSON.parse(raw); } catch { return Infinity; }
  return request?.method === 'tools/call' && readTools.has(request.params?.name)
    ? arrived + searchProcess.limitFor(request.params.name) : Infinity;
}

function sendBusy(send, raw, site, expired = false) {
  let id, params;
  try { ({ id, params } = JSON.parse(raw)); } catch { return false; }
  if (!(typeof id === 'string' && id.length <= 128) && !Number.isSafeInteger(id)) return false;
  const timedOut = expired && !searchProcess.isSearch(params?.name);
  const message = timedOut ? searchProcess.readTimedOut : 'spar is busy. Try again in a few seconds.';
  const headers = { 'Content-Type': 'application/json' };
  if (!timedOut) headers['Retry-After'] = '5';
  send(503, JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message } }), headers, { site });
  return true;
}

async function operationLock(store, work, deadline = Infinity, retry = () => true) {
  for (let attempt = 0; ; attempt++) {
    if (performance.now() >= deadline) throw Object.assign(new Error('Busy'), { code: 'REMOTE_BUSY' });
    try { return store.lock(work); }
    catch (error) {
      if (error.code !== 'REMOTE_BUSY' || !retry() || attempt >= 1000) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(10, deadline - performance.now()))));
    }
  }
}

// Handles authenticated MCP JSON-RPC requests. Used directly by attachBridge when running in-process
// and by lib/remote/worker.js when running behind the reloadable remote front.
function createMcpHandler({ activation, db, identity, store, clock = Date.now, checkPrivate, allowGlobal = false, checkRuns, stops = new Set(), boundProject, listChanged = false }) {
  const runsOnly = activation.mode === 'RUNS';
  // App saves never supplied a native segment title. It syncs without changing
  // account identities or turning a remote connection into a local provider.
  // Best effort: a bad registration file or a busy hub must never stop the connector from starting.
  function labelFailure(event) {
    try { store.audit({ event }); } catch { /* Audit storage may also be unavailable. */ }
  }
  function relabel(clients) {
    const fill = db.prepare(`UPDATE conversation_segments SET native_title = ?
      WHERE provider_account_id = ? AND imported_from = 'spar-app'
      AND (native_title IS NULL OR (native_title = 'Remote' AND ? <> 'Remote'))
      AND EXISTS (SELECT 1 FROM provider_accounts WHERE id = ? AND provider = 'remote')`);
    for (const client of clients) {
      const app = clientApp(client);
      fill.run(app, client.id, app, client.id);
    }
  }
  if ((runsOnly || activation.mode === 'PRIVATE') && store.config) {
    try { relabel(store.config({ mode: activation.mode }).clients); }
    catch { labelFailure('chat_relabel_failed'); }
  }
  const images = remoteImages(stops, clock, Math.floor((maxResponse - 1024) * 3 / 4));
  const nudgedAt = new Map();
  // Run waits hold a request slot for up to 50 seconds. Some slots are kept for calls that do not wait,
  // such as spar_cancel_run: past this many waits, a call answers at once with the current status.
  let waits = 0;
  const reserveWait = () => {
    if (waits >= maxWaits) return null;
    waits++;
    let released = false;
    return () => { if (!released) { released = true; waits--; } };
  };

  function active() {
    const current = store.state();
    return current.mode === activation.mode && current.run === activation.run &&
      current.pid === activation.pid && current.dir === activation.dir && current.port === activation.port;
  }

  function checkGrantTable(connection) {
    if (!runsOnly) connection.prepare('SELECT 1 FROM remote_checkpoint_grants LIMIT 1').get();
  }

  function activeConfig(connection = db) {
    if (!active()) throw new Error('Remote activation ended.');
    if (activation.mode === 'PRIVATE') checkPrivate();
    else if (runsOnly) checkRuns();
    else store.checkSynthetic(activation.dir, identity);
    checkGrantTable(connection);
    return store.config({ mode: activation.mode });
  }

  const canRunPrivately = client => canRunPrivatelyFor(db, activation.mode, client);
  const visibleTools = (client, tools) => visibleRemoteTools({ db, mode: activation.mode, allowGlobal, client, tools });

  // Runs under the operation lock. Returns { afterLock } for a call that must finish after the lock is
  // released. The caller supplies its lock function for the final access check.
  function handle(client, raw, config, send, json, hangup, arrived, progress, transportAudit, { onInitialize, onBusy } = {}) {
    let request;
    try { request = JSON.parse(raw); } catch { /* reported below */ }
    if (request === undefined) return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } });
    const id = request?.id;
    const validId = typeof id === 'string' ? id.length <= 128 : Number.isSafeInteger(id);
    const reply = (status, payload) => json(status, { jsonrpc: '2.0', id: validId ? id : null, ...payload });
    const rpcError = (code, message, status = 200) => reply(status, { error: { code, message } });
    if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
        (Object.hasOwn(request, 'id') && !validId)) return rpcError(-32600, 'Invalid request.', 400);

    const account = db.prepare('SELECT * FROM provider_accounts WHERE id = ? AND provider = ?').get(client.id, 'remote');
    if (!account || (!runsOnly && !allowGlobal && db.prepare(
      'SELECT 1 FROM main.access_grants WHERE provider_account_id = ? AND project_id IS NULL').get(client.id))) {
      return rpcError(-32000, 'Remote account unavailable.');
    }

    if (client.last_used === null || clock() - Date.parse(client.last_used) >= 60_000) {
      client.last_used = now();
      store.saveConfig(config, activation.mode);
    }
    if (!validId) return send(202, '');
    const params = request.params === undefined ? {} : request.params;
    if (!object(params)) return rpcError(-32602, 'Invalid parameters.');
    const privateRuns = canRunPrivately(client);
    const privateSave = activation.mode === 'PRIVATE' && canSave(db, client.id);
    if (request.method === 'initialize') {
      if (typeof params.protocolVersion !== 'string') return rpcError(-32602, 'Supply a protocol version.');
      const protocolVersion = versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0];
      const info = object(params.clientInfo) ? params.clientInfo : null;
      const app = knownApp(info?.name);
      if (app && !knownApp(client.name) && client.initializedApp !== app) {
        client.initializedApp = app;
        // Display only: a busy or unwritable registrations file must never fail the connection.
        try { store.saveConfig(config, activation.mode); }
        catch { labelFailure('chat_app_save_failed'); }
        try { relabel([client]); }
        catch { labelFailure('chat_relabel_failed'); }
      }
      const capabilities = object(params.capabilities) ? Object.keys(params.capabilities) : [];
      const result = {
        protocolVersion,
        capabilities: { tools: listChanged ? { listChanged: true } : {} }, serverInfo: { name: 'spar', version },
        ...((runsOnly || privateRuns || privateSave) && { instructions: instructions(db, client.id, true, runsOnly || privateRuns) })
      };
      store.audit({
        client_id: client.id, event: 'initialize',
        client_name: auditClientString(info?.name),
        client_version: auditClientString(info?.version),
        capabilities_declared: capabilities.length > 0,
        capabilities: capabilities.slice(0, 32).map(auditClientString)
      });
      onInitialize?.(protocolVersion);
      return reply(200, { result });
    }
    if (request.method === 'ping') return reply(200, { result: {} });
    if (!['tools/list', 'tools/call'].includes(request.method)) return rpcError(-32601, 'Method not found.');

    // Progress for a run wait: sent on this request's own response as server-sent events, only when
    // the caller asked for progress and accepts text/event-stream (streamable HTTP).
    const token = request.method === 'tools/call' ? params._meta?.progressToken : undefined;
    const timedWait = explicitRunWait(params.arguments, params.name);
    const wantsProgress = waitTools.has(params.name) && (params.name !== 'spar_get_run' || timedWait) &&
      (typeof token === 'string' ? token.length <= 128 : Number.isSafeInteger(token));
    const onProgress = wantsProgress ? progress?.(token, id) : undefined;
    const progressFallback = timedWait && wantsProgress && !onProgress;
    const connector = runsOnly || privateRuns || privateSave ? { stops, hangup, boundProject, arrived, reserveWait, onProgress, progressFallback, authorize: () => {
      try {
        const config = runsOnly ? active() && store.config({ mode: 'RUNS' }) : activeConfig();
        return Boolean(config && config.clients.some(item => item.id === client.id && item.approved && !item.revoked));
      } catch { return false; }
    } } : undefined;
    const authorizeCheckpoint = project => {
      if (!db.prepare('SELECT 1 FROM remote_checkpoint_grants WHERE account_id = ? AND project_id = ?')
        .get(client.id, project)) throw refusal('Write access denied.');
    };
    account.remoteApp = clientApp(client);
    const tools = buildRemoteTools({
      db, mode: activation.mode, allowGlobal, client, account, connector, authorizeCheckpoint, stops,
      includeDisabledImages: request.method === 'tools/call',
      apart: { signal: hangup },
      imageTools: enabled => images({
        enabled, account: client.id,
        authorize: () => {
          try {
            return activeConfig().clients.some(item => item.id === client.id && item.approved && !item.revoked && item.images === true);
          } catch { return false; }
        },
        reserve: () => {
          const latest = activeConfig();
          const current = latest.clients.find(item => item.id === client.id && item.approved && !item.revoked && item.images === true);
          if (!current) throw refuse(imageOptIn);
          const day = new Date(clock()).toISOString().slice(0, 10);
          const used = current.image_usage?.day === day ? current.image_usage.count : 0;
          if (used >= imageDailyCap) {
            const midnight = Date.parse(day) + 86400000;
            throw refuse(`This account reached its daily image limit. Try again after midnight UTC (resets ${howLong(midnight, clock())}).`);
          }
          current.image_usage = { day, count: used + 1 };
          store.saveConfig(latest, activation.mode);
        }
      })
    });
    if (request.method === 'tools/list') {
      const visible = visibleTools(client, tools);
      const hash = toolListFingerprint(visible);
      if (client.tools_seen !== hash) {
        const hadSeen = Object.hasOwn(client, 'tools_seen');
        const prevSeen = client.tools_seen;
        const hadAt = Object.hasOwn(client, 'tools_seen_at');
        const prevAt = client.tools_seen_at;
        client.tools_seen = hash;
        client.tools_seen_at = new Date(clock()).toISOString();
        if (typeof store.saveConfig === 'function') {
          try { store.saveConfig(config, activation.mode); }
          catch {
            if (hadSeen) client.tools_seen = prevSeen; else delete client.tools_seen;
            if (hadAt) client.tools_seen_at = prevAt; else delete client.tools_seen_at;
            labelFailure('tools_seen_save_failed');
          }
        }
      }
      store.audit({ client_id: client.id, event: 'tools_list', tools_hash: hash });
      return reply(200, { result: { tools: visible } });
    }

    // Advisory only: a failure here must never fail the tool call, so it counts as not stale.
    let staleTools = false;
    try { staleTools = client.tools_seen !== toolListFingerprint(visibleTools(client, tools)); }
    catch { staleTools = false; }
    const tool = tools.get(params.name);
    let project = null;
    const query = tool && ['spar_search_history', 'spar_search_memory', 'spar_search_project_files'].includes(params.name)
      ? params.arguments?.query : undefined;
    // The front can prepend a tools notification even when the worker sees no progress.
    const framing = runTools.has(params.name) ? Buffer.byteLength(listChangedEvent + event('')) : 0;
    const responseLimit = maxResponse - framing - (onProgress ? progressBudget : 0);
    const finish = result => {
      let body = JSON.stringify({ jsonrpc: '2.0', id, result });
      if (Buffer.byteLength(body) > responseLimit) {
        result = toolError('Response too large. Use a smaller limit or resume budget. Advance pages with offset.');
        body = JSON.stringify({ jsonrpc: '2.0', id, result });
      } else if (staleTools && Array.isArray(result?.content)) {
        const nowMs = clock();
        const lastNudged = nudgedAt.get(client.id);
        if (lastNudged === undefined || nowMs - lastNudged >= staleNudgeCooldown) {
          const withNote = { ...result, content: [...result.content, { type: 'text', text: staleToolsNote }] };
          const nextBody = JSON.stringify({ jsonrpc: '2.0', id, result: withNote });
          if (Buffer.byteLength(nextBody) <= responseLimit) {
            result = withNote;
            body = nextBody;
            nudgedAt.set(client.id, nowMs);
          }
        }
      }
      store.audit({
        client_id: client.id, tool: tool ? params.name : null,
        project: result.isError && (params.arguments?.conversation || params.arguments?.segment) ? null : project, result: result.isError ? 'error' : 'ok', bytes: Buffer.byteLength(body),
        progress_token: object(params._meta) && params._meta.progressToken !== undefined && params._meta.progressToken !== null,
        ...transportAudit(),
        ...(typeof query === 'string' && { query_length: query.trim().length })
      });
      return send(200, body, { 'Content-Type': 'application/json' });
    };
    const save = params.name === 'spar_save_conversation';
    const runTool = runTools.has(params.name);
    const gated = runsOnly || activation.mode === 'PRIVATE';
    if (gated && (save || runTool)) {
      const scope = save ? historyScope : runScope;
      const selector = params.arguments?.project;
      const runId = params.arguments?.run_id ?? params.arguments?.plan_id;
      const ownerGrant = 'Ask the owner to run spar remote grant ' + client.id.slice(-8);
      if (!save && typeof runId === 'string' && /^[a-f0-9-]{36}$/.test(runId)) {
        const lost = db.prepare(`SELECT 1 FROM connector_runs r WHERE account_id = ? AND id = ?
          AND NOT EXISTS (SELECT 1 FROM connector_permissions g WHERE g.account_id = r.account_id
            AND g.project_id = r.project_id AND g.scope = ?)`).get(client.id, runId, runScope);
        if (lost) return finish(toolError(ownerGrant + ' ' + runId + ' --for-run'));
      }
      let missing = !db.prepare('SELECT 1 FROM connector_permissions WHERE account_id = ? AND scope = ? LIMIT 1')
        .get(client.id, scope);
      if (!missing && (typeof selector === 'string' || (boundProject && ['spar_run', 'spar_consult', 'spar_plan_run'].includes(params.name)))) {
        try { selectProject(db, client.id, selector, scope, { boundProject }); }
        catch (error) {
          if (error.expose || error.refusal) {
            if (error.message !== ambiguousProject) missing = true;
          } else {
            // Access is not established, so nothing goes past here. A client that can run somewhere is told of the fault.
            logDatabaseError(error, { tool: params.name, label: account.label });
            return finish(toolError(save ? denied : faultText(error, params.name, true)));
          }
        }
      }
      if (missing) {
        // Name a project this client already has a grant for by ID. For any other, never confirm that it
        // exists and never repeat the client's text, which could be another project's ID.
        const named = typeof selector === 'string';
        let row;
        try {
          if (named) row = matchGrantedProject(db.prepare(`SELECT p.id, p.name FROM projects p
            WHERE EXISTS (SELECT 1 FROM access_grants g WHERE g.project_id = p.id AND g.provider_account_id = ?)
              OR EXISTS (SELECT 1 FROM connector_permissions g WHERE g.project_id = p.id AND g.account_id = ?)`), selector, client.id, client.id);
        } catch { /* no name is told when it cannot be looked up or is not clear */ }
        if (!row) return finish(toolError(`Ask the owner to grant ${save ? 'save' : 'run'} access to ${client.id.slice(-8)} using the project ID.`));
        return finish(toolError(`Project: "${redactor()(row.name)}". ${ownerGrant} --project-id ${grantArgument(row.id)} ${save ? '--save' : '--run'}`));
      }
    }
    if (tool) {
      const read = readTools.has(params.name);
      const historySearch = params.name === 'spar_search_history';
      const deadline = (arrived ?? performance.now()) + searchProcess.limitFor(params.name);
      const permissions = (current, connection = db) => ({
        runsOnly, connector: runsOnly || (activation.mode === 'PRIVATE' && Boolean(connection.prepare(
          'SELECT 1 FROM connector_permissions WHERE account_id = ? AND scope IN (?, ?) LIMIT 1'
        ).get(current.id, runScope, historyScope))),
        allowGlobalHistory: allowGlobal, notices: activation.mode === 'PRIVATE' || runsOnly, boundProject
      });
      const bridge = read && permissions(client);
      let found;
      const run = !read ? tool.run : async args => {
        try {
          // Leave time to reap a timed-out process and report its error before HTTP expires.
          found = await searchProcess.apart(db, {
            kind: historySearch ? 'search' : 'read', name: params.name, args, accountId: client.id,
            bridge
          }, { signal: hangup, deadline: deadline - 40 });
          return found.result;
        } catch (error) {
          if (searchProcess.messages.has(error.message)) throw Object.assign(error, { expose: true });
          throw error;
        }
      };
      const runRequest = runsOnly || save || runTools.has(params.name) || params.name === imageToolName || params.name === imagePollName ||
        params.name === runAccessName;
      tool.run = args => {
        try {
          if (runRequest && !read) {
            const scope = save ? historyScope : runScope;
            if (args.project !== undefined || ['spar_run', 'spar_consult', 'spar_plan_run'].includes(params.name)) {
              project = selectProject(db, client.id, args.project, scope, scope === runScope ? { boundProject } : undefined);
            } else if (args.run_id !== undefined || args.plan_id !== undefined) {
              project = db.prepare(`SELECT r.project_id FROM connector_runs r JOIN connector_permissions g
                ON g.project_id = r.project_id AND g.account_id = r.account_id
                WHERE r.account_id = ? AND r.id = ? AND g.scope = ?`)
                .get(client.id, args.run_id ?? args.plan_id, scope)?.project_id ?? null;
            }
          } else if (args.project !== undefined) {
            // The audit needs only an ID. Leave project instructions to the child.
            project = read ? matchGrantedProject(db.prepare(`SELECT p.id, p.name FROM projects p
              WHERE ${historyGrant('p.id')}`), args.project, client.id)?.id ?? null
              : getProject(db, client.id, args.project).id;
          } else if (args.conversation !== undefined || args.segment !== undefined || args.memory_id !== undefined) {
            project = db.prepare(`SELECT g.project_id AS id FROM access_grants g
              WHERE g.provider_account_id = ? AND g.project_id = coalesce(
                (SELECT project_id FROM conversations WHERE id = ?),
                (SELECT c.project_id FROM conversation_segments s JOIN conversations c ON c.id = s.conversation_id WHERE s.id = ?),
                (SELECT project_id FROM memory_entries WHERE id = ?))`)
              .get(client.id, args.conversation ?? null, args.segment ?? null, args.memory_id ?? null)?.id ?? null;
          }
        } catch { project = null; }
        if (params.name === 'spar_resume_context') {
          args = { ...args, budget_chars: Math.min(args.budget_chars ?? 12_000, 16_000) };
        }
        return run(args);
      };
      // Run tools show the refusals written for the calling app (paused, limit reached, unavailable
      // player). Any other error could carry a local path or database detail, so it is replaced.
      const resume = params.name === 'spar_resume_context';
      const mailbox = params.name.startsWith('spar_mailbox_');
      const settle = result => finish(result.isError && !runRequest && !resume && !mailbox &&
        !/^Access denied or unknown (conversation|segment)\. \d+ held conversations?\.$/.test(result.content?.[0]?.text) &&
        ![ambiguousProject, restarting, ...searchProcess.messages].includes(result.content?.[0]?.text)
        ? toolError(denied) : result);
      // A run tool gets here only with run access to a project, so a fault may be told apart from a refusal.
      const call = () => callTool(tools, params, runRequest || resume || mailbox ? denied : undefined, { label: account.label, faults: gated && runTool });
      if (runTools.has(params.name)) return { afterLock: async () => settle(await call()) };
      if (read) {
        const overview = params.name === 'spar_health' || params.name === 'spar_enterprise_context';
        const lostAccess = overview ? searchProcess.changed : denied;
        let before;
        try { before = readCheck.grants(db, client.id, bridge, deadline); }
        catch (error) {
          if (error.message === searchProcess.readTimedOut) return finish(toolError(searchProcess.timeoutFor(params.name)));
          if (error.message === searchProcess.changed) return finish(toolError(searchProcess.changed));
          throw error;
        }
        return { afterLock: async (lock = (work, end) => operationLock(store, work, end)) => {
          const retry = Symbol('retry');
          for (let attempt = 0; ; attempt++) {
            found = undefined;
            const result = await call();
            const expired = () => performance.now() >= deadline;
            const timeout = () => finish(toolError(searchProcess.timeoutFor(params.name)));
            const late = () => json(200, { jsonrpc: '2.0', id, result: toolError(searchProcess.timeoutFor(params.name)) });
            if (expired()) return late();
            const check = found?.check;
            const queries = readCheck.statements(db);
            const withoutWait = work => {
              const { timeout: previous } = queries.prepare('PRAGMA busy_timeout').get();
              try {
                db.exec('PRAGMA busy_timeout = 0');
                return work();
              } finally { db.exec(`PRAGMA busy_timeout = ${previous}`); }
            };
            function* verify(current, end) {
              const effective = permissions(current, queries);
              yield;
              const account = queries.prepare("SELECT 1 FROM provider_accounts WHERE id = ? AND provider = 'remote'").get(client.id);
              yield;
              if (!account || (yield* readCheck.grantSteps(queries, client.id, effective, end)) !== before
                || (check && check.grants !== before)) return 'denied';
              if (!result.isError) {
                if (!check) return 'changed';
                const digest = yield* readCheck.digestSteps(queries, client.id, params.name.slice(5), check.ids, end);
                if (digest !== check.digest) {
                  if (overview && digest.split('.')[0] === check.digest.split('.')[0]) return 'sync';
                  return 'changed';
                }
              }
              return 'current';
            }
            // Autocommit each warm query and restore the shared connection before yielding.
            // Only the prepared statements survive into the locked check.
            try {
              withoutWait(() => checkGrantTable(queries));
              const steps = verify(client, deadline);
              while (!expired()) {
                await new Promise(resolve => setImmediate(resolve));
                if (expired() || withoutWait(() => steps.next()).done) break;
              }
            } catch { /* Warming is optional. Decide from a fresh snapshot below. */ }
            await new Promise(resolve => setImmediate(resolve));
            if (expired()) return late();
            const reply = await lock(() => {
              const end = Math.min(deadline, performance.now() + 250);
              let status;
              try {
                if (expired()) return timeout();
                status = withoutWait(() => {
                  const current = activeConfig(queries).clients.find(item => item.id === client.id && item.approved && !item.revoked);
                  if (!current) return 'denied';
                  return transaction(db, () => readCheck.finish(verify(current, end)), true);
                });
              } catch (error) {
                if (performance.now() >= end) return timeout();
                if (busyError(error) || error.code === 'SQLITE_BUSY') {
                  return onBusy ? onBusy() : finish(toolError('spar is busy. Try again in a few seconds.'));
                }
                const known = error.message === searchProcess.changed || error.message === searchProcess.tooLarge;
                return finish(toolError(known ? error.message : denied));
              }
              if (performance.now() >= end) return timeout();
              if (status === 'changed' || status === 'sync') {
                if (!attempt && (!overview || status === 'sync')) return retry;
                return finish(toolError(searchProcess.changed));
              }
              if (status !== 'current') return finish(toolError(lostAccess));
              if (onBusy && result.isError && result.content?.[0]?.text === searchProcess.busy) return onBusy();
              return settle(result);
            }, deadline);
            if (reply !== retry) return reply;
          }
        } };
      }
      const result = call();
      return typeof result?.then === 'function' ? { afterLock: async () => settle(await result) } : settle(result);
    }
    return finish(toolError(denied));
  }

  return { handle, active, activeConfig, canRunPrivately, version };
}

// boundProject: the project a private bridge was set up for (not with --all-projects). Run tools use it
// when the caller names no project.
const signInRoutes = ['/authorize', '/register', '/revoke', '/token'];
const knownTypes = ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain'];
function attachBridge(server, { activation, db, identity, store, issuer, local, print, clock = Date.now, checkPrivate, allowGlobal = false, checkRuns, stops, ready = () => true, boundProject, remoteFront, onUnavailable }) {
  const localOAuth = remoteFront ? null : createOAuth({
    db, store, issuer, run: activation.run, mode: activation.mode, print, clock
  });
  const oauthHandler = () => remoteFront ? remoteFront.oauth : localOAuth;
  const runsOnly = activation.mode === 'RUNS';
  const rates = new Map();
  const negotiatedVersions = new Map();
  const clientGenerations = new Map();
  const sseStreams = new Set();
  const localHandler = remoteFront ? null : createMcpHandler({
    activation, db, identity, store, clock, checkPrivate, allowGlobal, checkRuns, stops, boundProject
  });
  let concurrent = 0;
  let unavailableCount = 0;
  const unavailableAudited = [];
  const unavailableUndeliveredAudited = [];

  // Counts an answer of 503 and records why, at most 60 audit entries in any minute. Best effort: a
  // failure here never changes the answer.
  function noteUnavailable(site, { clientId = null, method = 'unknown', errorClass, stage, exception, delivered = true } = {}) {
    const code = unavailableSites.has(site) ? site : 'worker_unreported';
    if (delivered) {
      unavailableCount++;
      try { onUnavailable?.({ count: unavailableCount, site: code }); } catch { /* status is best effort */ }
    }
    const audited = delivered ? unavailableAudited : unavailableUndeliveredAudited;
    const time = clock();
    while (audited.length && time - audited[0] >= 60_000) audited.shift();
    if (audited.length >= maxUnavailableAudits) return;
    audited.push(time);
    try {
      store.audit({
        client_id: clientId, event: 'unavailable', site: code,
        generation: remoteFront?.generation ?? null, switched_ms_ago: remoteFront?.lastSwitchMsAgo ?? null, method,
        ...(code === 'bridge_exception' && { stage, ...bridgeErrorDetails(exception) }),
        ...(errorClass && { error_class: className(errorClass) }),
        ...(!delivered && { delivered: false })
      });
    } catch { /* the audit may be unavailable too */ }
  }

  function active() {
    const current = store.state();
    return current.mode === activation.mode && current.run === activation.run &&
      current.pid === activation.pid && current.dir === activation.dir && current.port === activation.port;
  }

  function activeConfig() {
    if (!active()) throw new Error('Remote activation ended.');
    if (activation.mode === 'PRIVATE') checkPrivate();
    else if (runsOnly) checkRuns();
    else store.checkSynthetic(activation.dir, identity);
    if (!runsOnly) db.prepare('SELECT 1 FROM remote_checkpoint_grants LIMIT 1').get();
    return store.config({ mode: activation.mode });
  }

  function limited(key, max) {
    const time = clock();
    for (const [id, window] of rates) if (window.until <= time) rates.delete(id);
    const bucket = rates.get(key) ?? { until: time + 60_000, count: 0 };
    rates.set(key, bucket);
    return ++bucket.count > max;
  }

  const canRunPrivately = client => canRunPrivatelyFor(db, activation.mode, client);

  const closeStream = stream => {
    sseStreams.delete(stream);
    if (!stream.res.destroyed && !stream.res.writableEnded) {
      try { stream.res.end(); } catch { /* stream already closed */ }
    }
  };
  const closeStreams = () => { for (const stream of [...sseStreams]) closeStream(stream); };
  server.once('close', closeStreams);

  if (remoteFront) {
    remoteFront.onSwap(() => {
      if (!sseStreams.size) return;
      let config;
      try { config = activeConfig(); }
      catch { closeStreams(); return; }
      for (const stream of [...sseStreams]) {
        if (stream.res.destroyed || stream.res.writableEnded || !oauthHandler().authenticate(stream.auth, config)) {
          closeStream(stream);
          continue;
        }
        try {
          stream.res.write(listChangedEvent);
          clientGenerations.set(stream.clientId, remoteFront.generation);
        } catch { closeStream(stream); }
      }
    });
  }

  const lockOp = (work, end) => operationLock(store, work, end, () => Boolean(remoteFront) || Number.isFinite(end));

  async function request(req, res) {
    // Set once progress or a list_changed notification has started a server-sent event stream on
    // this response. The answer then goes out as the stream's last event: the status line (200) has
    // already been sent.
    const arrived = performance.now();
    let deadline = Infinity;
    let streaming = false;
    let streamId;
    let progressSent = 0;
    let progressBytes = 0;
    let stage = 'before_sign_in';
    let clientId = null;
    let exception;
    let raw = '';
    let onMcp = false;
    const accept = typeof req.headers.accept === 'string' ? req.headers.accept : '';
    const acceptsSse = acceptsMedia(accept, 'text/event-stream');
    const safety = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff' };
    const startStream = id => {
      if (streaming) return;
      res.writeHead(200, { ...safety, 'Content-Type': 'text/event-stream' });
      streaming = true;
      streamId = id;
    };
    // site is the reason code of a 503 answer, with the class name of the exception behind it if any.
    const noted = (site, errorClass, delivered = true) => noteUnavailable(site, {
      stage, exception, clientId, method: req.method === 'GET' ? 'GET' : onMcp ? rpcMethodName(raw) : 'unknown', errorClass, delivered
    });
    const send = (status, body, headers = {}, { validated = false, site, errorClass } = {}) => {
      if (clientId !== null && site !== 'bridge_exception') stage = 'reply';
      if (res.destroyed || res.writableEnded) {
        if (site || status === 503) noted(site ?? 'bridge_unlabelled', errorClass, false);
        return;
      }
      if (status !== 503 && performance.now() >= deadline && sendBusy(send, raw, 'bridge_exception', true)) return;
      if (streaming) {
        // A failure after the stream started still answers the request, as a JSON-RPC error.
        const answer = status === 200 && Boolean(body);
        const live = answer && (validated || active());
        if (!live) noted(site ?? (answer ? 'bridge_inactive' : 'bridge_stream_error'), errorClass);
        res.end(event(live ? body
          : JSON.stringify({ jsonrpc: '2.0', id: streamId, error: { code: -32000, message: 'Remote service unavailable.' } })));
        return;
      }
      if (status < 400 && !validated && !active()) {
        status = 503;
        body = 'Remote service unavailable.';
        headers = { Connection: 'close' };
        site = 'bridge_inactive';
        errorClass = undefined;
      }
      if (status === 503) noted(site ?? 'bridge_unlabelled', errorClass);
      res.writeHead(status, { ...safety, ...headers });
      res.end(body);
    };
    // Progress for a run wait on this request (see mcp). The stream starts with the first message, so a
    // call that ends without progress answers with plain JSON as before. Each message counts up by one.
    const progress = acceptsSse ? (token, id) => message => {
      if (hangup.signal.aborted || res.destroyed || res.writableEnded || !active()) return;
      const frame = event(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress',
        params: { progressToken: token, progress: progressSent + 1, message } }));
      // Optional notifications share the response with the final run page.
      const bytes = Buffer.byteLength(frame);
      if (progressBytes + bytes > progressBudget) return;
      progressBytes += bytes;
      startStream(id);
      res.write(frame);
      progressSent++;
    } : undefined;
    const json = (status, data, headers) => {
      const body = JSON.stringify(data);
      if (Buffer.byteLength(body) > maxResponse) return send(500, 'Response too large.');
      return send(status, body, { 'Content-Type': 'application/json', ...headers });
    };
    const unauthorized = () => json(401, { error: 'invalid_token' }, {
      'WWW-Authenticate': oauthHandler().challenge + (req.headers.authorization ? ', error="invalid_token"' : '')
    });
    const validRpcId = id => (typeof id === 'string' && id.length <= 128) || (typeof id === 'number' && Number.isSafeInteger(id));
    const rpcIdFromRaw = () => {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) || parsed.jsonrpc !== '2.0' || typeof parsed?.method !== 'string') return undefined;
        return validRpcId(parsed.id) ? parsed.id : undefined;
      } catch { return undefined; }
    };
    const refuseLimit = (key, bucketName) => {
      const window = rates.get(key);
      const seconds = Math.max(1, Math.ceil(((window?.until ?? clock() + 60_000) - clock()) / 1000));
      if (window && !window.audited) {
        window.audited = true;
        try {
          store.audit({ client_id: clientId, event: 'rate_limited', bucket: bucketName, method: req.method === 'GET' ? 'GET' : rpcMethodName(raw) });
        } catch { /* audit is best effort */ }
      }
      const requestId = rpcIdFromRaw();
      if (requestId !== undefined) {
        return json(429, { jsonrpc: '2.0', id: requestId, error: { code: -32029, message: `Too many requests in one minute. Try again in ${seconds} seconds.` } }, { 'Retry-After': String(seconds) });
      }
      return send(429, 'Too many requests.', { 'Retry-After': String(seconds) });
    };

    if (concurrent >= maxConcurrent) return send(503, 'Too many requests.', { Connection: 'close' }, { site: 'bridge_limit' });
    concurrent++;
    let timeout = setTimeout(() => req.destroy(), 10_000);
    const hangup = new AbortController();
    const disconnect = () => hangup.abort();
    res.once('close', disconnect);
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//') ||
          ![new URL(issuer).host, new URL(local).host].includes(req.headers.host) ||
          (Object.hasOwn(req.headers, 'origin') && ![issuer, local].includes(req.headers.origin))) {
        return send(403, 'Request origin denied.');
      }
      const initial = activeConfig();
      const url = new URL(issuer + req.url);
      const methods = routes.get(url.pathname);
      if (!methods) return send(404, 'Not found.');
      const isMcp = url.pathname === '/mcp';
    onMcp = isMcp;
      const discovery = url.pathname.startsWith('/.well-known/');
      stage = isMcp ? 'sign_in' : 'public';
      if (!ready() && !discovery && !isMcp) return send(503, 'Remote verification in progress.', {}, { site: 'bridge_not_ready' });
      const client = isMcp && oauthHandler().authenticate(req.headers.authorization, initial);
      if (isMcp && !client) {
        return limited('unauthenticated', 120) ? send(429, 'Too many requests.') : unauthorized();
      }
      if (client) clientId = client.id;
      if (isMcp) stage = 'body';
      if (!isMcp && limited(url.pathname, 120)) return send(429, 'Too many requests.');
      if (!methods.includes(req.method)) return send(405, 'Method not allowed.', { Allow: methods.join(', ') });

      if (isMcp && req.method === 'GET') {
        if (!acceptsSse) return send(406, 'Accept text/event-stream required.');
        if (limited(`stream:${client.id}`, 60)) return refuseLimit(`stream:${client.id}`, 'stream');
        const clientStreams = [...sseStreams].filter(stream => stream.clientId === client.id).length;
        if (sseStreams.size >= maxSseStreams || clientStreams >= maxClientSseStreams) {
          return send(503, 'Too many requests.', { Connection: 'close' }, { site: 'bridge_stream_limit' });
        }
        stage = 'lock';
        return await lockOp(() => {
          stage = 'sync';
          const config = activeConfig();
          const oauth = oauthHandler();
          oauth.sync(config);
          const current = oauth.authenticate(req.headers.authorization, config);
          if (!current) return unauthorized();
          const gen = remoteFront?.generation ?? 0;
          stage = 'reply';
          const hadOlder = remoteFront && clientGenerations.has(current.id) && clientGenerations.get(current.id) < gen;
          res.writeHead(200, { ...safety, 'Content-Type': 'text/event-stream' });
          res.write(': connected\n\n');
          if (hadOlder) res.write(listChangedEvent);
          if (remoteFront) clientGenerations.set(current.id, gen);
          const stream = { res, clientId: current.id, auth: req.headers.authorization };
          sseStreams.add(stream);
          res.once('close', () => sseStreams.delete(stream));
        });
      }

      if (req.method === 'POST') {
        const expected = isMcp || url.pathname === '/register' ? 'application/json' : 'application/x-www-form-urlencoded';
        const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
        // Sign-in endpoints log why a request was turned away. Only well-known type names are printed.
        const refusedBody = reason => {
          if (signInRoutes.includes(url.pathname)) print?.(`spar remote ${url.pathname} refused: ${reason}`);
        };
        if (type !== expected) {
          refusedBody(`unsupported_content_type (${knownTypes.includes(type) ? type : type ? 'other' : 'none'})`);
          return send(415, 'Unsupported content type.');
        }
        const limit = isMcp && (runsOnly || canRunPrivately(client) || (activation.mode === 'PRIVATE' && canSave(db, client.id))) ? maxRunBody : maxBody;
        if (Number(req.headers['content-length']) > limit) {
          refusedBody('request_too_large');
          return send(413, 'Request too large.', { Connection: 'close' });
        }
        raw = await readBody(req, res, limit);
        if (raw === null) {
          refusedBody('request_too_large');
          return send(413, 'Request too large.', { Connection: 'close' });
        }
        // The body is complete, so only the answer is timed now.
        clearTimeout(timeout);
        deadline = isMcp ? readDeadline(raw, arrived) : Infinity;
        timeout = Number.isFinite(deadline) ? setTimeout(() => {
          if (!sendBusy(send, raw, 'bridge_exception', true)) res.destroy();
          hangup.abort();
        }, Math.max(0, deadline - performance.now())) : setTimeout(() => res.destroy(), 55_000);
      }
      // OAuth pending and grant mutations share the operation lock with CLI approval and denial.
      // store.lock is synchronous: it is released when the callback returns. A run tool call comes back
      // as afterLock and runs (and waits) after that, so a cancel or an approval is never held up.
      if (isMcp) stage = 'lock';
      const outcome = await lockOp(() => {
        if (isMcp) stage = 'sync';
        const config = activeConfig();
        const oauth = oauthHandler();
        // Drops sign-ins of clients revoked by command and retries a failed save, on every request.
        oauth.sync(config);
        if (!isMcp) {
          if (remoteFront?.stale) return json(503, { error: 'temporarily_unavailable', error_description: restarting });
          const respond = discovery ? (status, data) => json(status, data, { 'SPAR-Activation': activation.run }) : json;
          return oauth.handle(url.pathname, req.method, url.searchParams, raw, config, send, respond, req.headers.authorization);
        }
        const current = oauth.authenticate(req.headers.authorization, config);
        if (!current) return unauthorized();
        let parsed;
        try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
        const call = parsed?.method === 'tools/call';
        const imagePoll = call && parsed.params?.name === imagePollName;
        const [bucket, key, max] = imagePoll ? ['image_poll', `image-poll:${current.id}`, 600] : call ? ['tools', current.id, 60] : ['handshake', `handshake:${current.id}`, 300];
        if (limited(key, max)) return refuseLimit(key, bucket);
        if (Buffer.byteLength(raw) > maxBody &&
            (parsed?.method !== 'tools/call' || !longTaskTools.has(parsed.params?.name))) {
          return send(413, 'Request too large.', { Connection: 'close' });
        }
        if (!Number.isFinite(deadline)) {
          clearTimeout(timeout);
          timeout = setTimeout(() => res.destroy(), 55_000);
        }
        const protocol = typeof req.headers['mcp-protocol-version'] === 'string' ? req.headers['mcp-protocol-version'].trim() : '';
        const protocolVersion = /^\d{4}-\d{2}-\d{2}$/.test(protocol) ? protocol : negotiatedVersions.get(current.id) ?? null;
        if (!remoteFront) {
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
          stage = 'dispatch';
          return localHandler.handle(current, raw, config, send, json, hangup.signal, arrived, progress, transportAudit, {
            onBusy: () => sendBusy(send, raw, 'bridge_exception'),
            onInitialize: version => negotiatedVersions.set(current.id, version)
          });
        }
        const id = parsed?.id;
        const validId = typeof id === 'string' ? id.length <= 128 : Number.isSafeInteger(id);
        const isRpcRequest = object(parsed) && parsed.jsonrpc === '2.0' && typeof parsed.method === 'string' && validId;
        const isInitialize = isRpcRequest && parsed.method === 'initialize';
        return {
          afterLock: async () => {
            stage = 'prepare';
            await remoteFront.prepare();
            if (hangup.signal.aborted) return;
            if (performance.now() >= deadline) return sendBusy(send, raw, 'bridge_exception', true);
            if (remoteFront.stale) {
              if (!isRpcRequest) return send(202, '');
              return json(200, { jsonrpc: '2.0', id, error: { code: -32001, message: restarting } });
            }
            const gen = remoteFront.generation;
            const seen = clientGenerations.get(current.id);
            let listChangedSent = false;
            const notify = seen < gen && acceptsSse && isRpcRequest;
            const notifyChange = () => {
              startStream(id);
              res.write(listChangedEvent);
              clientGenerations.set(current.id, gen);
            };
            if (seen === undefined || isInitialize) {
              clientGenerations.set(current.id, gen);
            } else if (notify && !Number.isFinite(deadline) && !hangup.signal.aborted && active()) {
              notifyChange();
              listChangedSent = true;
            }
            stage = 'dispatch';
            const reply = await remoteFront.dispatch({
              clientId: current.id,
              raw,
              accept,
              acceptsSse,
              protocolVersion,
              arrivedAt: performance.timeOrigin + arrived,
              elapsedMs: Math.max(0, performance.now() - arrived),
              listChangedSent
            }, {
              signal: hangup.signal,
              onProgress: acceptsSse ? (token, progressId, message) => progress(token, progressId)(message) : undefined
            });
            stage = 'reply';
            // Keep headers available for Retry-After until a read succeeds.
            if (notify && Number.isFinite(deadline) && reply.status === 200 && !hangup.signal.aborted &&
                performance.now() < deadline && active()) notifyChange();
            if (reply.negotiatedVersion) negotiatedVersions.set(current.id, reply.negotiatedVersion);
            if (isInitialize) clientGenerations.set(current.id, remoteFront.generation);
            return send(reply.status, reply.body, reply.headers, {
              validated: Boolean(reply.validated),
              site: reply.status === 503 ? reply.unavailable ?? 'worker_unreported' : undefined,
              errorClass: reply.errorClass
            });
          }
        };
      }, deadline);
      if (typeof outcome?.afterLock === 'function') return await outcome.afterLock(lockOp);
      return await outcome;
    } catch (error) {
      exception = error;
      if (error.code === 'REMOTE_BUSY' && onMcp && req.method === 'POST' && sendBusy(send, raw, 'bridge_exception')) return;
      return send(503, 'Remote service unavailable.', {}, { site: 'bridge_exception', errorClass: errorClassName(error) });
    } finally {
      clearTimeout(timeout);
      res.off('close', disconnect);
      concurrent--;
    }
  }

  server.on('request', request);
}

function loopbackServer() {
  const server = http.createServer({ headersTimeout: 10_000, requestTimeout: 15_000, maxHeaderSize: 8192 });
  server.maxConnections = 64;
  return server;
}

module.exports = { readDeadline, sendBusy, operationLock, maxResponse, attachBridge, createMcpHandler, loopbackServer, acceptsMedia, visibleRemoteTools, toolListFingerprint, staleToolsNote, errorClassName };
