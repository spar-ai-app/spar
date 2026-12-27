'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../../lib/hub/store');
const { brief } = require('../../lib/hub/recall');

function insert(db, table, values) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  const row = { ...values };
  for (const c of cols) {
    if (!(c.name in row) && c.pk) row[c.name] = c.name === 'id' ? 'x1' : 1;
    else if (!(c.name in row) && c.notnull && c.dflt_value == null)
      row[c.name] = /INT/.test(c.type) ? 0 : /REAL|DOUBLE/.test(c.type) ? 0 : /BLOB/.test(c.type) ? Buffer.alloc(0) : '';
  }
  const names = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map(n => row[n]));
}
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const opened = store.openHub(dir);
  const db = opened.db || opened;
  insert(db, 'provider_accounts', { id: 'a1', label: 'acct', provider: 'test' });
  insert(db, 'projects', { id: 'p1', name: 'Proj' });
  insert(db, 'access_grants', { provider_account_id: 'a1', project_id: 'p1', granted_at: '2026-01-01T00:00:00Z' });
  insert(db, 'access_grants', { provider_account_id: 'a1', project_id: null, granted_at: '2026-01-01T00:00:00Z' });
  return { db, project: { id: 'p1', name: 'Proj' } };
}
let logs = [];
const origError = console.error;
process.env.SPAR_SEARCH_DEBUG = '1';
console.error = (...args) => { logs.push(args.map(String).join(' ')); };
function find(kind) { return logs.filter(s => s.includes(kind)); }
function reset() { logs = []; }
try {
  { // (a) original trimmed task length, not derived FTS query length
    const { db, project } = setup();
    reset();
    brief(db, project, 'a1', 'lunar   orchard', null, { connector: false });
    assert.ok(find('recall_history').length, 'expected a recall_history log');
    assert.match(find('recall_history')[0], /query_length["']?\s*[:=]\s*15/);
    db.close();
  }
  { // (b) throwing history search still logs exactly once with original length
    const { db, project } = setup();
    db.exec('DROP TABLE messages_fts');
    reset();
    assert.throws(() => brief(db, project, 'a1', 'lunar   orchard', null, { connector: false }));
    assert.equal(find('recall_history').length, 1);
    assert.match(find('recall_history')[0], /query_length["']?\s*[:=]\s*15/);
    db.close();
  }
  { // (c) throwing global-memory search still logs exactly once
    const { db, project } = setup();
    db.exec('DROP TABLE memory_entries_fts');
    reset();
    assert.throws(() => brief(db, project, 'a1', 'lunar orchard', null, { connector: true, runsOnly: false }));
    assert.equal(find('recall_memory').length, 1);
    assert.match(find('recall_memory')[0], /query_length["']?\s*[:=]\s*13/);
    db.close();
  }
} finally { console.error = origError; }
