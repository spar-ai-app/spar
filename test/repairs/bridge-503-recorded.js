'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
let sqlite;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) {
  console.log('skipped: this Node has no node:sqlite');
  process.exit(0);
}
const { attachBridge, loopbackServer } = require('../../lib/remote/bridge.js');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec('CREATE TABLE remote_checkpoint_grants (account_id TEXT, project_id TEXT)');
  const audits = [];
  const activation = { mode: 'SYNTHETIC', run: 'r1', pid: process.pid, dir, port: 0 };
  const store = {
    state: () => activation,
    config: () => ({ clients: [] }),
    lock: work => work(),
    audit: entry => audits.push(entry),
    checkSynthetic: () => {},
    saveConfig: () => {}
  };
  const front = {
    stale: false, generation: 1, lastSwitchMsAgo: null,
    onSwap: () => {}, prepare: async () => {}, dispatch: async () => ({ status: 200, body: '{}' }),
    oauth: {
      challenge: 'Bearer', authenticate: () => null, sync: () => {},
      handle: (pathname, method, params, raw, config, send, respond) =>
        respond(200, { resource: 'https://example.invalid/mcp' })
    }
  };
  const server = loopbackServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const issuer = `http://127.0.0.1:${port}`;
  attachBridge(server, { activation, db, identity: 'id', store, issuer, local: issuer, print: () => {}, remoteFront: front });
  const request = (method, pathname, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} },
      res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: text })); });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
  try {
    const ok = await request('GET', '/.well-known/oauth-protected-resource');
    assert.equal(ok.status, 200);
    assert.equal(audits.filter(a => a.event === 'unavailable').length, 0);
    front.stale = true;
    const stale = await request('POST', '/register', {});
    assert.equal(stale.status, 503);
    const unavailable = audits.filter(a => a.event === 'unavailable');
    assert.equal(unavailable.length, 1);
    assert.equal(unavailable[0].site, 'bridge_unlabelled');
    audits.length = 0;
    let destroyedSecond = false;
    const destroySecond = (req, res) => {
      if (destroyedSecond || req.url !== '/register') return;
      destroyedSecond = true;
      server.removeListener('request', destroySecond);
      req.on('end', () => res.destroy()); // the body was read, only the answer is lost
    };
    server.prependListener('request', destroySecond);
    await request('POST', '/register', {}).catch(() => null);
    const deadline = Date.now() + 10000;
    let secondUnavailable = [];
    while (Date.now() < deadline) {
      secondUnavailable = audits.filter(a => a.event === 'unavailable');
      if (secondUnavailable.length > 0) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(secondUnavailable.length, 1);
    assert.equal(secondUnavailable[0].site, 'bridge_unlabelled');
    assert.equal(secondUnavailable[0].delivered, false);
  } finally {
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exit(1); });
