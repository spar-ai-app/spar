'use strict';

const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { sqlite, grant, transaction } = require('../hub/store');
const { storage, portNumber, displayClientString } = require('./state');

const usage = 'Use spar remote init, start --synthetic [--port N], status, stop, clients, pending, approve <request-id>, deny <request-id>, revoke <client>, grant <client> <project> [--checkpoint-write], or ungrant <client> <project>.';

function isRunning(state) {
  if (!state.pid) return false;
  try { process.kill(state.pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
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

function allowPrivate() {
  // PRIVATE activation gate. Enable only after acceptance tests and explicit owner approval of one project.
  throw new Error('Private mode is not enabled until the acceptance tests pass and the owner authorizes one project.');
}

async function start(store, values) {
  const publicUrl = publicOrigin();
  const { attachBridge, loopbackServer } = require('./bridge');
  const server = loopbackServer();
  const { activation, db, identity } = await locked(store, () => {
    const config = store.config();
    if (isRunning(store.state())) throw new Error('A remote instance is already running.');
    const port = values.port === undefined ? config.port : Number(values.port);
    if (!portNumber(port) || (values.port !== undefined && !/^\d+$/.test(values.port))) {
      throw new Error('Use a port from 0 to 65535.');
    }
    const dir = store.syntheticLocation();
    const opened = store.openSynthetic(dir, true);
    const activation = { mode: 'SYNTHETIC', pid: process.pid, run: randomUUID(), port, dir };
    try { store.saveState(activation); }
    catch (error) { opened.db.close(); throw error; }
    return { activation, ...opened };
  }, 'activation');

  let interval;
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const closed = new Promise(resolve => server.once('close', resolve));
    server.listen(activation.port, '127.0.0.1');
    try { await once(server, 'listening'); }
    catch { throw new Error('Could not bind the remote loopback listener.'); }
    await locked(store, () => {
      const state = store.state();
      if (state.run !== activation.run || state.mode !== 'SYNTHETIC') throw new Error('Remote activation ended.');
      activation.port = server.address().port;
      store.saveState(activation);
      const local = 'http://127.0.0.1:' + activation.port;
      const issuer = publicUrl ?? local;
      attachBridge(server, { activation, db, identity, store, issuer, local, print: console.log });
      console.log('Synthetic MCP listening at ' + local + '/mcp');
      if (publicUrl) console.log('Public MCP endpoint: ' + issuer + '/mcp');
      console.log('Quick tunnel for testing: cloudflared tunnel --url ' + local);
      if (!publicUrl) {
        console.log('Tunnel requests are refused until you restart with SPAR_REMOTE_PUBLIC_URL set to the tunnel HTTPS origin. See docs/REMOTE.md.');
      }
    }, 'activation');
    interval = setInterval(() => {
      try {
        const state = store.state();
        if (state.run === activation.run && state.mode === 'SYNTHETIC') return;
      } catch { /* unreadable state also ends activation */ }
      // Signal from inside the bridge so a stale state file cannot signal a reused PID.
      if (process.platform === 'win32') stop();
      else process.kill(process.pid, 'SIGTERM');
    }, 50);
    await closed;
  } finally {
    clearInterval(interval);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (server.listening) stop();
    db.close();
    await locked(store, () => {
      if (store.state().run === activation.run) store.clearState();
    }, 'activation');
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

function managePending(store, command, id) {
  const state = store.state();
  const running = state.mode === 'SYNTHETIC' && isRunning(state);
  const requests = running ? store.pending(state.run, Date.now()) : [];
  if (command === 'pending') {
    console.log(JSON.stringify(requests.filter(request => !request.approved)
      .map(({ id, name, redirect_uri, created }) => ({ id, name, redirect_uri, created }))));
    return;
  }
  const request = requests.find(request => request.id === id);
  if (!request) throw new Error('Unknown or expired approval request.');
  if (command === 'approve') request.approved = true;
  store.savePending(state.run, command === 'deny' ? requests.filter(record => record !== request) : requests);
  console.log(command === 'approve' ? 'Request approved.' : 'Request denied.');
}

function manage(store, command, args, values) {
  const display = command === 'status' || command === 'clients';
  const state = store.state();
  const config = store.config({ allowMissing: display && state.mode === 'LOCAL' });
  const running = state.mode === 'SYNTHETIC' && isRunning(state);
  const dir = () => {
    const selected = store.syntheticLocation();
    if (running && state.dir !== selected) throw new Error('Use the synthetic hub directory selected when the bridge started.');
    return selected;
  };
  if (display) {
    let db;
    try {
      if (running || config.clients.some(client => client.approved)) ({ db } = store.openSynthetic(dir()));
      const clients = config.clients.map(client => ({
        id: client.id, name: displayClientString(client.name, 80), name_source: 'client',
        created: client.created, last_used: client.last_used,
        approved: client.approved, revoked: client.revoked,
        projects: db && client.approved && !client.revoked ? grants(db, client.id) : []
      }));
      console.log(JSON.stringify(command === 'clients' ? clients : {
        mode: running ? 'SYNTHETIC' : 'LOCAL', running, port: running ? state.port : config.port, clients
      }));
    } finally { db?.close(); }
    return;
  }

  const client = config.clients.find(record => record.id === args[0] && !record.revoked);
  if (!client) throw new Error('Unknown or revoked client.');
  if (command === 'revoke') {
    client.revoked = true;
    store.saveConfig(config);
    console.log('Client revoked.');
    return;
  }

  if (!client.approved) throw new Error('Approve the client through OAuth first.');
  const { db } = store.openSynthetic(dir());
  try {
    transaction(db, () => {
      const account = db.prepare("SELECT id FROM provider_accounts WHERE id = ? AND provider = 'remote'").get(client.id);
      if (!account) throw new Error('Client account is missing from the synthetic hub.');
      const project = db.prepare('SELECT id FROM projects WHERE id = ? OR name = ? ORDER BY id = ? DESC LIMIT 1')
        .get(args[1], args[1], args[1]);
      if (!project) throw new Error('Unknown synthetic project.');
      if (command === 'grant') grant(db, client.id, project.id);
      else db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id = ?').run(client.id, project.id);
      if (values['checkpoint-write']) db.prepare('INSERT OR IGNORE INTO remote_checkpoint_grants VALUES (?, ?)').run(client.id, project.id);
      else if (command === 'ungrant') db.prepare('DELETE FROM remote_checkpoint_grants WHERE account_id = ? AND project_id = ?').run(client.id, project.id);
    });
  } finally { db.close(); }
  console.log(command === 'grant' ? 'Project access granted.' : 'Project access removed.');
}

async function runRemote([command, ...argv]) {
  const spec = {
    init: [0, {}], status: [0, {}], stop: [0, {}], clients: [0, {}], revoke: [1, {}],
    pending: [0, {}], approve: [1, {}], deny: [1, {}],
    grant: [2, { 'checkpoint-write': { type: 'boolean' } }], ungrant: [2, {}],
    start: [0, { synthetic: { type: 'boolean' }, private: { type: 'boolean' }, port: { type: 'string' } }]
  };
  if (!Object.hasOwn(spec, command)) throw new Error(usage);
  const [count, options] = spec[command];
  let parsed;
  try { parsed = parseArgs({ args: argv, allowPositionals: true, options }); }
  catch { throw new Error(usage); }
  const { positionals, values } = parsed;
  if (positionals.length !== count) throw new Error(usage);
  if (command === 'start' && values.private) allowPrivate();
  if (command === 'start' && !values.synthetic) throw new Error('Remote mode is LOCAL. Use spar remote start --synthetic to activate it.');
  if (!sqlite()) throw new Error('Remote requires Node 22.5 or later. Early Node 22 releases need --experimental-sqlite.');
  const store = storage();
  if (command === 'init') {
    store.init();
    console.log('Remote configuration ready. Start synthetic mode explicitly to open a listener.');
  } else if (command === 'start') {
    await start(store, values);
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
    await locked(store, () => managePending(store, command, positionals[0]));
  } else {
    if (command === 'status' || command === 'clients') manage(store, command, positionals, values);
    else await locked(store, () => manage(store, command, positionals, values));
  }
  return 0;
}

module.exports = { runRemote };
