'use strict';
const http = require('node:http');
const net = require('node:net');
const dns = require('node:dns');
const os = require('node:os');
const { timingSafeEqual } = require('node:crypto');

// Provider-hosted search shares the inference connection. No user URL is added here.
const manifest = Object.freeze({
  claude: Object.freeze(['api.anthropic.com', 'claude.ai', 'platform.claude.com', 'console.anthropic.com']),
  codex: Object.freeze(['api.openai.com', 'chatgpt.com', 'auth.openai.com', 'auth0.openai.com']),
  // agy's model service, on the daily and the stable channel, and the refresh of its Google sign-in.
  // www.googleapis.com is agy's account check at every start. It also serves Google Drive and other upload
  // services. Inside a tunnel agy could name yet another Google host in a request, which the proxy cannot see,
  // and for Gemini only the clear outer TLS name is checked (DECISIONS 42 and the entries of 23 Dec 2026).
  gemini: Object.freeze(['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com', 'oauth2.googleapis.com', 'www.googleapis.com'])
});

const ranges = { ipv4: [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]],
ipv6: [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] };

// Only ordinary public addresses: never this computer, the local network or a reserved range, so a listed
// name that resolves to one of them goes nowhere.
function publicAddress(address) {
  const family = net.isIP(address);
  if (!family || address.includes('%')) return false;
  // 2000::/3 leaves out mapped IPv4, NAT64, local and multicast addresses.
  if (family === 6 && !/^[23][\da-f]{3}:/i.test(address)) return false;
  const type = 'ipv' + family;
  const blocked = new net.BlockList();
  for (const [base, bits] of ranges[type]) blocked.addSubnet(base, bits, type);
  for (const own of Object.values(os.networkInterfaces()).flat()) {
    if (net.isIP(own.address) === family) blocked.addAddress(own.address, type);
  }
  return !blocked.check(address, type);
}

// A lookup for net.connect that hands over public addresses only. The connection uses the address that was
// checked, so a second lookup cannot change it. nowhere hears of a name without a public address.
const checkedLookup = (lookup, nowhere) => (name, options, done) => lookup(name, { ...options, all: true }, (error, found) => {
  if (error) return done(error);
  const list = found.filter(entry => publicAddress(entry.address));
  if (!list.length) nowhere(name);
  if (!list.length) return done(Object.assign(new Error('No public address'), { code: 'EACCES' }));
  if (options.all) return done(null, list);
  done(null, list[0].address, list[0].family);
});

function target(authority, hosts) {
  return hosts.find(host => authority === host + ':443');
}

// ECH and the older ESNI draft can hide the real name from the proxy, so either refuses the tunnel. The one
// exception is ECH from Gemini code turns, whose agy always sends it (DECISIONS, "Gemini code turns and ECH").
// The proxy then sees the outer name only and cannot tell a filler value from real ECH.
const ECH = 0xfe0d, ESNI = 0xffce;
// The body must be exactly an outer ECHClientHello: type 0, KDF, AEAD, config id, a key and a payload.
function outerEch(data) {
  let at = 6;
  for (let field = 0; field < 2; field++) {
    if (at + 2 > data.length || !data.readUInt16BE(at)) throw new Error('Bad ECH');
    at += 2 + data.readUInt16BE(at);
  }
  if (data[0] !== 0 || at !== data.length) throw new Error('Bad ECH');
}
function serverName(data) {
  if (data.length < 5 || data.readUInt16BE(0) !== data.length - 2 || data[2] !== 0) throw new Error('One host name required');
  const size = data.readUInt16BE(3);
  const name = data.subarray(5).toString('latin1');
  if (!size || 5 + size !== data.length || !/^[a-z0-9.-]+$/i.test(name)) throw new Error('One host name required');
  return name.toLowerCase();
}
// The SNI host name in the TLS ClientHello at the start of buf. Null while the first record is still
// arriving. Throws for anything else: not TLS, no SNI, several names, ECH, a repeated extension, or
// a ClientHello split across records. With ech, one well-formed outer ECH passes, the name returned is the
// clear outer SNI, and onEch hears of it once the whole hello has passed.
function clientHello(buf, { ech = false, onEch } = {}) {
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
  let name = null, hasEch = false;
  while (at < end) {
    const type = u16();
    const data = take(u16());
    if (seen.has(type) || type === ESNI || (type === ECH && !ech)) throw new Error('Refused extension');
    seen.add(type);
    if (type === 0) name = serverName(data);
    if (type === ECH) {
      outerEch(data);
      hasEch = true;
    }
  }
  if (!name) throw new Error('Missing SNI');
  if (hasEch) onEch?.();
  return name;
}

// The user name in the proxy address of a turn. The password is that turn's token.
const USER = 'spar';
function authorized(header, token) {
  const given = Buffer.from(String(header ?? '')), wanted = Buffer.from('Basic ' + Buffer.from(USER + ':' + token).toString('base64'));
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

// token: only requests that carry it are passed on and audited, so another program on this computer cannot
// use the proxy or add to its record. nowhere: hears of a listed name without a public address.
// echPassed: hears of the host of each tunnel passed on with ECH. lookup exists for the tests: a made-up resolver.
function start(hosts, lost = () => {}, audit = () => {}, { lookup = dns.lookup, token, nowhere = () => {}, echPassed = () => {} } = {}) {
  // Only Gemini's own manifest entry allows ECH. A copy or a longer list does not, and no caller can ask for it.
  const ech = hosts === manifest.gemini;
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
    if (token && !authorized(request.headers['proxy-authorization'], token)) {
      return client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="spar"\r\nConnection: close\r\n\r\n');
    }
    const host = target(request.url, hosts);
    audit(request.url);
    if (!host) return client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    // The CONNECT authority alone proves nothing: a shared CDN edge routes by SNI. Nothing goes
    // upstream until the ClientHello names the same host, in clear SNI. For Gemini that may be the outer SNI
    // of an ECH hello, and a hidden inner name is then not checked.
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    let hello = head;
    const timer = setTimeout(() => client.destroy(), 10000);
    client.once('close', () => clearTimeout(timer));
    const read = chunk => {
      hello = Buffer.concat([hello, chunk]);
      let name, sentEch = false;
      try { name = clientHello(hello, { ech, onEch: () => { sentEch = true; } }); } catch { return client.destroy(); }
      if (name === null) return;
      client.removeListener('data', read);
      client.pause();
      clearTimeout(timer);
      if (name !== host) return client.destroy();
      const upstream = net.connect({ host, port: 443, lookup: checkedLookup(lookup, nowhere) }, () => {
        if (sentEch) echPassed(host);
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
      const { port } = server.address();
      resolve({ port, url: `http://${token ? `${USER}:${token}@` : ''}127.0.0.1:${port}`, close });
    });
  });
}
module.exports = { start, target, manifest, clientHello, publicAddress };
