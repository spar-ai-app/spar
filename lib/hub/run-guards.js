'use strict';

const { createHash } = require('node:crypto');
const { howLong } = require('../reset-time');
const { transaction } = require('./store');

const defaults = { loop: 5, 'loop-minutes': 10, burst: 60, 'burst-minutes': 5, 'pause-minutes': 5 };
const prefix = 'run-guards:';
const minute = 60000;

function settings(db) {
  const stored = db.prepare("SELECT key FROM connector_run_settings WHERE key GLOB 'run-guards:*'").get();
  return { ...defaults, ...(stored && JSON.parse(stored.key.slice(prefix.length))) };
}

function configure(db, args) {
  const [key, value] = args;
  if (args.length) {
    const reset = args.length === 1 && key === 'reset';
    if (!reset && (args.length !== 2 || !Object.hasOwn(defaults, key) || !/^[1-9]\d*$/.test(value) ||
        !Number.isSafeInteger(Number(value) * minute) || Number(value) * minute > 8e15)) {
      throw new Error('Use spar runs guards reset or spar runs guards <setting> <positive whole number>.');
    }
    transaction(db, () => {
      const next = { ...settings(db), [key]: Number(value) };
      db.exec("DELETE FROM connector_run_settings WHERE key GLOB 'run-guards:*'");
      if (!reset) db.prepare('INSERT INTO connector_run_settings VALUES (?)').run(prefix + JSON.stringify(next));
    });
  }
  return Object.entries(settings(db)).map(([name, count]) => name + ' ' + count).join('\n');
}

function normalize(task) {
  return task.toLowerCase().trim().replace(/\s+/gu, ' ');
}

// The saved message holds only the deadline. How long that is from now is added when it is shown.
function timed(message, clears, now) {
  if (!clears) return message;
  const text = message.replace(/(?: \(resets in [0-9 dhmin]+\))?\.$/, '');
  return `${text} (${clears > now ? 'resets' : 'reset'} ${howLong(clears, now)}).`;
}

// A refusal is returned, so its audit row commits before the caller throws.
function check(db, row, active, limit, record) {
  const time = Date.now();
  const account = row.account_id;
  const task = normalize(JSON.parse(row.plan).task ?? '');
  const trip = (guard, clears, message) => {
    if (record) {
      const hash = createHash('sha256').update(task).digest('hex');
      db.prepare('INSERT INTO connector_guard_trips VALUES (?, ?, ?, ?, ?, ?)').run(time, account, guard, hash, clears, message);
    }
    return timed(message, clears, time);
  };
  if (active >= limit) {
    return trip('concurrent', null, `${active} connector runs are active. Wait for one to end or call spar_cancel_run with its run_id.`);
  }
  const config = settings(db);
  const since = minutes => new Date(time - minutes * minute).toISOString();
  const starts = db.prepare(`SELECT started, json_extract(plan, '$.task') AS task FROM connector_runs
    WHERE account_id = ? AND project_id IS ? AND started > ? ORDER BY started DESC`);
  let repeats = 0;
  for (const prior of starts.iterate(account, row.project_id ?? null, since(config['loop-minutes']))) {
    if (typeof prior.task !== 'string' || normalize(prior.task) !== task) continue;
    if (++repeats === config.loop) {
      const clears = Date.parse(prior.started) + config['loop-minutes'] * minute;
      return trip('loop', clears, `Run loop detected. This task is paused until ${new Date(clears).toISOString()}.`);
    }
  }
  const pause = db.prepare("SELECT max(clears) AS deadline FROM connector_guard_trips WHERE account_id = ? AND guard = 'burst'")
    .get(account).deadline;
  // A custom pause can be shorter than the burst window. Count fresh starts after it ends.
  const recent = db.prepare(`SELECT count(*) AS n FROM connector_runs
    WHERE account_id = ? AND started > ? AND started >= ?`)
    .get(account, since(config['burst-minutes']), new Date(pause ?? 0).toISOString()).n;
  if (pause > time || recent >= config.burst) {
    const clears = pause > time ? pause : time + config['pause-minutes'] * minute;
    return trip('burst', clears, `Run burst detected. New starts for this account are paused until ${new Date(clears).toISOString()}.`);
  }
}

function status(db) {
  let any = false;
  for (const row of db.prepare('SELECT * FROM connector_guard_trips ORDER BY rowid').iterate()) {
    any = true;
    console.log(`${new Date(row.time).toISOString()} ${row.account_id} ${row.guard} ${row.task_hash} ${timed(row.message, row.clears, Date.now())}`);
  }
  if (!any) console.log('No connector run guards have tripped.');
}

module.exports = { check, configure, settings, status };
