'use strict';

// A cancelled plan stays closed and holds no place among the 20 pending plans, and a preview names the
// players that another run holds now. On the desktop and on the phone or web connector.
if (!require('../../lib/hub/store').sqlite()) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const { state, open } = require('../fakes/hub-connector');

(async () => {
  const { db, project, surfaces } = open();
  try {
    for (const [surface, call, account] of surfaces) {
      const ask = { project, task: 'Name a boat', players: ['claude'], turns: 1 };
      const pending = () => db.prepare('SELECT count(*) AS n FROM connector_runs WHERE account_id = ? AND started IS NULL').get(account).n;
      const plans = [];
      for (let index = 0; index < 20; index++) {
        const plan = await call('plan_run', ask);
        assert.ok(plan.plan_id, surface + ': ' + JSON.stringify(plan));
        plans.push(plan.plan_id);
      }
      assert.match((await call('plan_run', ask)).error, /Too many pending plans/);
      const cancelled = await call('cancel_run', { run_id: plans[0] });
      assert.equal(cancelled.status, 'cancelled', surface);
      assert.equal((await call('get_run', { run_id: plans[0] })).status, 'cancelled', surface);
      assert.equal((await call('cancel_run', { run_id: plans[0] })).status, 'cancelled', 'a second cancel answers the same');
      assert.match((await call('start_run', { plan_id: plans[0], wait_seconds: 0 })).error, /plan was cancelled/);
      assert.ok((await call('plan_run', ask)).plan_id, surface + ': the cancelled plan left room for a new one');
      db.prepare('DELETE FROM connector_runs WHERE account_id = ? AND started IS NULL').run(account);

      // Another run holds Claude.
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      state.play = async id => { await gate; return { text: 'Answer by ' + id }; };
      const first = await call('run', { ...ask, wait_seconds: 0, progress: false });
      assert.equal(first.status, 'running', JSON.stringify(first));
      const preview = await call('plan_run', ask);
      assert.deepEqual(preview.busy_players, ['claude'], surface);
      assert.ok(preview.notices.some(line => /claude is busy in run/.test(line)), JSON.stringify(preview.notices));
      assert.equal((await call('plan_run', { ...ask, players: ['codex'] })).busy_players, undefined);
      const before = pending();
      assert.match((await call('run', { ...ask, wait_seconds: 0 })).error, /busy in run/);
      assert.equal(pending(), before, surface + ': a refused spar_run leaves no plan behind');
      release();
      state.play = async id => ({ text: 'Answer by ' + id });
      for (;;) {
        const status = await call('get_run', { run_id: first.run_id, wait_seconds: 5 });
        if (status.status !== 'running') { assert.equal(status.status, 'completed'); break; }
      }
      let free;
      const wait = new Promise(resolve => { free = resolve; });
      state.play = async id => { await wait; return { text: 'Answer by ' + id }; };
      const gemini = await call('run', { ...ask, players: ['gemini'], wait_seconds: 0, progress: false });
      assert.equal(gemini.status, 'running', JSON.stringify(gemini));
      const no = await call('plan_run', { ...ask, players: ['gemini'], wait_for_busy: false });
      assert.match(no.error, /busy/i, surface);
      free();
      state.play = async id => ({ text: 'Answer by ' + id });
      for (;;) {
        const status = await call('get_run', { run_id: gemini.run_id, wait_seconds: 5 });
        if (status.status !== 'running') { assert.equal(status.status, 'completed'); break; }
      }
      db.prepare('DELETE FROM connector_runs WHERE account_id = ? AND started IS NULL').run(account);

      // The plan starts while its cancel waits for a busy hub: the run is stopped.
      let calls = 0; state.play = (id, { signal } = {}) => new Promise((resolve, reject) => { calls++; if (signal?.aborted) return reject(new Error('stopped')); signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true }); });
      const plan = await call('plan_run', { ...ask, players: ['claude', 'codex'], turns: 2 }); assert.ok(plan.plan_id, surface + ': ' + JSON.stringify(plan));
      const prepare = db.prepare; let waits = 0; db.prepare = (sql) => { const statement = prepare.call(db, sql); if (!sql.includes('SET cancel = ? WHERE id = ? AND started IS NULL')) return statement; return { run: (...values) => { if (!prepare.call(db, 'SELECT started FROM connector_runs WHERE id = ?').get(plan.plan_id).started) { waits++; throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }); } return statement.run(...values); } }; };
      try {
        const cancel = call('cancel_run', { run_id: plan.plan_id }); while (!waits) await new Promise(resolve => setImmediate(resolve)); const started = await call('start_run', { plan_id: plan.plan_id, wait_seconds: 0, progress: false }); assert.equal(started.status, 'running', surface + ': ' + JSON.stringify(started)); const answer = await cancel; assert.equal(answer.cancellation_requested, true, surface + ': ' + JSON.stringify(answer));
      } finally { db.prepare = prepare; }
      for (;;) {
        const status = await call('get_run', { run_id: plan.plan_id, wait_seconds: 5 });
        if (status.status !== 'running') { assert.equal(status.status, 'cancelled', surface + ': ' + JSON.stringify(status)); break; }
      }
      assert.ok(calls <= 1, surface + ': no further turn is played');
      state.play = async id => ({ text: 'Answer by ' + id });
    }
  } finally { db.close(); }
})().catch(error => { console.error(error); process.exit(1); });
