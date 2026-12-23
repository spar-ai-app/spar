'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { displayClientString } = require('./state');
const tunnel = require('./tunnel');
const funnel = require('./funnel');

function activityLabel(value) {
  const label = String(value).replace(/spar_(?:access|refresh|code|csrf)_[a-f0-9]{48}/gi, '[redacted]');
  return displayClientString(label, 80).replaceAll('|', '\\u{7c}');
}

async function watch(store, { signal, interval = 250, print = console.log } = {}) {
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  const active = signal ?? interrupt.signal;
  const readAudit = store.auditReader();
  readAudit();
  let seen = new Set();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    print('Watching remote activity. Press Ctrl-C to exit.');
    while (!active.aborted) {
      const state = store.state();
      const known = new Map();
      for (const mode of ['SYNTHETIC', 'PRIVATE', 'RUNS']) {
        for (const client of store.config({ allowMissing: true, mode }).clients) {
          // Only SPAR's own id: app-supplied names can carry arbitrary text. Names are shown by spar remote clients.
          known.set(client.id, 'client ' + String(client.id).slice(-8));
        }
      }
      for (const event of readAudit()) {
        if (!event || !Number.isFinite(Date.parse(event.time)) || !['ok', 'error'].includes(event.result) ||
            !Number.isSafeInteger(event.bytes) || event.bytes < 0) continue;
        const client = known.get(event.client_id) ?? 'Unknown client';
        const tool = /^spar_[a-z_]{1,50}$/.test(event.tool) ? event.tool : 'unknown tool';
        const project = event.project ? activityLabel(event.project) : '(none)';
        print(new Date(event.time).toISOString() + ' | ' + client + ' | ' + tool + ' | project ' + project +
          ' | ' + event.result + ' | ' + event.bytes + ' bytes');
      }
      const pending = state.mode === 'LOCAL' ? [] : store.pending(state.run, Date.now());
      const current = new Set();
      for (const { id, name, created, approved } of pending) {
        if (approved || !/^[a-f0-9]{16}$/.test(id) || !Number.isFinite(Date.parse(created))) continue;
        if (!seen.has(id)) print(new Date(created).toISOString() + ' | new connection request | approval needed: spar remote approve ' + id);
        current.add(id);
      }
      seen = current;
      try { await delay(interval, undefined, { signal: active }); }
      catch (error) { if (!active.aborted) throw error; }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function discoveryResponse(base) {
  try {
    const response = await fetch(base + '/.well-known/oauth-authorization-server',
      { redirect: 'manual', signal: AbortSignal.timeout(2500) });
    await response.body?.cancel();
    return response;
  } catch { return false; }
}

async function doctor(store, isRunning) {
  let healthy = true;
  const check = async (label, work, fix) => {
    try {
      const result = await work();
      if (!result) throw new Error();
      console.log(label + ' is ready.');
      return result;
    } catch (error) {
      healthy = false;
      console.log(label + ' needs attention. ' + (fix ?? require('../clean').clean(error.message)));
    }
  };
  const active = store.state();
  if (active.mode === 'RUNS' && isRunning(active)) {
    const issuer = active.issuer;
    const local = 'http://127.0.0.1:' + active.port;
    await check('Runs-only loopback bridge', async () => (await discoveryResponse(local))?.headers.get('SPAR-Activation') === active.run,
      'Restart spar remote start --runs.');
    await check('Quick tunnel and OAuth discovery', async () => (await discoveryResponse(issuer))?.headers.get('SPAR-Activation') === active.run,
      'Check cloudflared and restart spar remote start --runs.');
    return healthy;
  }
  const recorded = store.setup();
  const state = store.state();
  const running = state.mode === 'PRIVATE' && isRunning(state);
  const tailscale = recorded?.provider === 'tailscale';
  const setup = await check('Private setup', () => tunnel.validateSetup(recorded, store.config().port),
    tailscale ? 'Run spar remote setup --tailscale and select a scope.' : 'Run spar remote setup and select a scope.');
  if (tailscale) {
    await check('Tailscale Funnel', async () => {
      const device = await funnel.inspect(recorded.hostname);
      if (!running) await funnel.checkFree(device.file, recorded.port);
      return true;
    });
  } else {
    await check('cloudflared', tunnel.version, 'Install the official cloudflared CLI and run spar remote setup.');
    await check('Named tunnel', async () => {
      if (!recorded) return false;
      tunnel.validateSetup(recorded, store.config().port, false);
      return await tunnel.findTunnel(recorded.name) === recorded.id;
    }, 'Check cloudflared login and the tunnel name. Reset and set up again if the tunnel changed.');
    await check('Tunnel configuration', () => {
      tunnel.checkFiles(store, recorded);
      return true;
    }, 'Run spar remote setup, or reset if the config changed.');
  }
  const local = running ? 'http://127.0.0.1:' + state.port : null;
  const issuer = setup ? 'https://' + setup.hostname : null;
  const signal = new AbortController().signal;
  const localResponse = await check('Local bridge', async () => {
    const response = local && await discoveryResponse(local);
    return response?.headers.get('spar-activation') === state.run && response;
  }, 'Start private mode and check the configured port.');
  // An error page from the public host is not ready. The response is kept for the route check below.
  let publicResponse;
  await check('Public HTTPS', async () => {
    publicResponse = (issuer && await discoveryResponse(issuer)) || undefined;
    return publicResponse?.ok;
  },
    tailscale ? funnel.prerequisites : 'Check the hostname, Cloudflare TLS and the running tunnel.');
  const routed = localResponse && state.issuer === issuer && publicResponse?.headers.get('spar-activation') === state.run;
  await check('DNS route to this tunnel', () => routed,
    tailscale ? 'Start private mode and check Tailscale Funnel status and DNS propagation.' :
      'Start private mode. In Cloudflare, check that the hostname routes to the recorded tunnel ID.');
  await check('OAuth metadata', async () => routed &&
      await tunnel.probe(local, issuer, state.run, signal, { mcpChecks: false }) &&
      await tunnel.probe(issuer, issuer, state.run, signal, { mcpChecks: false }),
    'Check that local and public discovery advertise the setup hostname and endpoints.');
  return healthy;
}

module.exports = { watch, doctor };
