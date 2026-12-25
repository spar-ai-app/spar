'use strict';
const assert = require('node:assert/strict');
const { outgoing } = require('../../lib/hub/sync-data.js');

// A match without readable players or a task is never sent to another computer.
const id = '11111111-1111-1111-1111-111111111111';
let current = null;
const db = {
  prepare(sql) {
    return {
      get() {
        if (sql.includes('SELECT mode, raw_json FROM matches')) return { mode: 'chat', raw_json: JSON.stringify(current) };
        if (sql.includes('sync_identity_')) return { identity: '["id","x"]' };
        return undefined;
      },
      all() { return []; },
      run() { return {}; }
    };
  }
};
const change = { entity: 'matches', id, clock: 1 };
const send = () => outgoing(db, change, 'device');

current = { id, status: 'finished', players: [{ id: 'p1' }] };
assert.strictEqual(send(), null);

current = { id, status: 'finished', task: 't', started_at: '2026-01-01T00:00:00Z', players: [{ side: 'left', id: 'p1' }] };
assert.notStrictEqual(send(), null);

current = { id, status: 'finished', task: 't', started_at: '2026-01-01T00:00:00Z', players: [{ id: 'p1' }] };
assert.strictEqual(send(), null);
