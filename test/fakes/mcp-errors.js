'use strict';

// Preloaded into spar mcp by test/mcp-errors.js. Adds fixture tools that fail with hub database
// errors the way node:sqlite reports them, and shortens the busy window when the test asks.
// With FAKE_PLAYERS set, players are stand-ins (no CLI starts), and spar_fixture_mode makes the hub
// fail at a chosen point of a run tool call: 'insert-busy' fails the plan insert with SQLITE_BUSY
// twice, 'after-start' fails the run reads with SQLITE_IOERR_SHORT_READ once a player has started,
// and 'start-busy' fails the start transaction with SQLITE_BUSY for 800 ms. FAKE_TIMINGS overrides
// run timings (a short start window, for example).

require('./in-copy');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const sqliteError = (errcode, errstr, message = errstr) => Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode, errstr });
const busy = message => sqliteError(5, 'database is locked', message);
const shortRead = () => sqliteError(522, 'disk I/O error');
const schema = { type: 'object', properties: { task: { type: 'string', maxLength: 200 } }, required: [], additionalProperties: false };

// Each hub connection gets a number, so a test can tell a fresh connection from the first one.
let opened = 0;
let closed = 0;
let releaseSlow;
const numbered = new WeakMap();
const number = db => {
  if (!numbered.has(db)) {
    numbered.set(db, ++opened);
    const close = db.close.bind(db);
    db.close = () => { close(); closed++; };
  }
  return numbered.get(db);
};
const calls = {};
const count = name => (calls[name] = (calls[name] ?? 0) + 1);
const fixture = { mode: 'off', insertBusy: 0, played: false, busyUntil: 0 };

if (process.env.FAKE_PLAYERS) {
  // The same stand-ins as test/fakes/relay-players.js, set before lib/hub/runs.js loads them.
  require('./connector-notification');
  const stand = id => ({
    id, bin: 'codex', configDir: path.join(process.env.SPAR_HUB_DIR, id),
    signedIn: async (_a, _b, _c, report) => {
      if (process.env.FAKE_SIGN_IN_HANGUP && !process.stdin.readableEnded) {
        fs.writeFileSync(path.join(process.env.FAKE_STATE, 'sign-in-ready'), '');
        await new Promise(resolve => process.stdin.once('end', resolve));
      }
      report('subscription');
      return true;
    },
    play: async () => {
      fixture.played = true;
      count('play');
      if (process.env.FAKE_SIGN_IN_HANGUP) fs.writeFileSync(path.join(process.env.FAKE_STATE, 'played-after-hangup'), '');
      return { text: `Answer by ${id}` };
    }
  });
  const players = require('../../lib/players');
  players.listedPlayerIds = players.playerIds = () => ['codex', 'codex@two', 'codex@three', 'codex@four'];
  players.validPlayer = () => true;
  players.player = stand;
  require('../../lib/agents').connectorRefusal = () => null;
  const run = require('../../lib/run');
  run.pinCli = () => '/fake/cli';
  run.cliVersion = () => 'fake 1.0';
  run.managedClaudeSources = () => [];
  require('../../lib/usage').createUsage = () => ({
    rank: list => [...list], refusal: () => undefined, describe: () => 'unknown', overage: () => false
  });
  const active = require('../../lib/active');
  active.registerMatch = () => ({ release() {} });
  active.activeMatches = () => [];
}

Object.assign(require('../../lib/hub/run-leases').timings, JSON.parse(process.env.FAKE_TIMINGS ?? '{}'));
const mcpTools = require('../../lib/hub/mcp-tools');
const { runTools } = require('../../lib/hub/runs');

// The tool connection fails where the fixture mode says. A run's own connection is left alone.
const faulty = new WeakSet();
function failWhereAsked(db) {
  if (faulty.has(db)) return;
  faulty.add(db);
  const exec = db.exec;
  db.exec = function (sql, ...rest) {
    if (fixture.mode === 'start-hangup' && fixture.startBlocked && sql === 'PRAGMA busy_timeout = 0') {
      const file = path.join(process.env.FAKE_STATE, 'start-hangup-attempts');
      fs.appendFileSync(file, 'x');
    }
    return exec.call(this, sql, ...rest);
  };
  const prepare = db.prepare;
  db.prepare = function (sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest);
    const insert = sql.startsWith('INSERT INTO connector_runs ');
    const runRead = /^SELECT\b.*\bFROM\s+connector_runs\s+r\b/is.test(sql) &&
      /\bWHERE\s+r\.id\s*=\s*\?\s+AND\s+r\.account_id\s*=\s*\?/i.test(sql);
    const startWrite = sql.startsWith('UPDATE connector_runs SET started');
    if (!insert && !runRead && !startWrite) return statement;
    return new Proxy(statement, { get(target, key) {
      const value = target[key];
      if (typeof value !== 'function') return value;
      return (...args) => {
        if (insert && key === 'run' && fixture.mode === 'insert-busy' && fixture.insertBusy > 0) {
          fixture.insertBusy--;
          count('insert-busy');
          throw busy();
        }
        if (runRead && fixture.mode === 'after-start' && fixture.played) {
          count('after-start');
          throw shortRead();
        }
        if (startWrite && key === 'run' && fixture.mode === 'start-busy') fixture.busyUntil ||= Date.now() + 800;
        if (startWrite && key === 'run' && (fixture.mode === 'start-hangup' || (fixture.mode === 'start-busy' && Date.now() < fixture.busyUntil))) {
          if (fixture.mode === 'start-hangup' && !fixture.startBlocked) {
            fixture.startBlocked = true;
            const file = path.join(process.env.FAKE_STATE, 'start-hangup-attempts');
            fs.writeFileSync(file, 'x');
            process.stdin.once('end', () => fs.writeFileSync(file + '-at-end', fs.readFileSync(file)));
          }
          count('start-busy');
          throw busy();
        }
        return value.apply(target, args);
      };
    } });
  };
}

const original = mcpTools.createTools;
mcpTools.createTools = (db, account, options) => {
  number(db);
  const buildError = process.env.FAKE_BUILD_ERROR;
  if (buildError === 'list' ? count('build') === 2
    : buildError && options?.connector?.arrived !== undefined && count('build') === 1) throw shortRead();
  if (process.env.FAKE_PLAYERS) failWhereAsked(db);
  const tools = original(db, account, options);
  const add = (name, run) => tools.set(name, { description: name, inputSchema: schema, run });
  add('spar_fixture_busy', () => {
    if (count('busy') <= 2) throw busy();
    return { calls: calls.busy };
  });
  add('spar_fixture_busy_forever', ({ task }) => { throw busy(task); });
  add('spar_fixture_syntax', () => { throw sqliteError(1, 'SQL logic error'); });
  add('spar_fixture_short_read', () => {
    const used = number(db);
    if (count('short') === 1) throw shortRead();
    return { calls: calls.short, connection: used };
  });
  add('spar_fixture_broken', () => { throw shortRead(); });
  // Hold the retry on its connection until the test explicitly releases it.
  add('spar_fixture_slow', () => {
    if (count('slow') === 1) throw shortRead();
    return new Promise(resolve => { releaseSlow = resolve; })
      .then(() => ({ one: db.prepare('SELECT 1 AS one').get().one, connection: number(db) }));
  });
  add('spar_fixture_release_slow', () => { releaseSlow(); return {}; });
  add('spar_fixture_stale', () => {
    if (count('stale') > 1) return { connection: number(db) };
    return new Promise((_, reject) => {
      releaseSlow = () => reject(Object.assign(shortRead(), { sparRetrySafe: true }));
    });
  });
  // Busy once. The retry reports how long ago the request arrived, as the run tools see it.
  add('spar_fixture_arrived', () => {
    if (count('arrived') === 1) throw busy();
    return { age: performance.now() - options?.connector?.arrived };
  });
  // Always busy. Each call is counted in a file, so the count survives the server's exit.
  add('spar_fixture_hangup', () => {
    const file = path.join(process.env.FAKE_STATE, 'hangup-calls');
    fs.appendFileSync(file, 'x');
    if (count('hangup') === 1) {
      process.stdin.once('end', () => fs.writeFileSync(file + '-at-end', fs.readFileSync(file)));
    }
    throw busy();
  });
  add('spar_fixture_pid', () => ({ pid: process.pid, connection: number(db), closed }));
  // Stands in for a run tool whose run may have started before the error came.
  add('spar_fixture_late', () => {
    count('late');
    return new Promise((_, reject) => setTimeout(() => reject(busy()), 50));
  });
  add('spar_fixture_calls', () => ({ ...calls }));
  add('spar_fixture_mode', ({ task: mode = 'off' }) => {
    Object.assign(fixture, { mode, insertBusy: mode === 'insert-busy' ? 2 : 0, played: false,
      busyUntil: 0 });
    return { mode };
  });
  return tools;
};
runTools.add('spar_fixture_late');
runTools.add('spar_fixture_stale');

Object.assign(require('../../lib/hub/mcp').recovery, JSON.parse(process.env.FAKE_RECOVERY ?? '{}'));
