'use strict';
const assert = require('node:assert/strict');
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const { DatabaseSync } = sqlite;
const { createOAuth } = require('../../lib/remote/oauth.js');

const T = 1700000000000;
const clock = () => T;
const issuer = 'https://issuer.example.invalid';
const body = JSON.stringify({ redirect_uris: ['https://app.example.invalid/cb'] });

function setup(saveConfig) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE provider_accounts (id TEXT, provider TEXT, account_id TEXT, created INTEGER)');
  const old = {
    id: 'old', name: 'Old', redirects: ['https://app.example.invalid/cb'],
    created: new Date(T - 11 * 60 * 1000).toISOString(),
    pending_since: new Date(T - 11 * 60 * 1000).toISOString(),
    last_used: null, approved: false, revoked: false
  };
  db.prepare('INSERT INTO provider_accounts VALUES (?, ?, ?, ?)').run('old', 'remote', 'old', T - 11 * 60 * 1000);
  const config = { clients: [old] };
  const oauth = createOAuth({ issuer, db, store: { saveConfig }, run: 'run1', mode: 'RUNS', print: () => {}, clock });
  return { db, config, oauth };
}
function register(oauth, config) {
  let result;
  oauth.handle('/register', 'POST', new URLSearchParams(''), body, config, () => {}, (status, value) => { result = { status, value }; });
  return result;
}
function rows(db) {
  return db.prepare('SELECT id FROM provider_accounts ORDER BY id').all().map(row => row.id);
}

// Failed config save: transaction must roll back, leaving only 'old'.
{
  const { db, config, oauth } = setup(() => { throw new Error('save failed'); });
  assert.throws(() => register(oauth, config), /save failed/);
  assert.deepEqual(rows(db), ['old']);
}

{
  const savedIds = [];
  const { db, config, oauth } = setup((cfg) => { savedIds.push(cfg.clients.map(client => client.id)); });
  const exec = db.exec.bind(db);
  let committed = false;
  db.exec = text => {
    if (text === 'COMMIT' && !committed) { committed = true; throw new Error('commit failed'); }
    return exec(text);
  };
  assert.throws(() => register(oauth, config), /commit failed/);
  assert.deepEqual(rows(db), ['old']);
  assert.deepEqual(config.clients.map(client => client.id), ['old']);
  assert.deepEqual(savedIds[savedIds.length - 1], ['old']);
}

// Working config save: 201, expired 'old' removed, new client row present.
{
  const { db, config, oauth } = setup(() => {});
  const result = register(oauth, config);
  assert.equal(result.status, 201);
  assert.equal(typeof result.value.client_id, 'string');
  assert.deepEqual(rows(db), [result.value.client_id]);
  assert.deepEqual(config.clients.map(client => client.id), [result.value.client_id]);
}
