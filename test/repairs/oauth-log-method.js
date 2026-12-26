'use strict';
const assert = require('node:assert/strict');
let sqlite;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const { DatabaseSync } = sqlite;
const { createOAuth } = require('../../lib/remote/oauth.js');

function setup() {
  const logs = [];
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE provider_accounts (id TEXT, provider TEXT, account_id TEXT, created TEXT)');
  const oauth = createOAuth({
    issuer: 'https://example.test', mode: 'PUBLIC', run: 'r', db,
    store: { saveConfig() {}, savePending() {}, pending: () => [] },
    print: line => logs.push(line), clock: () => 1000000
  });
  return { oauth, logs };
}
function register(oauth, method) {
  const out = {};
  const send = (status, body) => { out.status = status; out.body = body; return out; };
  const json = (status, body) => { out.status = status; out.body = body; return out; };
  const config = { clients: [] };
  const result = oauth.handle('/register', 'POST', new URLSearchParams(), JSON.stringify({
    redirect_uris: ['https://client.example/cb'],
    token_endpoint_auth_method: method
  }), config, send, json);
  return result;
}
{
  const { oauth, logs } = setup();
  const result = register(oauth, 'private_key_jwt');
  assert.equal(result.status, 400);
  assert.deepEqual(result.body, { error: 'invalid_client_metadata' });
  assert.ok(logs.some(line => line.includes('(token_endpoint_auth_method not supported: private_key_jwt)')));
}
for (const bad of ['Bad Value!', 'a'.repeat(41), 7]) {
  const { oauth, logs } = setup();
  const result = register(oauth, bad);
  assert.equal(result.status, 400);
  assert.deepEqual(result.body, { error: 'invalid_client_metadata' });
  assert.ok(logs.some(line => line.includes('(token_endpoint_auth_method not supported)')), String(bad));
  assert.ok(!logs.some(line => line.includes(': ' + String(bad))), String(bad));
}
{
  const { oauth } = setup();
  const result = register(oauth, 'none');
  assert.equal(result.status, 201);
  assert.equal(result.body.token_endpoint_auth_method, 'none');
  assert.equal(typeof result.body.client_id, 'string');
}
