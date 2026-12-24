'use strict';

// A real connector run, started through the tools with stand-in players, and what a clean-up leaves of
// it. In its own process, because the player modules are replaced before lib/hub/runs.js loads them.
// Prints one line per passed check for test/run-keep.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

// Read files in a child so closing them cannot release the hub's SQLite locks.
if (process.argv[2] === 'scan') {
  const [, , , folder, id] = process.argv;
  const hits = fs.readdirSync(folder, { recursive: true }).filter(name => {
    const file = path.join(folder, name);
    return fs.statSync(file).isFile() && fs.readFileSync(file).includes(id);
  });
  return console.log(JSON.stringify(hits));
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-keep-real-'));
const dir = path.join(root, 'hub');
Object.assign(process.env, { HOME: root, USERPROFILE: root, FAKE_STATE: root, SPAR_HUB_DIR: dir });
// The run start notification on macOS is recorded, not shown.
require('./connector-notification');

// Codex answers at once. Claude thinks until answer() is called.
let answer;
const thinking = new Promise(resolve => { answer = resolve; });
const players = require('../../lib/players');
players.listedPlayerIds = players.playerIds = () => ['codex', 'claude'];
players.validPlayer = () => true;
players.player = id => ({
  id, bin: id, configDir: path.join(root, id),
  signedIn: async (_a, _b, _c, report) => { report('subscription'); return true; },
  play: async () => {
    if (id === 'claude') await thinking;
    return { text: 'Leaf by ' + id };
  }
});
require('../../lib/agents').connectorRefusal = () => null;
const run = require('../../lib/run');
run.pinCli = () => '/fake/cli';
run.cliVersion = () => 'fake 1.0';
run.managedClaudeSources = () => [];
require('../../lib/usage').createUsage = () => ({
  rank: list => list, refusal: () => undefined, describe: () => 'unknown', overage: () => false
});
const active = require('../../lib/active');
active.registerMatch = () => ({ release() {} });
active.activeMatches = () => [];

const { openHub, addAccount, addProject } = require('../../lib/hub/store');
const { createTools } = require('../../lib/hub/mcp-tools');
const { callTool } = require('../../lib/hub/mcp');
const keep = require('../../lib/hub/run-keep');

async function check(db) {
  const account = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(addAccount(db, 'local', 'Silver Pine chat'));
  addProject(db, 'Orchard');
  const tools = createTools(db, account, { local: true, connector: { stops: new Set() }, runAccess: 'local' });
  const call = async (name, args) => {
    const result = await callTool(tools, { name: 'spar_' + name, arguments: args });
    const text = result.content[0].text;
    return result.isError ? { error: text } : JSON.parse(text);
  };
  const start = async (task, player) => {
    const begun = await call('run', { project: 'Orchard', task, players: [player], turns: 1, wait_seconds: 0 });
    assert.ok(begun.run_id, JSON.stringify(begun));
    return begun.run_id;
  };
  const leased = db.prepare('SELECT 1 FROM connector_run_leases WHERE run_id = ?');
  // A run is over once its last save is in the hub and its lease is gone.
  const end = async id => {
    for (let tries = 0; tries < 500; tries++) {
      const { status } = await call('get_run', { run_id: id });
      if (status !== 'running' && !leased.get(id)) return status;
      await delay(20);
    }
    return assert.fail('The run did not end.');
  };
  const text = value => value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value);
  const tablesWith = id => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name)
    .filter(name => db.prepare(`SELECT * FROM "${name}"`).all().some(row => Object.values(row).some(value => text(value).includes(id))));
  const filesWith = id => JSON.parse(execFileSync(process.execPath, [__filename, 'scan', dir, id], { encoding: 'utf8' }));

  const going = await start('Water the elm', 'claude');
  const done = await start('Prune the birch', 'codex');
  assert.equal(await end(done), 'completed');
  assert.equal((await call('get_run_result', { run_id: done })).reply, 'Leaf by codex');
  for (const table of ['connector_runs', 'matches', 'conversations', 'conversation_segments']) {
    assert.ok(tablesWith(done).includes(table), table);
  }
  assert.ok(filesWith(done).length > 0);

  const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  for (const id of [done, going]) {
    db.prepare("UPDATE matches SET raw_json = json_set(raw_json, '$.started_at', ?, '$.updated_at', ?) WHERE id = ?").run(old, old, id);
    db.prepare('UPDATE connector_runs SET created = ?, started = ? WHERE id = ?').run(old, old, id);
  }
  db.prepare("UPDATE matches SET raw_json = json_set(raw_json, '$.ended_at', ?) WHERE id = ?").run(old, done);
  keep.setKeep(db, 30);
  keep.timings.rest = 2;
  assert.deepEqual(await keep.cleanRuns(db), { removed: 1, done: true });
  for (const name of ['get_run', 'get_run_events', 'get_run_result']) {
    assert.match((await call(name, { run_id: done })).error ?? 'no refusal', /Run access denied/, name);
  }
  assert.deepEqual(tablesWith(done), []);
  assert.deepEqual(filesWith(done), []);
  console.log('a removed run is refused by every read tool and its ID is in no table and no file of the hub');

  assert.equal((await call('get_run', { run_id: going })).status, 'running');
  for (const table of ['connector_runs', 'matches', 'conversations', 'conversation_segments', 'connector_run_leases']) {
    assert.ok(tablesWith(going).includes(table), table);
  }
  answer();
  assert.equal(await end(going), 'completed');
  assert.equal((await call('get_run_events', { run_id: going })).items.length, 1);
  assert.equal((await call('get_run_result', { run_id: going })).reply, 'Leaf by claude');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  console.log('a run that still goes on during a clean-up is whole and ends with its answer');
}

(async () => {
  const db = openHub(dir);
  try { await check(db); }
  finally {
    answer();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
