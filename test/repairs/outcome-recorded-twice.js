'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { changeOutcome } = require('../../lib/hub/matches');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
const updates = [];
const db = {
  prepare(sql) {
    if (sql.includes('pragma_database_list')) return { get: () => ({ file: path.join(dir, 'spar.db') }) };
    return { get: () => undefined, all: () => [], run: (...args) => { updates.push(args); } };
  },
};
const makeRow = (record) => ({ id: record.id, raw_json: JSON.stringify(record) });
const base = {
  id: 'match-1', mode: 'code', status: 'finished', revision: 3,
  updated_at: '2026-01-01T00:00:00.000Z',
  git: { spar_branch: 'spar/branch' },
  branch_outcome: { value: 'merged', recorded_at: '2026-01-01T00:00:00.000Z', source: 'owner' },
};
let row = makeRow(base);
changeOutcome(db, row, 'merged');
assert.equal(updates.length, 0);
assert.deepEqual(JSON.parse(row.raw_json), base);

row = makeRow(base);
const result = changeOutcome(db, row, 'kept');
assert.equal(updates.length, 1);
assert.equal(JSON.parse(updates[0][0]).revision, 4);
assert.deepEqual(JSON.parse(updates[0][0]).branch_outcome, {
  value: 'kept', recorded_at: JSON.parse(updates[0][0]).updated_at, source: 'owner',
});
assert.equal(result.branch_outcome.value, 'kept');

assert.throws(
  () => changeOutcome(db, makeRow({ ...base, id: 'match-2', mode: 'chat', git: undefined }), 'discarded'),
  /This match has no code branch\./
);
fs.rmSync(dir, { recursive: true, force: true });
