'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');
const os = require('node:os');
const { once } = require('node:events');

const LIMIT = 1024;
const HOST = 'api2.cursor.sh';
const MESSAGE = 'Cursor could not connect through the local proxy. Check your network and try again.';
const networkError = () => Object.assign(new Error(MESSAGE), { network: true });
const forbidden = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
const lines = ['1.0', '1.1'].map(version => Buffer.from('CONNECT ' + HOST + ':443 HTTP/' + version + '\r\n'));

// Only ordinary global unicast. Also exclude this machine's public interface addresses.
function publicAddress(address) {
  const family = net.isIP(address);
  if (!family || address.includes('%')) return false;
  const blocked = new net.BlockList();
  for (const [base, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
    ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
    blocked.addSubnet(base, bits);
  }
  // 2000::/3 excludes mapped IPv4, NAT64, local and multicast addresses.
  if (family === 6 && !/^[23][\da-f]{3}:/i.test(address)) return false;
  for (const [base, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
    blocked.addSubnet(base, bits, 'ipv6');
  }
  for (const { address: local } of Object.values(os.networkInterfaces()).flat()) {
    blocked.addAddress(local, net.isIPv6(local) ? 'ipv6' : 'ipv4');
  }
  return !blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

function runStatus() {
  const seen = new Set();
  return {
    record(event) { seen.add(event); },
    error() {
      if (seen.has('drop')) return Object.assign(new Error('The local proxy reached its limit of ' + LIMIT + ' connections.'), { connectionLimit: true });
      if (seen.has('listener') || seen.has('dns') || (seen.has('connectError') && !seen.has('opened'))) return networkError();
      return null;
    },
  };
}

// Compare the request line byte by byte. Discard headers as they arrive, keeping only
// the length and the position in the final CRLF pair. Never parse or log credentials.
function tunnel(client, record, { lookup = dns.lookup, connect = net.connect, track } = {}) {
  let upstream, ready = false, length = 0, matched = 0, candidates = lines;
  const end = [13, 10, 13, 10];
  const stop = () => { client.destroy(); upstream?.destroy(); };
  const refuse = () => {
    client.pause();
    client.end(forbidden, stop);
  };
  client.on('close', () => upstream?.destroy()).on('error', stop);
  client.setTimeout(120000, stop);
  async function open() {
    let address;
    try {
      ({ address } = await lookup(HOST));
      if (client.destroyed) return;
      if (!publicAddress(address)) {
        record('dns');
        return refuse();
      }
    } catch {
      if (client.destroyed) return;
      record('dns');
      return refuse();
    }
    try {
      upstream = connect({ host: address, port: 443 });
      track?.(upstream);
      upstream.on('error', () => {
        if (ready || client.destroyed) return stop();
        record('connectError');
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n', stop);
      });
      upstream.on('close', () => client.end());
      upstream.once('connect', () => {
        if (client.destroyed) return stop();
        ready = true;
        record('opened');
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        client.pipe(upstream).pipe(client);
      });
    } catch { record('connectError'); refuse(); }
  }
  function read(chunk) {
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      if (length < lines[0].length) {
        candidates = candidates.filter(line => line[length] === byte);
        if (!candidates.length) return refuse();
      }
      if (++length > 16384) return refuse();
      matched = byte === end[matched] ? matched + 1 : Number(byte === 13);
      if (matched === end.length) {
        client.pause();
        client.removeListener('data', read);
        if (i + 1 < chunk.length) client.unshift(Buffer.from(chunk.subarray(i + 1)));
        return open();
      }
    }
  }
  client.on('data', read);
  return stop;
}

async function shutdown(servers, connections) {
  let timer;
  const failure = () => Object.assign(new Error('Could not close the local proxy or probe connections.'), { shutdown: true });
  try {
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(failure()), 5000);
    });
    const closing = servers.map(server => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    }));
    for (const socket of connections) {
      closing.push(new Promise(resolve => socket.once('close', resolve)));
      socket.destroy();
    }
    const results = await Promise.race([Promise.allSettled(closing), timeout]);
    if (results.some(result => result.status === 'rejected')) throw failure();
  } finally { clearTimeout(timer); }
}

async function withProxy(task) {
  const connections = new Set(), servers = [];
  function track(socket) {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  }
  function createServer(accept) {
    const server = net.createServer(client => {
      track(client);
      accept(client);
    });
    server.once('listening', () => servers.push(server));
    return server;
  }
  const status = runStatus();
  const server = createServer(client => tunnel(client, status.record, { track }));
  server.maxConnections = LIMIT;
  server.on('error', () => status.record('listener')).on('drop', () => status.record('drop'));
  try {
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    } catch { throw networkError(); }
    return await task(server.address().port, status.error, createServer);
  } finally {
    await shutdown(servers, connections);
  }
}

module.exports = { withProxy, runStatus, networkError, tunnel, publicAddress, HOST };
