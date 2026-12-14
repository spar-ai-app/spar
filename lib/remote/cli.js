'use strict';

const { once } = require('node:events');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { sqlite, grant, transaction, openHub } = require('../hub/store');
const { installStamp } = require('../hub/mcp-front');
const { storage, portNumber, displayClientString, clientAuthMethod } = require('./state');
const { createRemoteFront } = require('./front');
const tunnel = require('./tunnel');
const funnel = require('./funnel');
const { clearPrivateGrants } = require('./oauth');
const { watch, doctor } = require('./monitor');
const { version: currentVersion } = require('../../package.json');

const installRoot = path.resolve(__dirname, '..', '..');

const usage = 'Use spar remote init, setup [--tailscale] [--all-projects], start --synthetic [--port N], start --private, start --runs, watch, doctor, reset [--delete-tunnel], status, stop, clients, pending, approve <request-id> [--runs <project>]... [--global], deny <request-id>, revoke <client>, grant <client> <project> [--checkpoint-write], ungrant <client> <project>, allow-images <client>, or deny-images <client>.';

function isRunning(state) {
  if (!state.pid) return false;
  try { process.kill(state.pid, 0); return true; }
  catch (error) {
    // EPERM: the PID now belongs to another account's process, so it is not the bridge.
    if (error.code === 'ESRCH' || error.code === 'EPERM') return false;
    throw error;
  }
}

async function locked(store, work, name) {
  for (let retry = 0; ; retry++) {
    try { return store.lock(work, name); }
    catch (error) {
      if (error.code !== 'REMOTE_BUSY' || retry === 100) throw error;
      await delay(20);
    }
  }
}

function publicOrigin() {
  const value = process.env.SPAR_REMOTE_PUBLIC_URL;
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { /* use a fixed error below */ }
  if (!url || url.protocol !== 'https:' || url.href !== url.origin + '/' || url.username || url.password ||
      !/^[a-z0-9_.:[\]-]+$/i.test(url.host)) {
    throw new Error('SPAR_REMOTE_PUBLIC_URL must be an HTTPS origin.');
  }
  return url.origin;
}

function privateSetup(store) {
  return tunnel.validateSetup(store.setup(), store.config({ allowMissing: true }).port);
}

function checkHub(store, setup) {
  const identity = store.realIdentity(setup.hub);
  if (identity.dev !== setup.hubIdentity.dev || identity.ino !== setup.hubIdentity.ino) {
    throw new Error('The private hub changed. Reset and run spar remote setup.');
  }
}

async function start(store, values, setup, setupSignal) {
  const mode = values.runs ? 'RUNS' : values.private ? 'PRIVATE' : 'SYNTHETIC';
  const publicUrl = setup ? 'https://' + setup.hostname : values.runs ? null : publicOrigin();
  if (mode === 'PRIVATE') {
    if (setup.provider === 'tailscale') {
      const { file } = await funnel.inspect(setup.hostname);
      await funnel.checkFree(file, setup.port);
    } else {
      await tunnel.version();
      await tunnel.checkTunnel(store, setup);
    }
    checkHub(store, setup);
  }
  const { attachBridge, loopbackServer } = require('./bridge');
  const server = loopbackServer();
  const ready = new AbortController();
  const { activation, db, identity } = await locked(store, () => {
    setupSignal?.throwIfAborted();
    const config = store.config();
    if (isRunning(store.state())) throw new Error('A remote instance is already running.');
    if (mode === 'PRIVATE' && JSON.stringify(store.setup()) !== JSON.stringify(setup)) {
      throw new Error('Private setup changed. Run spar remote setup.');
    }
    const port = values.port === undefined ? config.port : Number(values.port);
    if (!portNumber(port) || (values.port !== undefined && !/^\d+$/.test(values.port))) {
      throw new Error('Use a port from 0 to 65535.');
    }
    const dir = mode === 'RUNS' ? store.realLocation() : mode === 'PRIVATE' ? setup.hub : store.syntheticLocation();
    const opened = mode === 'RUNS' ? { db: openHub(dir, { busyTimeout: 250 }) } : mode === 'PRIVATE' ? store.openPrivate(dir, setup.project, setup.checkpointWrite, true, setup.allProjects)
      : store.openSynthetic(dir, true);
    const activation = { mode, pid: process.pid, run: randomUUID(), port, dir, issuer: publicUrl };
    try { store.saveState(activation); }
    catch (error) { opened.db.close(); throw error; }
    return { activation, ...opened };
  }, 'activation');

  let interval;
  let closeTunnel;
  let remoteFront;
  let stateWrite = Promise.resolve();
  let tunnelExited = false;
  let stopping = false;
  let verified = !setup;
  const stops = new Set();
  const stop = () => {
    for (const cancel of stops) cancel();
    stopping = true;
    ready.abort();
    void remoteFront?.stop();
    server.close();
    server.closeAllConnections();
  };
  const persistFrontState = patch => {
    if (stopping) return;
    stateWrite = stateWrite.then(async () => {
      if (stopping) return;
      try {
        await locked(store, () => {
          const state = store.state();
          if (state.run !== activation.run || state.mode !== mode) return;
          store.saveState({ ...state, ...patch });
        }, 'activation');
      } catch { /* best-effort status update */ }
    });
  };
  const checkPrivate = () => {
    if (JSON.stringify(store.setup()) !== JSON.stringify(setup)) throw new Error('Private setup changed.');
    tunnel.checkFiles(store, setup);
    checkHub(store, setup);
  };
  setupSignal?.addEventListener('abort', stop, { once: true });
  for (const name of tunnel.stopSignals) process.on(name, stop);
  try {
    setupSignal?.throwIfAborted();
    const closed = new Promise(resolve => server.once('close', resolve));
    server.listen(activation.port, '127.0.0.1');
    try { await once(server, 'listening'); }
    catch (error) { throw new Error('Could not bind the remote loopback listener (' + (error.code ?? 'unknown error') + ').'); }
    const local = 'http://127.0.0.1:' + server.address().port;
    interval = setInterval(() => {
      try {
        const state = store.state();
        if (state.run === activation.run && state.mode === mode) return;
      } catch { /* unreadable state also ends activation */ }
      stop();
    }, 50);
    let issuer = publicUrl ?? local;
    let realIdentity;
    if (mode === 'RUNS') {
      realIdentity = store.realIdentity(activation.dir);
      const quick = await tunnel.launchQuick(local, () => {
        if (!stopping) tunnelExited = true;
        stop();
      }, ready.signal);
      closeTunnel = quick.close;
      issuer = quick.origin;
    }
    const allowGlobal = mode === 'PRIVATE' && setup.allProjects === true;
    // A private bridge set up for one project runs there when the caller names none.
    const boundProject = mode === 'PRIVATE' && setup.allProjects !== true ? setup.project : undefined;
    await locked(store, () => {
      const state = store.state();
      if (state.run !== activation.run || state.mode !== mode) throw new Error('Remote activation ended.');
      activation.port = server.address().port;
      activation.issuer = issuer;
      activation.version = currentVersion;
      activation.stamp = installStamp(installRoot);
      activation.root = installRoot;
      activation.update_waiting = false;
      store.saveState(activation);
    }, 'activation');
    if (!values.verify && process.env.SPAR_REMOTE_NO_RELOAD !== '1') {
      remoteFront = createRemoteFront({
        root: installRoot,
        oauthOptions: { db, store, issuer, run: activation.run, mode, print: console.log },
        initPayload: {
          activation: { mode: activation.mode, pid: activation.pid, run: activation.run, port: activation.port, dir: activation.dir, issuer: activation.issuer },
          setup: setup ?? null,
          identity: identity ?? null,
          realIdentity: realIdentity ?? null,
          allowGlobal,
          boundProject
        },
        onStateChange: persistFrontState
      });
      await remoteFront.start();
    }
    await locked(store, () => {
      const state = store.state();
      if (state.run !== activation.run || state.mode !== mode) throw new Error('Remote activation ended.');
      activation.version = remoteFront ? remoteFront.version : currentVersion;
      activation.stamp = remoteFront ? remoteFront.stamp : installStamp(installRoot);
      activation.update_waiting = remoteFront ? remoteFront.updateWaiting : false;
      store.saveState(activation);
      attachBridge(server, { activation, db, identity, store, issuer, local, print: console.log,
        checkPrivate, stops, checkRuns: () => {
          const current = store.realIdentity(activation.dir);
          if (current.dev !== realIdentity.dev || current.ino !== realIdentity.ino) throw new Error('Run ledger changed.');
        }, allowGlobal, ready: () => verified, boundProject, remoteFront });
      if (mode === 'RUNS') console.log('Runs-only MCP endpoint: ' + issuer + '/mcp');
      else if (!setup) {
        console.log('Synthetic MCP listening at ' + local + '/mcp');
        if (publicUrl) console.log('Public MCP endpoint: ' + issuer + '/mcp');
        console.log('Quick tunnel for testing: cloudflared tunnel --url ' + local);
        if (!publicUrl) {
          console.log('Tunnel requests are refused until you restart with SPAR_REMOTE_PUBLIC_URL set to the tunnel HTTPS origin. See docs/REMOTE.md.');
        }
      }
    }, 'activation');
    if (setup && stopping && values.verify) throw new Error('Synthetic verification was stopped.');
    if (setup && !stopping) {
      try {
        closeTunnel = await tunnel.launchTunnel(store, setup, () => {
          if (!stopping) tunnelExited = true;
          stop();
        }, ready.signal);
        await tunnel.verifyPublic(issuer, activation.run, ready.signal);
      }
      catch (error) {
        if (tunnelExited) throw new Error(setup.provider === 'tailscale' ?
          'Tailscale Funnel exited. Run spar remote doctor. ' + funnel.prerequisites :
          'cloudflared exited. Run spar remote doctor.');
        if (stopping) {
          if (values.verify) throw new Error('Synthetic verification was stopped.');
          return;
        }
        throw error;
      }
      if (values.verify) {
        if (stopping || store.state().mode !== mode) throw new Error('Synthetic verification was stopped.');
        return;
      }
      checkPrivate();
      if (stopping || store.state().mode !== mode) return;
      verified = true;
      console.log('Private MCP listening at ' + issuer + '/mcp');
    }
    await closed;
    if (tunnelExited) throw new Error(setup.provider === 'tailscale' ?
          'Tailscale Funnel exited. Run spar remote doctor. ' + funnel.prerequisites :
          'cloudflared exited. Run spar remote doctor.');
  } finally {
    clearInterval(interval);
    try {
      stop();
      await remoteFront?.stop();
      await stateWrite;
      await closeTunnel?.();
    } finally {
      setupSignal?.removeEventListener('abort', stop);
      for (const name of tunnel.stopSignals) process.off(name, stop);
      db.close();
      await locked(store, () => {
        if (store.state().run === activation.run) store.clearState();
      }, 'activation');
    }
  }
}

function grants(db, id) {
  return db.prepare(`SELECT p.id, p.name, w.project_id IS NOT NULL AS write
    FROM access_grants g JOIN projects p ON p.id = g.project_id
    LEFT JOIN remote_checkpoint_grants w ON w.account_id = g.provider_account_id AND w.project_id = g.project_id
    WHERE g.provider_account_id = ? ORDER BY p.name`).all(id).map(({ id, name, write }) => ({
    id, name, permissions: ['continuity:read', ...(write ? ['continuity:checkpoint:write'] : [])]
  }));
}

function connectorGrants(db, account) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'connector_permissions'").get()) return [];
  const projects = new Map();
  for (const { id, name, scope } of db.prepare(`SELECT p.id, p.name, g.scope FROM connector_permissions g
    JOIN projects p ON p.id = g.project_id WHERE g.account_id = ? ORDER BY p.name, p.id, g.scope`).all(account)) {
    if (!projects.has(id)) projects.set(id, { id, name, permissions: [] });
    projects.get(id).permissions.push(scope);
  }
  return [...projects.values()];
}

function requireRemoteAccount(db, id) {
  if (!db.prepare("SELECT id FROM provider_accounts WHERE id = ? AND provider = 'remote'").get(id)) {
    throw new Error('Client account is missing from the remote hub.');
  }
}

function changeGlobalGrant(db, command, clientId, setup, checkpointWrite) {
  if (!setup?.allProjects || checkpointWrite) {
    throw new Error('Global history requires --all-projects setup and supports read access only.');
  }
  if (command === 'grant') grant(db, clientId, null);
  else db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id IS NULL').run(clientId);
}

function openApprovalHub(store) {
  const setup = privateSetup(store);
  checkHub(store, setup);
  const { db } = store.openPrivate(setup.hub, setup.project, setup.checkpointWrite, false, setup.allProjects);
  return { db, setup };
}

function grantPendingAccess(store, state, request, values) {
  if (state.mode !== 'PRIVATE') throw new Error('Approval grants require a running private connector.');
  if (!request.clientId) throw new Error('Start a new approval request to use --runs or --global.');
  const client = store.config({ mode: state.mode }).clients.find(record => record.id === request.clientId && !record.revoked);
  if (!client || (!client.approved && !(Date.now() - Date.parse(client.created) < 600_000))) {
    throw new Error('Unknown, expired or revoked client.');
  }
  const { db, setup } = openApprovalHub(store);
  try {
    const { changeRunGrant } = require('../hub/run-owner');
    const { runScope } = require('../hub/runs');
    transaction(db, () => {
      requireRemoteAccount(db, client.id);
      for (const project of values.runs ?? []) {
        changeRunGrant(db, 'grant', client.id, project, runScope, {
          allProjects: Boolean(setup.allProjects), selectedProject: setup.project
        });
      }
      if (values.global) changeGlobalGrant(db, 'grant', client.id, setup);
      if (request.expires <= Date.now()) throw new Error('Unknown or expired approval request.');
    });
  } finally { db.close(); }
}

function managePending(store, command, id, values) {
  const state = store.state();
  const running = state.mode !== 'LOCAL' && isRunning(state);
  const requests = running ? store.pending(state.run, Date.now()) : [];
  if (command === 'pending') {
    console.log(JSON.stringify(requests.filter(request => !request.approved)
      .map(({ id, name, redirect_uri, created }) => ({ id, name, redirect_uri, created }))));
    return;
  }
  const request = requests.find(request => request.id === id);
  if (!request) throw new Error('Unknown or expired approval request.');
  if (command === 'approve') {
    if (values.runs || values.global) grantPendingAccess(store, state, request, values);
    request.approved = true;
  } else if (state.mode === 'PRIVATE' && request.clientId) {
    const client = store.config({ mode: state.mode }).clients.find(record => record.id === request.clientId);
    if (client && !client.approved) {
      const { db } = openApprovalHub(store);
      try { transaction(db, () => clearPrivateGrants(db, client.id)); }
      finally { db.close(); }
    }
  }
  store.savePending(state.run, command === 'deny' ? requests.filter(record => record !== request) : requests);
  console.log(command === 'approve' ? 'Request approved.' : 'Request denied.');
}

function manage(store, command, args, values) {
  const display = command === 'status' || command === 'clients';
  const state = store.state();
  const running = state.mode !== 'LOCAL' && isRunning(state);
  const recorded = store.setup();
  const mode = running ? state.mode : (recorded?.project || recorded?.allProjects) ? 'PRIVATE' : 'SYNTHETIC';
  const config = store.config({ allowMissing: display && state.mode === 'LOCAL', mode });
  const setup = mode === 'PRIVATE' ? privateSetup(store) : null;
  const dir = () => {
    const selected = store.syntheticLocation();
    if (running && state.mode === 'SYNTHETIC' && state.dir !== selected) throw new Error('Use the synthetic hub directory selected when the bridge started.');
    return selected;
  };
  const open = () => {
    if (mode === 'RUNS') return { db: openHub(state.dir, { busyTimeout: 250 }) };
    if (!setup) return store.openSynthetic(dir());
    checkHub(store, setup);
    return store.openPrivate(setup.hub, setup.project, setup.checkpointWrite, display, setup.allProjects);
  };
  if (display) {
    let db;
    try {
      if (running || config.clients.some(client => client.approved)) ({ db } = open());
      const clients = config.clients.map(client => ({
        id: client.id, name: displayClientString(client.name, 80), name_source: 'client',
        created: client.created, last_used: client.last_used,
        token_endpoint_auth_method: clientAuthMethod(client),
        approved: client.approved, revoked: client.revoked, images: client.images === true,
        projects: db && client.approved && !client.revoked ?
          (mode === 'RUNS' ? connectorGrants(db, client.id) : grants(db, client.id)) : [],
        ...(setup?.allProjects && { global: Boolean(db && client.approved && !client.revoked &&
          db.prepare('SELECT 1 FROM access_grants WHERE provider_account_id = ? AND project_id IS NULL').get(client.id)) })
      }));
      let updateWaiting = Boolean(state.update_waiting);
      if (running && !updateWaiting && state.stamp && state.root === installRoot) {
        const diskStamp = installStamp(installRoot);
        if (diskStamp !== state.stamp && diskStamp !== state.failed_stamp) updateWaiting = true;
      }
      console.log(JSON.stringify(command === 'clients' ? clients : {
        mode: running ? mode : 'LOCAL', running, port: running ? state.port : config.port,
        ...(running && { version: state.version ?? null, update_waiting: updateWaiting }),
        clients
      }));
    } finally { db?.close(); }
    return;
  }

  if (['allow-images', 'deny-images'].includes(command)) {
    for (const source of ['PRIVATE', 'RUNS']) {
      const saved = source === mode ? config : store.config({ mode: source });
      const client = saved.clients.find(record => record.id === args[0] && record.approved && !record.revoked);
      if (!client) continue;
      client.images = command === 'allow-images';
      store.saveConfig(saved, source);
      console.log(client.images ? 'Image generation allowed for this client.' : 'Image generation disabled for this client.');
      return;
    }
    throw new Error('Image access requires an approved private or runs-only client.');
  }

  const client = config.clients.find(record => record.id === args[0] && !record.revoked);
  if (!client) throw new Error('Unknown or revoked client.');
  if (command === 'revoke') {
    client.revoked = true;
    store.saveConfig(config, mode);
    // Only a running bridge writes the sign-in file: it reads the revoked record above, refuses the
    // client at once and drops its saved sign-ins on its next request. With no bridge, delete them here.
    if (mode === 'PRIVATE' && !running) store.removeTokens(client.id);
    console.log('Client revoked.');
    return;
  }

  if (mode === 'RUNS') throw new Error('Use spar runs grant or ungrant with this client ID.');
  if (!client.approved) throw new Error('Approve the client through OAuth first.');
  const { db } = open();
  try {
    transaction(db, () => {
      requireRemoteAccount(db, client.id);
      if (args[1] === 'global') {
        changeGlobalGrant(db, command, client.id, setup, values['checkpoint-write']);
        return;
      }
      const project = db.prepare('SELECT id FROM projects WHERE id = ? OR name = ? ORDER BY id = ? DESC LIMIT 1')
        .get(args[1], args[1], args[1]);
      if (!project || (setup && !setup.allProjects && project.id !== setup.project)) throw new Error('Unknown or unselected project.');
      if (setup && values['checkpoint-write'] && !setup.checkpointWrite) {
        throw new Error('Owner setup does not allow checkpoint writing.');
      }
      if (command === 'grant') grant(db, client.id, project.id);
      else db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id = ?').run(client.id, project.id);
      if (values['checkpoint-write']) db.prepare('INSERT OR IGNORE INTO remote_checkpoint_grants VALUES (?, ?)').run(client.id, project.id);
      else if (command === 'ungrant') db.prepare('DELETE FROM remote_checkpoint_grants WHERE account_id = ? AND project_id = ?').run(client.id, project.id);
    });
  } finally { db.close(); }
  console.log((args[1] === 'global' ? 'Global history access' : 'Project access') +
    (command === 'grant' ? ' granted.' : ' removed.'));
}

async function runRemote([command, ...argv]) {
  const spec = {
    setup: [0, { tailscale: { type: 'boolean' }, 'all-projects': { type: 'boolean' } }], watch: [0, {}], doctor: [0, {}], reset: [0, { 'delete-tunnel': { type: 'boolean' } }],
    init: [0, {}], status: [0, {}], stop: [0, {}], clients: [0, {}], revoke: [1, {}],
    'allow-images': [1, {}], 'deny-images': [1, {}],
    pending: [0, {}], approve: [1, { runs: { type: 'string', multiple: true }, global: { type: 'boolean' } }], deny: [1, {}],
    grant: [2, { 'checkpoint-write': { type: 'boolean' } }], ungrant: [2, {}],
    start: [0, { runs: { type: 'boolean' }, synthetic: { type: 'boolean' }, private: { type: 'boolean' }, port: { type: 'string' } }]
  };
  if (!Object.hasOwn(spec, command)) throw new Error(usage);
  const [count, options] = spec[command];
  let parsed;
  try { parsed = parseArgs({ args: argv, allowPositionals: true, options }); }
  catch { throw new Error(usage); }
  const { positionals, values } = parsed;
  if (positionals.length !== count) throw new Error(usage);
  if (command === 'start' && !values.synthetic && !values.private && !values.runs) {
    throw new Error('Remote mode is LOCAL. Choose spar remote start --synthetic, --private or --runs explicitly.');
  }
  if (command === 'start' && values.runs && (values.private || values.synthetic)) throw new Error('Choose one remote mode.');
  if (command === 'start' && values.private && (values.synthetic || values.port !== undefined)) {
    throw new Error('Private mode uses the port and hostname from spar remote setup.');
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 5)) throw new Error('Remote requires Node 22.5 or later.');
  if (!sqlite()) throw new Error('Remote requires Node 22.5 or later. Early Node 22 releases need --experimental-sqlite.');
  const store = storage();
  if (command === 'init') {
    store.init();
    console.log('Remote configuration ready. Start synthetic mode explicitly to open a listener.');
  } else if (command === 'setup') {
    await tunnel.setupPrivate(store, (setup, signal) => start(store, { verify: true }, setup, signal),
      { tailscale: values.tailscale, allProjects: values['all-projects'] });
  } else if (command === 'watch') {
    await watch(store);
  } else if (command === 'doctor') {
    return await doctor(store, isRunning) ? 0 : 2;
  } else if (command === 'reset') {
    await tunnel.reset(store, values['delete-tunnel'], isRunning);
  } else if (command === 'start') {
    if (values.private) {
      const setup = privateSetup(store);
      // The activation state keeps reset out while the bridge runs. The setup
      // snapshot is checked again before the bridge can serve private requests.
      await start(store, values, setup);
    } else {
      if (values.runs) store.init();
      await start(store, values);
    }
  } else if (command === 'stop') {
    if (store.state().run === undefined) {
      console.log('Remote stopped.');
      return 0;
    }
    const run = await locked(store, () => store.lock(() => {
      const state = store.state();
      if (!isRunning(state)) {
        store.clearState();
        return null;
      }
      store.saveState({ ...state, mode: 'LOCAL' });
      return state.run;
    }, 'activation'));
    for (let retry = 0; run && store.state().run === run && isRunning(store.state()); retry++) {
      if (retry === 100) throw new Error('Remote access is disabled. The listener has not exited yet.');
      await delay(20);
    }
    console.log('Remote stopped.');
  } else if (['pending', 'approve', 'deny'].includes(command)) {
    await locked(store, () => managePending(store, command, positionals[0], values));
  } else {
    if (command === 'status' || command === 'clients') manage(store, command, positionals, values);
    else await locked(store, () => manage(store, command, positionals, values));
  }
  return 0;
}

module.exports = { runRemote };
