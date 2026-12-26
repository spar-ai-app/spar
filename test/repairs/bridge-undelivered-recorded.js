'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
let sqlite;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) {
  console.log('skipped: this Node has no node:sqlite');
  process.exit(0);
}
const { attachBridge, loopbackServer } = require('../../lib/remote/bridge.js');
const db = new sqlite.DatabaseSync(':memory:');
db.exec(`CREATE TABLE remote_checkpoint_grants(account_id TEXT, project_id TEXT);
CREATE TABLE provider_accounts(id TEXT, provider TEXT, label TEXT);
CREATE TABLE access_grants(provider_account_id TEXT, project_id TEXT);
CREATE TABLE connector_permissions(account_id TEXT, scope TEXT, project_id TEXT);
CREATE TABLE conversation_segments(provider_account_id TEXT, imported_from TEXT, native_title TEXT);`);
const client = { id: 'client-1', approved: true, revoked: false, images: false, last_used: new Date().toISOString(), name: 'Test' };
const activation = { mode: 'PUBLIC', run: 'run-1', pid: 1, dir: '/tmp', port: 0 };
let port;
let abort; // ends the client's request, set by post(true)
let audits = [], notes = [], mode = 'destroyed';
const store = {
  state: () => ({ ...activation }), config: () => ({ clients: [client] }),
  audit: e => audits.push(e), lock: fn => fn(), checkSynthetic: () => {}, saveConfig: () => {}
};
const remoteFront = {
  generation: 1, stale: false, lastSwitchMsAgo: null, onSwap: () => {},
  oauth: { authenticate: () => client, sync: () => {}, challenge: 'Bearer' },
  prepare: async () => {},
  dispatch: async () => {
    if (mode === 'live503') return { status: 503, body: 'Remote service unavailable.', headers: {}, unavailable: 'front_aborted' };
    if (mode === 'destroyed') { abort(); await closed; await new Promise(r => setImmediate(r)); return { status: 503, body: 'Remote service unavailable.', headers: {}, unavailable: 'front_aborted' }; }
    return { status: 200, body: '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"spar","version":"test"}}}', headers: { 'Content-Type': 'application/json' }, validated: true };
  }
};
const server = loopbackServer();
let gone; const closed = new Promise(r => { gone = r; });
server.on('connection', socket => socket.on('close', () => gone()));
function post(destroy) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { Authorization: 'Bearer x', 'Content-Type': 'application/json', Accept: 'application/json' } }, res => {
      let body = ''; res.on('data', c => body += c); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', e => { if (e.code === 'ECONNRESET' || e.code === 'EPIPE') resolve({ destroyed: true }); else reject(e); });
    if (destroy) abort = () => req.destroy();
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }));
  });
}
const unavailable = () => audits.filter(a => a.event === 'unavailable');
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  activation.port = port;
  const issuer = `http://127.0.0.1:${port}`;
  attachBridge(server, { activation, db, identity: 'id', store, issuer, local: issuer, remoteFront, onUnavailable: n => notes.push(n) });
  try {
    mode = 'destroyed'; audits = []; notes = [];
    await post(true).catch(() => {});
    const until = Date.now() + 10_000;
    while (!unavailable().length && Date.now() < until) await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(notes, []);
    assert.equal(unavailable().length, 1);
    assert.equal(unavailable()[0].site, 'front_aborted');
    assert.equal(unavailable()[0].delivered, false);
    mode = 'live503'; audits = []; notes = [];
    const live = await post(false);
    assert.equal(live.status, 503);
    assert.equal(notes.length, 1);
    assert.equal(unavailable().length, 1);
    assert.equal('delivered' in unavailable()[0], false);
    mode = 'ok'; audits = []; notes = [];
    const ok = await post(false);
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).result.serverInfo.name, 'spar');
    assert.deepEqual(notes, []);
  } finally { server.close(); }
})();
