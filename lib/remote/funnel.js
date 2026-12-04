'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const macApp = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const prerequisites = 'Enable MagicDNS and HTTPS Certificates in the Tailscale DNS admin console, and ask your tailnet admin to grant the funnel node attribute to this device on HTTPS port 443.';
const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const dnsName = new RegExp('^(?=.{1,253}$)(?:' + label + '\\.){2,}ts\\.net$');
const validHostname = name => typeof name === 'string' && dnsName.test(name);
const normalize = name => typeof name === 'string' ? name.toLowerCase().replace(/\.$/, '') : '';
const record = value => value && typeof value === 'object' && !Array.isArray(value);

async function json(file, args, message, signal) {
  try {
    const { stdout } = await exec(file, args, { timeout: 10_000, windowsHide: true, signal });
    return JSON.parse(stdout);
  } catch {
    signal?.throwIfAborted();
    throw new Error(message);
  }
}

async function inspect(expected, signal) {
  let file = 'tailscale';
  const help = async () => {
    try {
      const result = await exec(file, ['funnel', '--help'], { timeout: 10_000, windowsHide: true, signal });
      return result.stdout + result.stderr;
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === 'ENOENT') return null;
      return (error.stdout ?? '') + (error.stderr ?? '');
    }
  };
  let syntax = await help();
  if (syntax === null && process.platform === 'darwin') {
    file = macApp;
    syntax = await help();
  }
  if (syntax === null) throw new Error('Install the official Tailscale CLI and sign in to your tailnet.');
  if (!/\bforeground\b/i.test(syntax) || !/--bg\b/.test(syntax) || !/--https\b/.test(syntax)) {
    throw new Error('The installed Tailscale CLI lacks supported foreground Funnel syntax. Update Tailscale.');
  }
  const status = await json(file, ['status', '--json'], 'Could not read Tailscale status. Start Tailscale and sign in yourself.', signal);
  if (status?.BackendState !== 'Running') throw new Error('Start Tailscale and sign in to your tailnet yourself.');
  const hostname = normalize(status.Self?.DNSName);
  if (!validHostname(hostname)) throw new Error('Tailscale has no stable device DNS name. ' + prerequisites);
  if (expected && expected !== hostname) throw new Error('The Tailscale DNS name changed. Reset and run spar remote setup --tailscale.');
  const caps = new Set([
    ...Object.keys(status.Self?.CapMap ?? {}),
    ...(Array.isArray(status.Self?.Capabilities) ? status.Self.Capabilities : [])
  ]);
  if (!caps.has('https') || !Array.isArray(status.CertDomains) ||
      !status.CertDomains.some(name => normalize(name) === hostname)) {
    throw new Error('Tailscale HTTPS certificates are unavailable for this device. ' + prerequisites);
  }
  if (!caps.has('funnel') || ![...caps].some(cap => {
    if (typeof cap !== 'string' || !cap.startsWith('https://tailscale.com/cap/funnel-ports?')) return false;
    return new URL(cap).searchParams.get('ports')?.split(',').some(range => {
      if (!/^\d+(?:-\d+)?$/.test(range)) return false;
      const [first, last = first] = range.split('-').map(Number);
      return first <= 443 && last >= 443;
    });
  })) throw new Error('Tailscale Funnel is unavailable on HTTPS port 443. ' + prerequisites);
  return { file, hostname };
}

async function checkFree(file, port, signal) {
  const invalid = 'Could not read Tailscale Serve/Funnel configuration. Check tailscale serve status --json.';
  const config = await json(file, ['serve', 'status', '--json'], invalid, signal);
  function conflicts(data) {
    if (!record(data)) throw new Error(invalid);
    for (const key of ['TCP', 'Web', 'AllowFunnel', 'Foreground', 'Services']) {
      if (data[key] != null && !record(data[key])) throw new Error(invalid);
    }
    if (data.TCP?.['443'] || Object.keys(data.Web ?? {}).some(key => key.endsWith(':443')) ||
        Object.entries(data.AllowFunnel ?? {}).some(([key, enabled]) => enabled && key.endsWith(':443'))) return true;
    const targets = [
      ...Object.values(data.TCP ?? {}).map(handler => handler?.TCPForward),
      ...Object.values(data.Web ?? {}).flatMap(server => Object.values(server?.Handlers ?? {}).map(handler => handler?.Proxy))
    ];
    if (targets.some(target => typeof target === 'string' &&
        new RegExp(':' + port + '(?:[/?#]|$)').test(target))) return true;
    return Object.values(data.Foreground ?? {}).some(conflicts) || Object.values(data.Services ?? {}).some(conflicts);
  }
  if (config !== null && conflicts(config)) {
    throw new Error('Tailscale Serve or Funnel already uses HTTPS port 443 or local port ' + port + '. Free the conflicting route before starting spar.');
  }
}

module.exports = { validHostname, inspect, checkFree, prerequisites };
