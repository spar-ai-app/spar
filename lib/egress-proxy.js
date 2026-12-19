'use strict';
const http = require('node:http');
const net = require('node:net');

// Provider-hosted search shares the inference connection. No user URL is added here.
const manifest = Object.freeze({
  claude: Object.freeze(['api.anthropic.com', 'claude.ai', 'platform.claude.com', 'console.anthropic.com']),
  codex: Object.freeze(['api.openai.com', 'chatgpt.com', 'auth.openai.com', 'auth0.openai.com'])
});

function target(authority, hosts) {
  return hosts.find(host => authority === host + ':443');
}

// ECH and the older ESNI draft hide the real name from the proxy, so either refuses the tunnel.
const hidden = new Set([0xfe0d, 0xffce]);
function serverName(data) {
  if (data.length < 5 || data.readUInt16BE(0) !== data.length - 2 || data[2] !== 0) throw new Error('One host name required');
  const size = data.readUInt16BE(3);
  const name = data.subarray(5).toString('latin1');
  if (!size || 5 + size !== data.length || !/^[a-z0-9.-]+$/i.test(name)) throw new Error('One host name required');
  return name.toLowerCase();
}
// The SNI host name in the TLS ClientHello at the start of buf. Null while the first record is still
// arriving. Throws for anything else: not TLS, no SNI, several names, ECH, a repeated extension, or
// a ClientHello split across records.
function clientHello(buf) {
  if (buf.length && buf[0] !== 0x16) throw new Error('Not a TLS handshake');
  if (buf.length < 5) return null;
  const size = buf.readUInt16BE(3);
  if (buf[1] !== 3 || size > 16384) throw new Error('Bad TLS record');
  if (buf.length < 5 + size) return null;
  const record = buf.subarray(5, 5 + size);
  const end = record.length;
  let at = 0;
  const take = n => {
    if (at + n > end) throw new Error('Truncated ClientHello');
    at += n;
    return record.subarray(at - n, at);
  };
  const u8 = () => take(1)[0];
  const u16 = () => take(2).readUInt16BE(0);
  if (u8() !== 1 || 4 + take(3).readUIntBE(0, 3) !== end) throw new Error('ClientHello must fill one record');
  take(34);
  take(u8());
  take(u16());
  take(u8());
  const extensionsLength = u16();
  if (at + extensionsLength !== end) throw new Error('Bad extensions');
  const seen = new Set();
  let name = null;
  while (at < end) {
    const type = u16();
    const data = take(u16());
    if (seen.has(type) || hidden.has(type)) throw new Error('Refused extension');
    seen.add(type);
    if (type === 0) name = serverName(data);
  }
  if (!name) throw new Error('Missing SNI');
  return name;
}

function start(hosts, lost = () => {}, audit = () => {}) {
  if (!hosts?.length || hosts.some(host => !/^[a-z][a-z0-9.-]+$/.test(host))) throw new Error('Missing provider hosts');
  const sockets = new Set();
  const track = socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };
  const server = http.createServer({ maxHeaderSize: 8192 }, (_, response) => response.writeHead(403).end());
  server.maxConnections = 64;
  server.on('connection', track);
  server.on('connect', (request, client, head) => {
    const host = target(request.url, hosts);
    audit(request.url);
    if (!host) return client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    // The CONNECT authority alone proves nothing: a shared CDN edge routes by SNI. Nothing goes
    // upstream until the ClientHello names the same host, in clear SNI.
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    let hello = head;
    const timer = setTimeout(() => client.destroy(), 10000);
    client.once('close', () => clearTimeout(timer));
    const read = chunk => {
      hello = Buffer.concat([hello, chunk]);
      let name;
      try { name = clientHello(hello); } catch { return client.destroy(); }
      if (name === null) return;
      client.removeListener('data', read);
      client.pause();
      clearTimeout(timer);
      if (name !== host) return client.destroy();
      const upstream = net.connect({ host, port: 443 }, () => {
        upstream.write(hello);
        upstream.pipe(client).pipe(upstream);
      });
      track(upstream);
      client.once('close', () => upstream.destroy());
      upstream.once('close', () => client.destroy());
    };
    client.on('data', read);
    client.resume();
    if (hello.length) read(Buffer.alloc(0));
  });
  return new Promise((resolve, reject) => {
    let stopping = false;
    const close = () => {
      stopping = true;
      for (const socket of sockets) socket.destroy();
      server.close();
    };
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const fail = () => { if (!stopping) { close(); lost(); } };
      server.on('error', fail);
      server.once('close', fail);
      resolve({ port: server.address().port, close });
    });
  });
}
module.exports = { start, target, manifest, clientHello };
