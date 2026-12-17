'use strict';

// Loaded only in the private remote test subprocesses. No sockets or Cloudflare calls.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const home = os.homedir();
if (process.env.SPAR_REMOTE_NO_RELOAD === undefined) process.env.SPAR_REMOTE_NO_RELOAD = '1';
const certDir = path.join(home, '.cloudflared');
const log = path.join(home, 'cloudflared-log');
const tailscaleLog = path.join(home, 'tailscale-log');
const serveConfig = path.join(home, 'serve-config');
const tailscaleStatus = path.join(home, 'tailscale-status');
const quickHost = 'test-connector.trycloudflare.com';
const tailscaleHost = 'spar.test-tailnet.ts.net';
const tailscaleCalls = args => fs.appendFileSync(tailscaleLog, args.join(' ') + '\n');
const record = path.join(home, 'tunnel-record');
const route = path.join(home, 'dns-record');
const id = '12345678-1234-abcd-1234-123456789012';
const credentials = path.join(certDir, id + '.json');
const calls = args => fs.appendFileSync(log, args.join(' ') + '\n');
const servers = new Map();
let tunnelPort;
let child;

net.Socket.prototype.connect = () => { throw new Error('Unexpected network connection'); };
http.Server.prototype.listen = function (port, host) {
  if (host !== '127.0.0.1') throw new Error('Expected loopback');
  queueMicrotask(() => {
    if (servers.has(port) || fs.existsSync(path.join(home, 'port-busy'))) {
      this.emit('error', new Error('Port busy'));
      return;
    }
    servers.set(port, this);
    this.emit('listening');
  });
  this.address = () => ({ port });
  this.close = callback => {
    if (servers.get(port) === this) servers.delete(port);
    queueMicrotask(() => { this.emit('close'); callback?.(); });
  };
  this.closeAllConnections = () => {};
  return this;
};

childProcess.execFile = (file, args, options, callback) => {
  if (file === 'tailscale' || file === '/Applications/Tailscale.app/Contents/MacOS/Tailscale') {
    tailscaleCalls(args);
    const command = args.join(' ');
    queueMicrotask(() => {
      if (fs.existsSync(path.join(home, 'no-tailscale'))) return callback(Object.assign(new Error('missing'), { code: 'ENOENT' }));
      if (command === 'funnel --help') return callback(null, 'Run in the foreground with --bg=false and --https=443.', '');
      if (command === 'status --json') return callback(null, fs.readFileSync(tailscaleStatus, 'utf8'), '');
      if (command === 'serve status --json') return callback(null, fs.readFileSync(serveConfig, 'utf8'), '');
      throw new Error('Unexpected Tailscale command: ' + command);
    });
    return;
  }
  if (file !== 'cloudflared' || Object.keys(options.env).some(key => /^TUNNEL_/i.test(key))) {
    throw new Error('Unexpected cloudflared command');
  }
  calls(args);
  const finish = (stdout = '', stderr = '') => callback(null, stdout, stderr);
  const fail = () => callback(new Error('Fake command refused'), '', '');
  queueMicrotask(() => {
    if (args[0] === '--version') {
      if (fs.existsSync(path.join(home, 'no-cloudflared'))) return fail();
      return finish('cloudflared version 2026.11.0');
    }
    if (args[1] === 'login') {
      fs.mkdirSync(certDir, { recursive: true });
      fs.writeFileSync(path.join(certDir, 'cert.pem'), 'synthetic-cert-material');
      return finish();
    }
    if (args[1] !== '--origincert' || args[2] !== path.join(certDir, 'cert.pem')) return fail();
    if (args[3] === 'list') return finish(fs.existsSync(record) ? fs.readFileSync(record, 'utf8') : 'null');
    if (args[3] === 'create') {
      fs.writeFileSync(record, JSON.stringify([{ name: args[4], id }]));
      fs.writeFileSync(credentials, 'synthetic-credential-material');
      return finish('Created tunnel ' + args[4] + ' with id ' + id,
        'Tunnel credentials written to ' + credentials + '. cloudflared chose this file.');
    }
    if (args[3] === 'route' && args[4] === 'dns' && args.length === 8 && args[5] === '--overwrite-dns=false' && args[6] === id) {
      if (fs.existsSync(route)) {
        if (fs.readFileSync(route, 'utf8') !== args[7]) return fail();
        return finish('', JSON.stringify({ message: args[7] + ' is already configured to route to your tunnel' }));
      }
      const hostname = fs.existsSync(path.join(home, 'different-dns-name')) ? args[7] + '.example.net' : args[7];
      fs.writeFileSync(route, hostname);
      return finish('', 'INF Added CNAME ' + hostname + ' which will route to this tunnel\n');
    }
    if (args[3] === 'delete' && args[4] === id && args.length === 5) {
      fs.unlinkSync(record);
      return finish();
    }
    return fail();
  });
};

childProcess.execFile[require('node:util').promisify.custom] = (file, args, options) => {
  const running = new Promise((resolve, reject) => {
    childProcess.execFile(file, args, options, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
  });
  if (args[1] === 'login') running.child = { stderr: Readable.from(['Fake login URL\n']) };
  return running;
};

const spawn = childProcess.spawn;
childProcess.spawn = (file, args, options) => {
  const fakeBin = path.join(__dirname, 'bin');
  const guarded = args[0] === path.join(__dirname, '..', '..', 'lib', 'connector-child.js');
  const fakePlayers = ['codex', 'claude'].flatMap(name => [
    path.join(fakeBin, name), path.join(__dirname, name + '-cli.js'),
  ]);
  if ([file, args[guarded ? 1 : 0]].some(arg => fakePlayers.includes(arg)) ||
      args.some(arg => typeof arg === 'string' && arg.endsWith(path.join('lib', 'remote', 'worker.js')))) {
    return spawn(file, args, options);
  }
  if (file === '/usr/bin/osascript') {
    const notification = new EventEmitter();
    notification.unref = () => {};
    return notification;
  }
  const isFunnel = file === 'tailscale';
  const isQuick = file === 'cloudflared' && args[1] === '--url';
  if (isFunnel) {
    if (args.join(' ') !== 'funnel --bg=false --https=443 http://127.0.0.1:8787') throw new Error('Unexpected Funnel child');
    tailscaleCalls(args);
    tunnelPort = 8787;
  } else if (isQuick) {
    tunnelPort = Number(new URL(args[2]).port);
  } else {
    if (file !== 'cloudflared' || args[0] !== 'tunnel' || args[1] !== '--config' ||
        args[3] !== 'run' || args.length !== 4) throw new Error('Unexpected child');
    calls(args);
    const config = JSON.parse(fs.readFileSync(args[2], 'utf8'));
    if (config.tunnel !== id) throw new Error('Unexpected tunnel ID');
    tunnelPort = Number(new URL(config.ingress[0].service).port);
  }
  child = new EventEmitter();
  child.exitCode = null;
  if (isQuick) child.stderr = Readable.from(['Quick Tunnel https://' + quickHost + ' |\n']);
  child.kill = (signal = 'SIGTERM') => {
    if (tunnelPort === undefined) return false;
    if (isFunnel && signal === 'SIGTERM' && fs.existsSync(path.join(home, 'stubborn-funnel'))) return true;
    tunnelPort = undefined;
    (isFunnel ? tailscaleCalls : calls)(['stopped']);
    queueMicrotask(() => child.emit('close', 0));
    return true;
  };
  queueMicrotask(() => child.emit('spawn'));
  return child;
};

// Tests end the fake Funnel the way a crash would: the route goes away and the child closes.
global.fakeFunnel = {
  exit() {
    if (tunnelPort === undefined) return false;
    tunnelPort = undefined;
    tailscaleCalls(['crashed']);
    child.exitCode = 1;
    queueMicrotask(() => child.emit('close', 1));
    return true;
  }
};

global.fetch = async (url, options = {}) => {
  const target = new URL(url);
  let port;
  if (target.origin === 'https://spar.example.com' && fs.readFileSync(route, 'utf8') === target.hostname) port = tunnelPort;
  else if (target.origin === 'https://' + quickHost) port = tunnelPort;
  else if (target.origin === 'https://' + tailscaleHost) port = tunnelPort;
  else if (target.protocol === 'http:' && target.hostname === '127.0.0.1') port = Number(target.port);
  else throw new Error('Unexpected fetch destination');
  const server = servers.get(port);
  if (!server) throw new Error('Fake bridge unavailable');
  const headers = Object.fromEntries(new Headers(options.headers));
  headers.host = target.protocol === 'https:' ? target.host : '127.0.0.1:' + port;
  const req = Readable.from(options.body === undefined ? [] : [Buffer.from(String(options.body))]);
  Object.assign(req, { url: target.pathname + target.search, method: options.method ?? 'GET', headers });
  req.complete = true;
  return new Promise(resolve => {
    const res = new EventEmitter();
    let status, headers;
    res.writeHead = (code, values) => { status = code; headers = values; };
    res.end = body => {
      res.writableEnded = true;
      resolve(new Response(body || null, { status, headers }));
      res.emit('finish');
    };
    server.emit('request', req, res);
  });
};

module.exports = { log, record, route, id, credentials, tailscaleLog, tailscaleHost, quickHost };
