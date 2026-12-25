'use strict';

// UNUSED-PLAYER-GATE and SOLO-START in the connector, on the desktop and the phone or web (remote) tools.
// Runs in its own process: the player, usage and registry modules are replaced before lib/hub/runs.js loads
// them, so no CLI starts and no API is called. Prints one line per passed check.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-unused-'));
Object.assign(process.env, { HOME: root, USERPROFILE: root, FAKE_STATE: root, SPAR_HUB_DIR: path.join(root, 'hub') });
require('./connector-notification');

// touched: every player something was looked up for. blocked: players at their usage limit.
const state = { touched: [], blocked: new Set(), unproven: new Set(), signedOut: new Set(), missing: new Set() };
const touch = id => { state.touched.push(id); };
const players = require('../../lib/players');
players.listedPlayerIds = players.playerIds = () => ['claude', 'codex', 'codex@two', 'gemini'];
players.validPlayer = id => id !== 'nobody';
players.player = id => {
  touch(id);
  if (state.missing.has(id)) throw Object.assign(new Error('no profile'), { missingProfile: true });
  return { id, name: id, bin: id === 'gemini' ? 'agy' : id.split('@')[0], configDir: path.join(process.env.SPAR_HUB_DIR, id),
    signedIn: async (_a, _b, _c, report) => { touch(id); report('subscription'); return !state.signedOut.has(id); },
    // A paid player has a budget check in place of a sign-in.
    ...(state.paid && { api: true, precheck: () => ({ ok: true }) }),
    play: async () => {
      state.playing?.(); // the turn has begun
      if (state.reply instanceof Error) throw state.reply;
      return state.reply ?? { text: 'Answer by ' + id };
    } };
};
require('../../lib/agents').connectorRefusal = id => (state.unproven.has(id) ? id + ' has no check for this version.' : null);
const run = require('../../lib/run');
run.pinCli = () => '/fake/cli';
run.cliVersion = () => 'fake 1.0';
run.managedClaudeSources = () => [];
require('../../lib/usage').createUsage = () => ({ hasWeeklyCap: () => Boolean(state.cap), rank: list => list, describe: () => 'unknown', overage: () => false,
  refusal: id => (state.blocked.has(id) ? id + ' is at its usage limit.' : undefined) });
const active = require('../../lib/active');
active.registerMatch = () => ({ release() {} });
active.activeMatches = () => [];

const { openHub, addAccount, addProject } = require('../../lib/hub/store');
const { addRunTools, runScope } = require('../../lib/hub/runs');
const { callTool } = require('../../lib/hub/mcp');

(async () => {
  const db = openHub(process.env.SPAR_HUB_DIR);
  try {
    const account = addAccount(db, 'local', 'Unused caller');
    const project = addProject(db, 'Lake project');
    const surfaces = [false, true].map(remote => {
      const tools = new Map();
      addRunTools(db, { id: account }, tools, { stops: new Set(), remote });
      return [remote ? 'phone and web' : 'desktop', tools];
    });
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    db.prepare('INSERT INTO connector_run_settings VALUES (?)').run('always-player:off');
    require('../../lib/hub/run-guards').configure(db, ['loop', '100']);
    // A player that goes silent is stopped. Alone, the text it wrote before that stays with the error.
    const { playWatched, timings } = require('../../lib/hub/run-leases');
    const { silent } = timings;
    timings.silent = 20;
    try {
      for (const [solo, discardReply, kept] of [[true, false, 'Part'], [true, true, undefined], [false, false, undefined]]) {
        const quiet = { play: async ({ signal }) => {
          for (let tries = 0; tries < 300 && !signal.aborted; tries++) await delay(20);
          throw Object.assign(new Error('Stopped'), { partialText: 'Part', discardReply });
        } };
        const error = await playWatched(quiet, { solo, signal: new AbortController().signal }, () => {}).then(assert.fail, error => error);
        assert.deepEqual([error.runFailure, error.partialText], ['no_output_timeout', kept]);
      }
    } finally { timings.silent = silent; }
    for (const [surface, tools] of surfaces) {
      const call = async (name, args) => {
        const result = await callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked');
        const text = result.content[0].text;
        return result.isError ? { error: text, ...result.structuredContent } : JSON.parse(text);
      };
      const plan = args => call('plan_run', { project, task: 'Name a boat', ...args });
      const finish = async id => {
        const started = await call('start_run', { plan_id: id, wait_seconds: 0 });
        assert.ok(started.run_id, JSON.stringify(started));
        for (let tries = 0; tries < 300; tries++) {
          const status = await call('get_run', { run_id: id });
          if (status.status !== 'running') return status;
          await delay(20);
        }
        return assert.fail('the run did not end');
      };
      const record = id => require('../../lib/hub/matches').matchDetails(db, db.prepare('SELECT * FROM matches WHERE id = ?').get(id), -1, 0, false);
      const reset = () => {
        state.touched.length = 0;
        for (const set of [state.blocked, state.unproven, state.signedOut, state.missing]) set.clear();
      };

      // Another process holds Gemini. A relay that never reaches it neither waits nor looks.
      const held = path.join(root, '.gemini', 'antigravity-cli', 'agy-launcher.lock');
      fs.mkdirSync(path.dirname(held), { recursive: true });
      fs.writeFileSync(held, JSON.stringify({ pid: process.pid, estimated: true, start: 'live', match_id: 'cf66acb7-9639-48f6-851f-57346ec721a9' }));
      try {
        reset();
        const free = await plan({ players: ['claude', 'gemini'], turns: 1 });
        assert.ok(free.plan_id, JSON.stringify(free));
        assert.equal((await finish(free.plan_id)).status, 'completed');
        assert.ok(!state.touched.includes('gemini'), JSON.stringify(state.touched));
      } finally { fs.rmSync(held, { force: true }); }

      // Each reason a player can be refused for, on a player this relay never reaches.
      for (const [reason, name] of [['blocked', 'codex'], ['unproven', 'gemini'], ['signedOut', 'codex@two'], ['missing', 'codex@two']]) {
        reset();
        state[reason].add(name);
        const early = await plan({ players: ['claude', name], turns: 2 });
        if (reason !== 'signedOut') assert.ok(early.error, 'a player with a turn is checked: ' + JSON.stringify(early));
        reset();
        state[reason].add(name);
        const preview = await plan({ players: ['claude', name], turns: 1 });
        assert.ok(preview.plan_id, JSON.stringify(preview));
        assert.deepEqual(preview.warnings, [`These players will not speak, so they were not checked: ${name}.`]);
        assert.deepEqual(preview.disclosures.map(item => item.player), ['claude']);
        const status = await finish(preview.plan_id);
        assert.equal(status.status, 'completed', JSON.stringify(status));
        assert.ok(!state.touched.includes(name), reason + ' looked at ' + name);
        assert.deepEqual(record(preview.plan_id).warnings, preview.warnings);
      }
      // A limit that comes after the plan does not stop the start either.
      reset();
      const later = await plan({ players: ['claude', 'codex'], turns: 1 });
      state.blocked.add('codex');
      assert.equal((await finish(later.plan_id)).status, 'completed');
      reset();
      assert.match((await plan({ players: ['claude', 'nobody'], turns: 1 })).error, /not a player name/);
      console.log(`${surface}: a relay player without a turn is never looked at, and the plan says it was not checked`);

      reset();
      db.exec("UPDATE connector_run_settings SET key = 'always-player:codex' WHERE key = 'always-player:off'");
      const solo = await plan({ players: ['claude'], solo: true });
      assert.ok(solo.plan_id, JSON.stringify(solo));
      assert.ok(solo.notices.includes('Only claude plays. Nobody checks this answer.'), JSON.stringify(solo.notices));
      const ended = await finish(solo.plan_id);
      assert.equal(ended.status, 'completed', JSON.stringify(ended));
      const saved = record(solo.plan_id);
      assert.equal(saved.solo, true);
      assert.deepEqual(saved.players.map(player => player.id), ['claude']);
      assert.equal(saved.turns.length, 1);
      assert.ok(state.touched.every(id => id === 'claude'), JSON.stringify(state.touched));
      // An always-player on a second Claude account is not looked at either, also with a weekly cap.
      reset();
      state.cap = true;
      db.exec("UPDATE connector_run_settings SET key = 'always-player:claude@two' WHERE key = 'always-player:codex'");
      for (const name of ['claude', 'codex']) {
        state.touched.length = 0;
        const only = await plan({ players: [name], solo: true });
        assert.ok(only.plan_id, JSON.stringify(only));
        assert.equal((await finish(only.plan_id)).status, 'completed');
        assert.ok(state.touched.length && state.touched.every(id => id === name), name + ': ' + JSON.stringify(state.touched));
      }
      db.exec("UPDATE connector_run_settings SET key = 'always-player:off' WHERE key = 'always-player:claude@two'");
      reset();
      const capped = await plan({ players: ['claude', 'codex'], turns: 1 });
      assert.equal((await finish(capped.plan_id)).status, 'completed');
      assert.ok(!state.touched.includes('codex'), JSON.stringify(state.touched));
      state.cap = false;
      // The cause is a field with the same names as the exit codes of spar --solo.
      for (const [reply, cause] of [[{ text: 'Part', incomplete: true }, 'cut_off'], [{ text: '  ' }, 'other'],
        [Object.assign(new Error('Stopped'), { usageLimit: true }), 'limit'], [Object.assign(new Error('Stopped'), { keyProblem: true }), 'sign_in']]) {
        state.reply = reply;
        const failed = await plan({ players: ['claude'], solo: true });
        const status = await finish(failed.plan_id);
        assert.equal(status.status, 'error');
        assert.equal(status.cause, cause, JSON.stringify(status));
        assert.equal((await call('get_run_result', { run_id: failed.plan_id })).cause, cause);
        if (!(reply instanceof Error)) assert.match(record(failed.plan_id).warnings.join(' '), /not complete|no answer/);
      }
      // Text a player wrote before it failed is kept.
      state.reply = Object.assign(new Error('Stopped'), { partialText: 'Part' });
      const broken = await plan({ players: ['claude'], solo: true });
      assert.equal((await finish(broken.plan_id)).cause, 'cut_off');
      assert.equal((await call('get_run_result', { run_id: broken.plan_id })).reply, 'Part');
      assert.match(record(broken.plan_id).warnings.join(' '), /not complete/);
      state.reply = { text: 'Part', incomplete: true, cost: 0.25, warnings: ['The lake model stopped early.'] };
      state.paid = true;
      const paid = await plan({ players: ['claude'], solo: true });
      assert.equal((await finish(paid.plan_id)).status, 'error');
      const charged = record(paid.plan_id);
      assert.equal(charged.turns[0].attempts[0].cost_usd, 0.25);
      assert.ok(charged.warnings.includes('The lake model stopped early.'), JSON.stringify(charged.warnings));
      state.paid = false;
      state.reply = null;
      const pair = { players: ['claude', 'codex'] }, one = { players: ['claude'] };
      for (const [args, message] of [[{}, /exactly one named player/], [pair, /exactly one named player/], [{ ...one, turns: 2 }, /turns above 1/],
        [{ ...one, mode: 'fast' }, /fast mode/], [{ ...one, closer: 'claude' }, /a closer/], [{ ...one, rounds: 1 }, /rounds/]]) {
        assert.match((await plan({ ...args, solo: true })).error ?? '', message);
      }
      state.blocked.add('claude');
      state.touched.length = 0;
      const refused = await plan({ ...one, solo: true });
      assert.match(refused.error, /usage limit/);
      assert.equal(refused.cause, 'limit');
      assert.doesNotMatch(refused.error, /right now/);
      assert.ok(state.touched.every(id => id === 'claude'));
      // The same at the start, when the limit came after the plan, and for a player that is not known.
      state.blocked.clear();
      const ready = await plan({ ...one, solo: true });
      state.blocked.add('claude');
      assert.equal((await call('start_run', { plan_id: ready.plan_id, wait_seconds: 0 })).cause, 'limit');
      state.blocked.clear();
      assert.equal((await plan({ players: ['nobody'], solo: true })).cause, 'unavailable');
      assert.equal((await plan({ players: ['nobody'], turns: 1 })).cause, undefined);
      // The fields a cause is read from change nothing for other players. While claude plays, a second start
      // of claude is refused at once and names claude, and codex plays without waiting.
      reset();
      let release;
      state.reply = new Promise(resolve => { release = resolve; });
      const playing = new Promise(resolve => { state.playing = resolve; });
      const first = await plan({ ...one, solo: true });
      assert.ok((await call('start_run', { plan_id: first.plan_id, wait_seconds: 0 })).run_id);
      await playing;
      state.playing = state.reply = null;
      try {
        for (const [args, cause] of [[{ ...one, solo: true }, 'unavailable'], [{ players: ['codex', 'claude'], turns: 2 }, undefined]]) {
          const second = await plan(args);
          assert.ok(second.plan_id, JSON.stringify(second));
          const began = Date.now();
          const held = await call('start_run', { plan_id: second.plan_id, wait_for_busy: true, wait_seconds: 0 });
          assert.match(held.error ?? '', /^Player claude is busy in run /, JSON.stringify(held));
          assert.doesNotMatch(held.error, /Gemini|agy/);
          assert.equal(held.cause, cause);
          assert.ok(Date.now() - began < 5000, 'nothing waits for a busy player that is not Gemini');
        }
        for (const args of [{ players: ['codex'], solo: true }, { players: ['codex', 'claude'], turns: 1 }]) {
          const other = await plan(args);
          const status = await finish(other.plan_id);
          assert.equal(status.status, 'completed', JSON.stringify(status));
          assert.equal(status.cause, undefined);
        }
      } finally { release({ text: 'Blue lake' }); }
      for (let tries = 0; tries < 300 && (await call('get_run', { run_id: first.plan_id })).status === 'running'; tries++) await delay(20);
      assert.equal(record(first.plan_id).turns[0].attempts[0].reply, 'Blue lake');
      // A profile that is gone stops only the player that needs it.
      state.missing.add('codex@two');
      const gone = await plan({ players: ['codex@two'], solo: true });
      assert.equal(gone.cause, 'unavailable');
      assert.match(gone.error, /^codex@two is not set up on this computer/);
      const pairGone = await plan({ players: ['claude', 'codex@two'], turns: 2 });
      assert.match(pairGone.error, /^codex@two is not set up on this computer/);
      assert.equal(pairGone.cause, undefined);
      assert.ok((await plan({ ...pair, turns: 2 })).plan_id);
      reset();
      console.log(`${surface}: solo: true runs one named player, records it and refuses everything that needs another`);
    }
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
