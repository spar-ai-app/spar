'use strict';

// Faults on the phone or web chat name the fault in plain words and never leak error details.
if (!require('../../lib/hub/store').sqlite()) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const fake = require('../fakes/hub-connector');
process.env.SPAR_ERROR_LOG = path.join(fake.root, 'spar-error.log');
const { timings } = require('../../lib/hub/run-leases');
const busyText = 'The spar hub on the computer is busy. Try again in a moment.';
const internalText = 'spar on the computer had an internal error. This is not a missing permission.';

(async () => {
  const { db, project, remote, phone } = fake.open();
  const other = new DatabaseSync(path.join(process.env.SPAR_HUB_DIR, 'spar.db'));
  try {
    const ask = { project, task: 'Name a boat', players: ['claude'], turns: 1 };
    const plan = await phone('plan_run', ask);
    assert.ok(plan.plan_id, 'plan_run gave no plan_id');
    const savedStart = timings.start;
    timings.start = 300;
    try {
      other.exec('BEGIN IMMEDIATE');
      const locked = await phone('start_run', { plan_id: plan.plan_id, wait_seconds: 0 });
      assert.match(locked.error, /hub is busy and the run was not started/);
    } finally {
      other.exec('COMMIT');
      timings.start = savedStart;
    }
    const started = await phone('start_run', { plan_id: plan.plan_id, wait_seconds: 0 });
    assert.ok(started.status === 'running' || started.status === 'completed', 'second start did not run');

    const originalPrepare = db.prepare.bind(db);
    db.prepare = (sql, ...rest) => {
      if (typeof sql === 'string' && sql.includes('connector_run_settings')) {
        throw Object.assign(new Error('database is locked at /made/up/path'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
      }
      return originalPrepare(sql, ...rest);
    };
    try {
      const players = await phone('list_players', { project });
      assert.equal(players.error, busyText);
      assert.ok(!players.error.includes('made/up') && !players.error.includes('denied'));
      const run = await phone('run', { ...ask, wait_seconds: 0 });
      // Known here: nothing was started, so there is no hint to look for a run.
      assert.equal(run.error, busyText);
    } finally {
      db.prepare = originalPrepare;
    }

    db.prepare = (sql, ...rest) => {
      if (typeof sql === 'string' && sql.includes('connector_run_settings')) throw new TypeError('odd /made/up/path');
      return originalPrepare(sql, ...rest);
    };
    try {
      const players = await phone('list_players', { project });
      assert.equal(players.error, internalText);
      assert.ok(!players.error.includes('made/up') && !players.error.includes('denied'));
      // Not known here, so the person is told where to look.
      const run = await phone('run', { ...ask, wait_seconds: 0 });
      assert.equal(run.error, internalText + ' Before you try again, look with spar_list_runs whether the run started.');
    } finally {
      db.prepare = originalPrepare;
    }

    const faults = [
      [Object.assign(new Error('database is locked at /made/up/path'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }), busyText],
      [new TypeError('odd /made/up/path'), internalText],
    ];
    for (const [fault, text] of faults) {
      db.prepare = (sql, ...rest) => {
        if (typeof sql === 'string' && sql.replace(/\s+/g, ' ').includes('JOIN connector_permissions g ON g.project_id = p.id WHERE')) {
          throw fault;
        }
        return originalPrepare(sql, ...rest);
      };
      try {
        const players = await phone('list_players', { project });
        assert.equal(players.error, text, 'list_players fault text mismatch');
        const run = await phone('run', { ...ask, wait_seconds: 0 });
        assert.equal(run.error, text, 'run fault text mismatch');
      } finally {
        db.prepare = originalPrepare;
      }
    }

    const { addProject } = require('../../lib/hub/store');
    const closed = addProject(db, 'Red Hill Supply');
    for (const [fault, text] of faults) {
      for (const everyTime of [false, true]) {
        let thrown = 0;
        db.prepare = (sql, ...rest) => {
          if ((everyTime || thrown === 0) && typeof sql === 'string' && sql.replace(/\s+/g, ' ').includes('JOIN connector_permissions g ON g.project_id = p.id WHERE')) {
            thrown += 1;
            throw fault;
          }
          return originalPrepare(sql, ...rest);
        };
        try {
          const refused = await phone('run', { ...ask, project: closed, wait_seconds: 0 });
          assert.ok(!refused.run_id, 'gate fault gave a run_id');
          assert.ok(!refused.plan_id, 'gate fault gave a plan_id');
          assert.equal(refused.error, text, 'gate fault text mismatch');
          assert.ok(!refused.error.includes('Red Hill'), 'gate fault leaked the project name');
          assert.equal(db.prepare('SELECT count(*) AS n FROM connector_runs WHERE project_id = ?').get(closed).n, 0, 'gate fault opened a run');
          if (everyTime) assert.ok(thrown >= 1, 'gate fault was not thrown');
          else assert.equal(thrown, 1, 'gate fault was not thrown');
        } finally {
          db.prepare = originalPrepare;
        }
      }
    }

    const { ambiguousProject } = require('../../lib/hub/store');
    const fault = Object.freeze(new TypeError(ambiguousProject));
    const runsBefore = db.prepare('SELECT count(*) AS n FROM connector_runs WHERE project_id = ?').get(project).n;
    let logBefore = '';
    try { logBefore = require('node:fs').readFileSync(process.env.SPAR_ERROR_LOG, 'utf8'); } catch { logBefore = ''; }
    let thrown = 0;
    db.prepare = (sql, ...rest) => {
      if (thrown === 0 && typeof sql === 'string' && sql.replace(/\s+/g, ' ').includes('JOIN connector_permissions g ON g.project_id = p.id WHERE')) {
        thrown += 1;
        throw fault;
      }
      return originalPrepare(sql, ...rest);
    };
    try {
      const refused = await phone('run', { ...ask, wait_seconds: 0 });
      assert.ok(!refused.run_id, 'gate fault gave a run_id');
      assert.ok(!refused.plan_id, 'gate fault gave a plan_id');
      assert.equal(refused.error, internalText, 'gate fault text mismatch');
      assert.equal(db.prepare('SELECT count(*) AS n FROM connector_runs WHERE project_id = ?').get(project).n, runsBefore, 'gate fault opened a run');
      assert.equal(thrown, 1, 'gate fault was not thrown');
    } finally {
      db.prepare = originalPrepare;
    }
    let logAfter = '';
    try { logAfter = require('node:fs').readFileSync(process.env.SPAR_ERROR_LOG, 'utf8'); } catch { logAfter = ''; }
    assert.ok(logAfter.length > logBefore.length, 'gate fault was not logged');

    db.prepare = (sql, ...rest) => {
      if (typeof sql === 'string' && sql.includes('connector_run_settings')) throw Object.assign(new Error('Unknown project.'), { refusal: true });
      return originalPrepare(sql, ...rest);
    };
    try {
      const fs = require('node:fs');
      const readLog = () => {
        try {
          return fs.readFileSync(process.env.SPAR_ERROR_LOG, 'utf8');
        } catch {
          return '';
        }
      };
      const before = readLog();
      const refused = await phone('list_players', { project });
      assert.equal(refused.error, 'Tool request invalid, unavailable or access denied.');
      assert.equal(readLog(), before, 'plain refusal was logged');
    } finally {
      db.prepare = originalPrepare;
    }

    db.prepare = (sql, ...rest) => {
      if (typeof sql === 'string' && sql.includes('connector_run_settings')) throw new TypeError('Unknown project cache /made/up/path');
      return originalPrepare(sql, ...rest);
    };
    try {
      const fs = require('node:fs');
      const readLog = () => {
        try {
          return fs.readFileSync(process.env.SPAR_ERROR_LOG, 'utf8');
        } catch {
          return '';
        }
      };
      const before = readLog();
      const players = await phone('list_players', { project });
      assert.equal(players.error, internalText);
      assert.ok(readLog().length > before.length, 'fault was not logged');
    } finally {
      db.prepare = originalPrepare;
    }

    const wrong = await phone('run', { ...ask, turns: 'x' });
    assert.ok(wrong.error && wrong.error.includes('turns'), 'wrong argument lost its own text');
    assert.ok(!wrong.error.includes('internal error'), 'wrong argument was masked as a fault');

    const { historyScope } = require('../../lib/hub/runs');
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(remote, project, historyScope);
    db.prepare = (sql, ...rest) => {
      if (typeof sql === 'string' && sql.replace(/\s+/g, ' ').includes('JOIN connector_permissions g ON g.project_id = p.id WHERE')) throw new TypeError('gate fault /made/up/path');
      return originalPrepare(sql, ...rest);
    };
    try {
      const saved = await phone('save_conversation', { project, conversation_id: 'c1', title: 'Boat', messages: [] });
      assert.equal(saved.error, 'Tool request invalid, unavailable or access denied.');
    } finally {
      db.prepare = originalPrepare;
    }

    db.prepare('DELETE FROM connector_permissions WHERE account_id = ?').run(remote);
    const players = await phone('list_players', { project });
    assert.match(players.error, /Ask the owner to run spar remote grant/);
    const run = await phone('run', { ...ask, wait_seconds: 0 });
    assert.match(run.error, /Ask the owner to run spar remote grant/);
    db.prepare = (sql, ...rest) => {
      if (typeof sql === 'string' && sql.replace(/\s+/g, ' ').includes('FROM projects p WHERE EXISTS (SELECT 1 FROM access_grants g')) {
        throw Object.assign(new Error('database is locked at /made/up/path'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
      }
      return originalPrepare(sql, ...rest);
    };
    try {
      const gated = await phone('run', { ...ask, wait_seconds: 0 });
      assert.match(gated.error, /Ask the owner to grant run access/);
      assert.ok(!gated.error.includes('busy') && !gated.error.includes('internal'), 'gate lookup fault leaked fault text');
    } finally {
      db.prepare = originalPrepare;
    }
  } catch (err) {
    console.error(err);
    process.exit(1);
  } finally {
    other.close();
    db.close();
  }
})();
