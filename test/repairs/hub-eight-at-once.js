'use strict';
if (!require('../../lib/hub/store').sqlite()) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { open } = require('../fakes/hub-connector');

async function main() {
  const { db, project, local, surfaces } = open();
  try {
    const { briefApart } = require('../../lib/hub/recall');
    const answers = await Promise.all(Array.from({ length: 8 }, (_, index) => briefApart(db, [{ id: project, name: 'Blue Lake Supply' }, local, 'boat ' + index, undefined])));
    for (const answer of answers) {
      assert.equal(typeof answer, 'object');
      assert.equal(answer.skipped, undefined);
    }

    const { timings } = require('../../lib/hub/run-leases');
    const { runScope } = require('../../lib/hub/runs');
    const file = path.join(process.env.SPAR_HUB_DIR, 'spar.db');
    const code = "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE'); console.log('ready'); setTimeout(() => { if (process.argv[3]) db.prepare('DELETE FROM connector_permissions WHERE account_id = ?').run(process.argv[3]); db.exec('COMMIT'); db.close(); }, Number(process.argv[2]));";
    // Hold the hub write lock in a child process and optionally revoke access before commit.
    async function hold(ms, account) {
      const args = [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '--no-warnings', '-e', code, file, String(ms), ...(account ? [account] : [])];
      const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
      const ended = new Promise(resolve => child.once('exit', resolve));
      const ready = new Promise((resolve) => child.stdout.once('data', resolve));
      await Promise.race([ready, ended.then(code => { throw new Error('The program that holds the lock ended early with ' + code); })]);
      return { ended };
    }
    for (const [name, call, accountId] of surfaces) {
      const first = await hold(1200);
      const results = await Promise.all(Array.from({ length: 8 }, (_, index) => call('plan_run', { project, task: 'Name boat ' + index, players: ['claude'], turns: 1 })));
      for (const result of results) assert.ok(result.plan_id, name + ' ' + JSON.stringify(result));
      await first.ended;
      db.prepare('DELETE FROM connector_runs WHERE account_id = ?').run(accountId);

      // Lock outlasts the wait window, so planning fails and stores no run.
      const savedStart = timings.start;
      const busy = await hold(2500);
      try {
        timings.start = 300;
        const result = await call('plan_run', { project, task: 'Name boat busy', players: ['claude'], turns: 1 });
        assert.equal(typeof result.error, 'string', name + ' ' + JSON.stringify(result));
        assert.match(result.error, /hub is busy and the plan was not made/, name + ' ' + JSON.stringify(result));
      } finally {
        timings.start = savedStart;
        await busy.ended;
      }
      assert.equal(db.prepare('SELECT count(*) AS n FROM connector_runs WHERE account_id = ?').get(accountId).n, 0, name);

      // Skip on desktop: a local account may run without a permissions row, so nothing is taken away.
      if (name !== 'desktop') {
        // Access is revoked before the lock clears, so the recheck inside the transaction refuses the plan.
        const revoked = await hold(1200, accountId);
        try {
          const result = await call('plan_run', { project, task: 'Name boat revoked', players: ['claude'], turns: 1 });
          await revoked.ended;
          assert.equal(typeof result.error, 'string', name + ' ' + JSON.stringify(result));
          assert.match(result.error, /denied/i, name);
          assert.equal(result.plan_id, undefined, name + ' ' + JSON.stringify(result));
          assert.equal(db.prepare('SELECT count(*) AS n FROM connector_runs WHERE account_id = ?').get(accountId).n, 0, name);
        } finally {
          await revoked.ended;
          db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(accountId, project, runScope);
        }
      }
    }
  } finally {
    db.close();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
