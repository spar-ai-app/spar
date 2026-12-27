'use strict';
const assert = require('node:assert/strict');
const dns = require('node:dns');
const net = require('node:net');
const tls = require('node:tls');
const origLookup = dns.lookup;
let addr = '198.18.0.1';
dns.lookup = (h, o, cb) => {
  if (typeof o === 'function') cb = o;
  if (h === 'api.anthropic.com') return cb(null, [{ address: addr, family: 4 }]);
  return origLookup.call(dns, h, o, cb);
};
const { confined } = require('../../lib/confine-mac');
const owner = require('../../lib/ct6c/owner');
const origRun = owner.run;
function connect(port) {
  return new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1', () => {
      let buf = Buffer.alloc(0);
      s.on('data', d => {
        buf = Buffer.concat([buf, d]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0 || !String(buf.subarray(0, end)).startsWith('HTTP/1.1 200')) return;
        const rest = buf.subarray(end + 4);
        const t = tls.connect({ socket: s, servername: 'api.anthropic.com' });
        t.on('error', () => {});
        t.on('close', () => resolve());
        if (rest.length) t.write(rest);
      });
      s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
    });
    s.on('error', () => resolve());
  });
}
async function main() {
  owner.run = async opts => {
    opts.options.onChild({ stdin: { destroy() {} } });
    await connect(opts.port);
    return { result: { code: 1, stderr: '', stdout: '' }, files: {} };
  };
  for (const web of [true, false]) {
    await assert.rejects(() => confined('claude', {}, [], { web }, () => {}), err => {
      assert.match(err.message, /api\.anthropic\.com/);
      assert.match(err.message, /DNS, VPN or filter/);
      return true;
    });
  }
  addr = '93.184.216.34';
  owner.run = async opts => {
    opts.options.onChild({ stdin: { destroy() {} } });
    return { result: { code: 0, stderr: '', stdout: 'ok' }, files: {} };
  };
  assert.deepEqual(await confined('claude', {}, [], { web: false }, () => {}), { code: 0, stderr: '', stdout: 'ok' });
  owner.run = origRun;
  dns.lookup = origLookup;
}
main().catch(err => { console.error(err); process.exitCode = 1; });
