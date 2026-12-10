'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

module.exports = async function testRunEngine(ok) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-engine-'));
  const { openHub, addAccount, addProject } = require('../lib/hub/store');
  const { addRunTools, initialize, runScope } = require('../lib/hub/runs');
  const { startMatch, saveMatch, matchDetails } = require('../lib/hub/matches');
  const { runFast, openingPrompt, FAST } = require('../lib/hub/run-engine');
  const db = openHub(path.join(root, 'hub'));
  const children = [];
  try {
    initialize(db);
    const project = addProject(db, 'Engine project', '');
    const account = addAccount(db, 'test', 'Engine caller');
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    for (const player of ['openrouter:a/one', 'openrouter:b/two']) {
      db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run(player, 'test-provider', 2);
    }
    const tools = new Map();
    addRunTools(db, { id: account }, tools, { stops: new Set() });
    const planRun = args => tools.get('spar_plan_run').run({ project, ...args });
    const storedPlan = id => JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(id).plan);

    const { plan_id: relayId, ...relay } = await planRun({ task: 'Compare two options', players: ['openrouter:a/one', 'openrouter:b/two'], turns: 3 });
    assert.deepEqual(relay.turn_order, ['openrouter:a/one', 'openrouter:b/two', 'openrouter:a/one']);
    assert.deepEqual(relay.peer_prompt.fields, ['relay_position', 'task', 'instructions', 'peer_answers']);
    assert.deepEqual(storedPlan(relayId).player_web, [false, false]);
    assert.equal(storedPlan(relayId).mode, undefined);
    ok('a relay plan discloses round-robin order, peer answers and per-player web access');

    const four = ['openrouter:a/one', 'openrouter:b/two', 'openrouter:c/three', 'openrouter:d/four'];
    for (const player of four.slice(2)) {
      db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run(player, 'test-provider', 2);
    }
    const relayArgs = { task: 'Compare four options', mode: 'relay', players: four };
    const defaultRelay = await planRun(relayArgs);
    assert.deepEqual(defaultRelay.turn_order, four);
    const short = await planRun({ ...relayArgs, turns: 2, closer: four[2] });
    assert.deepEqual(short.turn_order, [four[0], four[2]]);
    assert.ok(short.warnings.some(warning => warning.includes(four[1]) && warning.includes(four[3])));
    const long = await planRun({ ...relayArgs, turns: 6, closer: four[3] });
    assert.deepEqual(long.turn_order, [four[2], four[3], four[0], four[1], four[2], four[3]]);
    const pairThree = await planRun({ task: 'Compare two options', mode: 'relay', players: four.slice(0, 2), turns: 3, closer: four[1] });
    assert.deepEqual(pairThree.turn_order, [four[1], four[0], four[1]]);
    const pairFour = await planRun({ task: 'Compare two options', mode: 'relay', players: four.slice(0, 2), turns: 4, closer: four[0] });
    assert.deepEqual(pairFour.turn_order, [four[1], four[0], four[1], four[0]]);
    ok('relay defaults to the roster size and short and repeated runs place the closer last without back-to-back turns');

    // Fast: no turns. The disclosure names the rounds and who receives whose output.
    const fast = await planRun({ task: 'Compare two options', players: ['openrouter:a/one', 'openrouter:b/two'] });
    assert.equal(fast.mode, 'fast');
    assert.deepEqual(fast.rounds.map(({ round, effort, deadline_seconds: seconds }) => [round, effort, seconds]), [[1, 'low', 100], [2, 'medium', 70]]);
    assert.deepEqual(fast.rounds[0].players, ['openrouter:a/one', 'openrouter:b/two']);
    assert.equal(fast.rounds[1].closer, 'openrouter:a/one');
    assert.deepEqual(fast.output_flow, [{ to: 'openrouter:a/one', provider: 'openrouter',
      receives_output_of: [{ player: 'openrouter:b/two', provider: 'openrouter' }] }]);
    assert.deepEqual(fast.disclosures.map(item => [item.first_prompt, item.efforts, item.peer_output, item.web]), [
      [openingPrompt('Compare two options'), ['low', 'medium'], true, false],
      [openingPrompt('Compare two options'), ['low'], false, false]]);
    assert.equal('turn_order' in fast, false);
    assert.deepEqual(storedPlan(fast.plan_id).mode, 'fast');
    assert.equal('turns' in storedPlan(fast.plan_id), false);
    const single = await planRun({ task: 'One player', players: ['openrouter:a/one'] });
    assert.equal(storedPlan(single.plan_id).turns, 1);
    ok('a plan without turns is fast and discloses both rounds, efforts, deadlines and which provider receives whose output');

    const context = (plays, options = {}) => {
      const players = ['claude', 'claude@second', 'claude@third', 'claude@fourth'].slice(0, plays.length);
      const record = startMatch({ players, files: [], models: {}, efforts: {} }, 'Fast task', false);
      record.run_mode = 'fast';
      const calls = [];
      const agents = plays.map((play, index) => ({ id: record.players[index].id, bin: 'claude', ...(options.api && { api: true }),
        play: run => { calls.push({ index, ...run }); return play(run); } }));
      return { record, agents, calls, signal: options.signal ?? new AbortController().signal, usage: options.usage ?? {},
        save: options.save ?? (() => {}), prepare: options.prepare ?? (async () => true), web: () => false,
        promptFor: (agent, text) => text, recordedPrompt: (agent, prompt) => prompt, systemPrompt: () => undefined,
        deadlines: options.deadlines, running: options.running };
    };
    for (const seats of [3, 4]) {
      const ctx = context(Array.from({ length: seats }, (_, index) => async () => ({ text: `Reply ${index}` })));
      await runFast(ctx);
      assert.deepEqual(ctx.record.turns.map(turn => turn.side), ['left', 'right', 'p3', 'p4'].slice(0, seats).concat('left'));
      assert.equal(JSON.parse(ctx.calls.at(-1).prompt).answers.length, seats);
    }
    const tooMany = ['openrouter:a/one', 'openrouter:b/two', 'openrouter:c/three', 'openrouter:d/four', 'openrouter:e/five'];
    await assert.rejects(planRun({ task: 'Question', players: tooMany }), /distinct players/);
    await assert.rejects(planRun({ task: 'Question', players: [tooMany[0], tooMany[0]] }), /distinct players/);
    ok('three and four players get one fast turn each plus a closer, and oversized or repeated rosters are refused');

    // Finished fast runs, kept for the get_run_result checks below.
    let oneOpening, closerFailed, noAnswers;
    const answers = (ms, text) => async ({ signal, effort }) => {
      await delay(ms, undefined, { signal });
      return { text: `${text} at ${effort}` };
    };
    // A play that runs a real child process until its signal stops it.
    const hangs = () => ({ signal }) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal, stdio: 'ignore' });
      children.push({ child, exited: new Promise(done => child.once('exit', done)) });
      child.on('error', reject);
    });
    const killed = async entry => {
      await Promise.race([entry.exited, delay(2000).then(() => assert.fail('The player process was not stopped.'))]);
      assert.ok(entry.child.exitCode !== null || entry.child.signalCode !== null);
    };

    {
      const ctx = context([answers(300, 'first'), answers(300, 'second')]);
      const started = Date.now();
      let closedAt;
      const play = ctx.agents[0].play;
      ctx.agents[0].play = run => {
        if (run.effort === FAST.closing.effort) closedAt = Date.now();
        return play(run);
      };
      await runFast(ctx);
      assert.ok(closedAt - started < 500, `round 1 took ${closedAt - started} ms`);
      assert.deepEqual(ctx.calls.map(call => [call.index, call.effort]), [[0, 'low'], [1, 'low'], [0, 'medium']]);
      const closing = JSON.parse(ctx.calls[2].prompt);
      assert.deepEqual(closing.answers, [{ player: 'claude', answer: 'first at low' }, { player: 'claude@second', answer: 'second at low' }]);
      assert.deepEqual(Object.keys(closing), ['task', 'instructions', 'answers']);
      assert.deepEqual(ctx.record.turns.map(turn => [turn.round, turn.side, turn.attempts[0].effort, turn.attempts[0].reply]),
        [[1, 'left', 'low', 'first at low'], [1, 'right', 'low', 'second at low'], [2, 'left', 'medium', 'first at medium']]);
      assert.ok(ctx.record.turns.every(turn => turn.started_at && turn.ended_at && typeof turn.seconds === 'number'));
      assert.equal(ctx.record.warnings, undefined);
      assert.deepEqual(ctx.record.result, { sequence: 3, player: 'claude' });
    }
    ok('fast round 1 plays both players at once (two 300 ms players finish in under 500 ms), then the first closes at medium effort');

    {
      const ctx = context([answers(30, 'first'), hangs()], { deadlines: { 1: 250 } });
      await runFast(ctx);
      await killed(children.at(-1));
      const late = ctx.record.turns[1].attempts;
      assert.deepEqual(late.map(attempt => attempt.error_code), ['deadline']);
      assert.equal(late[0].reply, undefined);
      assert.equal(ctx.record.turns.length, 2);
      assert.deepEqual(ctx.record.warnings, ['Only claude answered, so its opening is the result.']);
      assert.deepEqual(ctx.record.result, { sequence: 1, player: 'claude' });
      oneOpening = ctx;
    }
    ok('a fast player past its deadline gets error_code deadline, its process is stopped, and the one opening is the result with a warning');

    {
      const ctx = context([answers(10, 'first'), answers(10, 'second')], { prepare: async index => index === 0 });
      await runFast(ctx);
      assert.deepEqual(ctx.calls.map(call => call.index), [0]);
      const [attempt] = ctx.record.turns[1].attempts;
      assert.deepEqual([attempt.error_code, attempt.launched, attempt.reply], ['sign_in_required', false, undefined]);
      assert.deepEqual(ctx.record.warnings, ['Only claude answered, so its opening is the result.']);
    }
    ok('a signed-out fast player is dropped with sign_in_required and the run still completes');

    {
      const ctx = context([hangs(), async () => {
        await delay(50);
        throw Object.assign(new Error('Claude Code reported an unlisted tool.'), { lockdown: true });
      }]);
      await assert.rejects(runFast(ctx), error => error.lockdown === true);
      await killed(children.at(-1));
      assert.equal(ctx.record.turns.length, 2);
      assert.ok(ctx.record.turns.every(turn => turn.attempts.every(attempt => attempt.reply === undefined)));
    }
    ok('a lockdown breach by one fast player stops the whole run and the other player');

    {
      const usage = {};
      const ctx = context([hangs(), async () => {
        await delay(50);
        usage.stopped = 'The plan limit is used up.';
        return { text: 'paid answer' };
      }], { usage });
      await assert.rejects(runFast(ctx), error => error.overage === true);
      await killed(children.at(-1));
    }
    ok('paid overage during a fast run stops the whole run');

    {
      const cancel = new AbortController();
      const ctx = context([hangs(), hangs()], { signal: cancel.signal });
      setTimeout(() => cancel.abort(), 150);
      await assert.rejects(runFast(ctx));
      await Promise.all(children.slice(-2).map(killed));
    }
    ok('cancelling a fast run stops both players');

    {
      const fail = async () => { throw new Error('player stopped'); };
      const ctx = context([fail, fail]);
      await assert.rejects(runFast(ctx), error => error.runFailure === 'no_answers');
      assert.deepEqual(ctx.record.turns.map(turn => turn.attempts.map(attempt => attempt.error_code)), [['player_failed'], ['player_failed']]);
      assert.equal(ctx.record.result, undefined);
      noAnswers = ctx;
      let opened = 0;
      const closerFails = context([async run => {
        if (run.effort === FAST.closing.effort) throw new Error('closer stopped');
        opened++;
        return { text: 'first' };
      }, answers(5, 'second')]);
      await runFast(closerFails);
      assert.equal(opened, 1);
      assert.deepEqual(closerFails.record.turns.map(turn => turn.attempts.at(-1).error_code), [undefined, undefined, 'player_failed']);
      assert.deepEqual(closerFails.record.warnings, ['The closing turn by claude gave no answer, so the result is the opening from claude@second.']);
      assert.deepEqual(closerFails.record.result, { sequence: 2, player: 'claude@second' });
      closerFailed = closerFails;
    }
    ok('a fast run with no openings ends as no_answers, and a failed closer falls back to an opening with a warning');

    {
      // A silent opening (the output watchdog's no_output_timeout) is dropped like a failed opening.
      const silent = async () => { throw Object.assign(new Error('no_output_timeout'), { runFailure: 'no_output_timeout' }); };
      const saves = [];
      const ctx = context([answers(20, 'first'), silent, answers(20, 'third')]);
      ctx.save = () => saves.push(ctx.record.turns[1].attempts.map(attempt => attempt.error_code).join());
      await runFast(ctx);
      assert.deepEqual(ctx.record.turns[1].attempts.map(attempt => [attempt.error_code, attempt.reply, Boolean(attempt.ended_at)]),
        [['no_output_timeout', undefined, true]]);
      assert.ok(saves.includes('no_output_timeout'), 'the silent attempt was not saved');
      assert.deepEqual(JSON.parse(ctx.calls.at(-1).prompt).answers.map(item => item.player), ['claude', 'claude@third']);
      assert.deepEqual(ctx.record.result, { sequence: 4, player: 'claude' });
      // With two players and one silent, the other opening is the result.
      const pair = context([silent, answers(10, 'second')]);
      await runFast(pair);
      assert.deepEqual(pair.record.result, { sequence: 2, player: 'claude@second' });
      // When every opening is silent, the run ends as no_answers.
      const none = context([silent, silent]);
      await assert.rejects(runFast(none), error => error.runFailure === 'no_answers');
      assert.deepEqual(none.record.turns.map(turn => turn.attempts.map(attempt => attempt.error_code)), [['no_output_timeout'], ['no_output_timeout']]);
      // A silent closing turn still stops the run.
      const closer = context([async run => {
        if (run.effort === FAST.closing.effort) return silent();
        return { text: 'first' };
      }, answers(5, 'second')]);
      await assert.rejects(runFast(closer), error => error.runFailure === 'no_output_timeout');
    }
    ok('a silent fast opening is skipped when another player answered, and the run ends no_answers only when none did');

    {
      // get_run_result reads the turn the run names as its result, not whichever turn came last.
      const stamp = new Date().toISOString();
      const result = (ctx, outcome) => {
        Object.assign(ctx.record, { connector_project: project, connector_account: account, status: 'finished', ended_at: stamp, outcome });
        delete ctx.record.writer;
        db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
          .run(ctx.record.id, account, project, '{}', stamp, stamp);
        saveMatch(db, ctx.record);
        return tools.get('spar_get_run_result').run({ run_id: ctx.record.id });
      };
      const one = result(oneOpening, { ended_reason: 'limit', completed_turns: 1 });
      assert.deepEqual([one.status, one.reply], ['completed', 'first at low']);
      assert.deepEqual(one.player_replies, [{ player: 'claude', turn: 1, round: 1, reply: 'first at low', next_offset: null }]);
      const fellBack = result(closerFailed, { ended_reason: 'limit', completed_turns: 2 });
      assert.deepEqual([fellBack.status, fellBack.reply], ['completed', 'second at low']);
      assert.deepEqual(fellBack.warnings, ['The closing turn by claude gave no answer, so the result is the opening from claude@second.']);
      const noCloserPage = tools.get('spar_get_run_events').run({ run_id: closerFailed.record.id, sequence: 3 });
      assert.equal(noCloserPage.next, undefined);
      assert.equal(noCloserPage.items[0].next_offset, null);
      const long = context([async () => ({ text: 'A'.repeat(4999) + '🐦 done' }), async () => ({ text: 'Peer reply' })]);
      await runFast(long);
      // The selector still works for a saved record with duplicate display turn numbers.
      long.record.turns[1].turn = long.record.turns[0].turn;
      const longResult = result(long, { ended_reason: 'limit', completed_turns: 3 });
      assert.deepEqual(longResult.player_replies.map(({ player, turn, next_offset }) => [player, turn, next_offset]),
        [['claude', 3, 4999], ['claude@second', 1, null]]);
      const events = args => tools.get('spar_get_run_events').run({ run_id: long.record.id, ...args });
      const firstEvent = events({ limit: 1 }).items[0];
      assert.equal(firstEvent.sequence, 1);
      assert.equal(firstEvent.next_offset, 4999);
      assert.deepEqual(events({ sequence: firstEvent.sequence, text_offset: firstEvent.next_offset }).items.map(item => item.reply),
        ['🐦 done']);
      assert.deepEqual(events({ sequence: 2 }).items.map(item => item.reply), ['Peer reply']);
      assert.throws(() => events({ sequence: 6 }), /No such turn/);
      assert.throws(() => events({ sequence: 1, text_offset: 9999 }), /No such turn/);
      const page = tools.get('spar_get_run_result').run({ run_id: long.record.id, player: 'claude', offset: 4999 });
      assert.deepEqual(page.player_replies, [{ player: 'claude', turn: 3, round: 2, reply: '🐦 done', next_offset: null }]);
      assert.equal(page.next, null);
      assert.throws(() => tools.get('spar_get_run_result').run({ run_id: long.record.id, player: 'unknown' }), /Unknown player/);
      assert.equal(longResult.player_replies.find(({ player }) => player === 'claude@second').round, 1);
      const relay = context([answers(10, 'first'), answers(10, 'other')]);
      delete relay.record.run_mode;
      relay.record.turns = ['left', 'right', 'left'].map((side, index) => ({
        side, turn: index + 1, sequence: index + 1, attempts: [{ prompt: 'Round task', reply: 'Round reply', started_at: stamp, ended_at: stamp }]
      }));
      relay.record.skipped_after = { right: 3 };
      const skipped = result(relay, { ended_reason: 'limit', completed_turns: 3 });
      assert.deepEqual(skipped.player_replies.map(({ player, stale, round }) => [player, stale, round]),
        [['claude', undefined, 2], ['claude@second', true, undefined]]);
      const discarded = context([answers(10, 'first'), answers(10, 'other')]);
      await runFast(discarded);
      discarded.record.turns.at(-1).attempts.push({ prompt: 'Retry', started_at: stamp, ended_at: stamp, error_code: 'lockdown_unverified' });
      const discardedResult = result(discarded, { ended_reason: 'limit', completed_turns: 2 });
      assert.equal(discardedResult.reply, 'first at medium');
      assert.equal(discardedResult.player_replies.find(({ player }) => player === 'claude').stale, true);
      const none = result(noAnswers, { ended_reason: 'error', error_code: 'no_answers', completed_turns: 0 });
      assert.deepEqual([none.status, none.error_code, none.reply, none.next_offset], ['error', 'no_answers', undefined, null]);
      assert.equal((await tools.get('spar_get_run').run({ run_id: noAnswers.record.id })).next, null);
      // guarded_stop and api_budget_unavailable must not return earlier turns in player_replies or suggest reading them.
      for (const outcome of [
        { ended_reason: 'guarded_stop', completed_turns: 1 },
        { ended_reason: 'error', error_code: 'api_budget_unavailable', completed_turns: 1 },
        { ended_reason: 'error', error_code: 'tool_lockdown', completed_turns: 1 },
        { ended_reason: 'error', error_code: 'lockdown_unverified', completed_turns: 1 }
      ]) {
        const stopped = context([answers(10, 'partial'), answers(10, 'other')]);
        await runFast(stopped);
        const stoppedResult = result(stopped, outcome);
        assert.equal(stoppedResult.reply, ['tool_lockdown', 'lockdown_unverified'].includes(outcome.error_code) ? 'partial at medium' : undefined);
        assert.equal(stoppedResult.player_replies, undefined);
        assert.equal((await tools.get('spar_get_run').run({ run_id: stopped.record.id })).next, null);
      }
      // Connector remote brief includes project checkpoint and matching global memory without history grants,
      // and excludes local-only messages and match artifacts.
      const { brief } = require('../lib/hub/recall');
      const runOnlyAccount = randomUUID();
      db.prepare('INSERT INTO provider_accounts VALUES (?, ?, ?, ?)').run(runOnlyAccount, 'remote', 'brief-remote', stamp);
      db.prepare('INSERT INTO checkpoints VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), project, 'Audit Cedar Creek', '[]', '[]', '[]', '[]', '[]', '[]', '[]', runOnlyAccount, stamp);
      db.prepare(`INSERT INTO memory_entries (id, scope, project_id, kind, status, content, created_at, updated_at)
        VALUES (?, 'global', NULL, 'fact', 'verified', 'Cedar Creek global fact', ?, ?)`).run(randomUUID(), stamp, stamp);
      const addMsg = (text, importedFrom, nativeId, localOnly) => {
        const cid = randomUUID(), sid = randomUUID(), mid = randomUUID();
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(cid, project, 'Fixture chat', stamp, stamp);
        db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)')
          .run(sid, cid, runOnlyAccount, sid, importedFrom, stamp);
        db.prepare('INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at) VALUES (?, ?, ?, 0, ?, ?, ?)')
          .run(mid, sid, nativeId, 'assistant', text, stamp);
        if (localOnly) db.prepare('INSERT INTO local_only_messages VALUES (?)').run(mid);
        return cid;
      };
      const conversation = addMsg('Cedar Creek shared note', null, null, false);
      const outside = addProject(db, 'Silver Fen');
      const checkpoint = db.prepare('INSERT INTO checkpoints VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      checkpoint.run(randomUUID(), conversation, project, 'Private conversation checkpoint',
        '[]', '[]', '[]', '[]', '[]', '[]', '[]', runOnlyAccount, stamp);
      checkpoint.run(randomUUID(), null, outside, 'Outside project checkpoint',
        '[]', '[]', '[]', '[]', '[]', '[]', '[]', runOnlyAccount, stamp);
      addMsg('Cedar Creek local-only note', null, null, true);
      addMsg('Cedar Creek match artifact', 'spar-match', 'artifact:1', false);
      const remoteBrief = brief(db, { id: project, name: 'Engine' }, runOnlyAccount, 'Check Cedar Creek', null, { connector: true, remote: true });
      assert.match(remoteBrief.body, /Audit Cedar Creek/);
      assert.match(remoteBrief.body, /Cedar Creek global fact/);
      assert.match(remoteBrief.body, /Cedar Creek shared note/);
      assert.doesNotMatch(remoteBrief.body, /local-only note|match artifact|Private conversation checkpoint|Outside project checkpoint/);
      const stdioBrief = brief(db, { id: project, name: 'Engine' }, runOnlyAccount, 'Check Cedar Creek', null, { connector: true });
      assert.match(stdioBrief.body, /Cedar Creek shared note/);
      assert.doesNotMatch(stdioBrief.body, /local-only note|match artifact|Private conversation checkpoint|Outside project checkpoint/);
    }
    ok('get_run_result returns the named result for one opening and for a failed closer, and no reply for no_answers');

    {
      // A guarded stop ends the run as in relay, and the other player is stopped. The guarded stop is
      // the reported error, not the abort it caused in the first player.
      const ctx = context([hangs(), async () => {
        await delay(50);
        throw Object.assign(new Error('player produced no answer'), { guardedStop: true });
      }]);
      await assert.rejects(runFast(ctx), error => error.guardedStop === true);
      await killed(children.at(-1));
      assert.deepEqual(ctx.record.turns[1].attempts.map(attempt => attempt.error_code), ['guarded_stop']);
      assert.equal(ctx.record.turns.length, 2);
      // An unverified turn is retried once. A second unverified turn ends the run.
      const unverified = context([hangs(), async () => {
        await delay(20);
        throw Object.assign(new Error('Claude Code did not report its starting tools and MCP servers.'), { lockdownUnverified: true });
      }]);
      await assert.rejects(runFast(unverified), error => error.lockdownUnverified === true);
      await killed(children.at(-1));
      assert.deepEqual(unverified.record.turns[1].attempts.map(attempt => attempt.error_code), ['lockdown_unverified', 'lockdown_unverified']);
      // One unverified attempt followed by an answer carries on, resetting discarded tool error counts.
      let tried = 0;
      const once = context([answers(10, 'first'), async run => {
        if (tried++ === 0) {
          run.onToolError?.('tool');
          throw Object.assign(new Error('unverified'), { lockdownUnverified: true });
        }
        run.onToolError?.('web_search');
        return answers(10, 'second')(run);
      }]);
      await runFast(once);
      assert.deepEqual(once.record.turns[1].attempts.map(attempt => [attempt.error_code, attempt.reply]),
        [['lockdown_unverified', undefined], [undefined, 'second at low']]);
      assert.deepEqual(once.record.turns[1].attempts.map(attempt => ({ ...attempt.tool_errors })),
        [{ tool: 1 }, { web_search: 1 }]);
      assert.deepEqual(once.record.result, { sequence: 3, player: 'claude' });
    }
    ok('guarded_stop and a second lockdown_unverified stop a fast run as they stop relay, and one unverified attempt is retried');

    {
      // An API closer has its key cap checked again before round 2. A failed check is api_cap_unverified.
      const checks = [];
      const ctx = context([answers(10, 'first'), answers(10, 'second')], { api: true,
        prepare: async index => { checks.push(index); return checks.length < 3; } });
      await runFast(ctx);
      assert.deepEqual(checks.sort(), [0, 0, 1]);
      assert.deepEqual(ctx.calls.map(call => call.index).sort(), [0, 1]);
      const [closing] = ctx.record.turns[2].attempts;
      assert.deepEqual([closing.launched, closing.error_code, closing.effort], [false, 'api_cap_unverified', 'medium']);
      assert.deepEqual(ctx.record.result, { sequence: 2, player: 'claude@second' });
      // In round 1 too, a failed cap check is api_cap_unverified, not sign_in_required.
      const capped = context([answers(10, 'first'), answers(10, 'second')], { api: true, prepare: async index => index === 0 });
      await runFast(capped);
      assert.deepEqual(capped.record.turns[1].attempts.map(attempt => [attempt.launched, attempt.error_code]), [[false, 'api_cap_unverified']]);
    }
    ok('an API closer is rechecked before round 2, and a failed cap check is recorded as api_cap_unverified');

    {
      const paidFailure = async ({ signal }) => {
        try { await delay(500, undefined, { signal }); }
        catch (error) { throw Object.assign(error, { cost: 0.25 }); }
      };
      const ctx = context([paidFailure, answers(0, 'second')], { api: true, deadlines: { 1: 50 } });
      await runFast(ctx);
      const attempt = ctx.record.turns[0].attempts[0];
      assert.deepEqual([attempt.error_code, attempt.cost_usd], ['deadline', 0.25]);
    }
    ok('a timed-out API opening records the cost left in the budget');

    {
      // A cancel or pause that reaches the database, but not yet the signal, stops the closer launching.
      let allowed = true;
      const ctx = context([async run => {
        const reply = await answers(10, 'first')(run);
        allowed = false;
        return reply;
      }, answers(30, 'second')], { running: () => allowed });
      await assert.rejects(runFast(ctx), /The run was stopped/);
      assert.deepEqual(ctx.calls.map(call => call.index).sort(), [0, 1]);
      assert.equal(ctx.record.turns[2].attempts.length, 0);
      assert.equal(ctx.record.result, undefined);
    }
    ok('a fast run checks that it may still run before launching the closing turn');

    {
      // Three players: the closer's check runs out of time, so the closer is never verified and never
      // closes, even though two other players answered.
      const ctx = context([answers(10, 'first'), answers(10, 'second'), answers(10, 'third')], { deadlines: { 1: 200 },
        prepare: (index, signal) => index !== 0 ? Promise.resolve(true)
          : new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('check stopped')), { once: true })) });
      await runFast(ctx);
      assert.deepEqual(ctx.calls.map(call => call.index).sort(), [1, 2]);
      assert.deepEqual(ctx.record.turns[0].attempts.map(attempt => [attempt.launched, attempt.error_code]), [[false, 'deadline']]);
      assert.equal(ctx.record.turns.length, 3);
      assert.deepEqual(ctx.record.result, { sequence: 3, player: 'claude@third' });
    }
    ok('a closer whose check timed out never plays round 2, with three players');

    {
      // One real usage store shared by two overlapping plays keeps each player's usage apart, and paid
      // overage by either player stops the whole run.
      const { createUsage } = require('../lib/usage');
      const usage = createUsage({ home: root });
      const reset = Math.floor(Date.now() / 1000) + 3600;
      const allowed = used => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: reset,
        unifiedWindows: { five_hour: { utilization: used, resetsAt: reset } } } });
      const paid = structuredClone(require('./fixtures/player-usage.json').claude);
      paid.rate_limit_info.resetsAt = paid.rate_limit_info.unifiedWindows.seven_day.resetsAt = reset;
      const ctx = context([async ({ signal, usage: shared }) => {
        shared.observe('claude', allowed(0.5));
        await delay(40, undefined, { signal });
        shared.observe('claude', allowed(0.25));
        await delay(1000, undefined, { signal });
        return { text: 'first' };
      }, async ({ usage: shared }) => {
        await delay(20);
        shared.observe('claude@second', paid);
        await delay(40);
        return { text: 'paid answer' };
      }], { usage });
      await assert.rejects(runFast(ctx), error => error.overage === true);
      assert.match(usage.stopped, /^claude@second's plan limit is used up/);
      assert.deepEqual([usage.entry('claude').latest.paid, usage.entry('claude').latest.windows[0].used], [false, 25]);
      assert.equal(usage.refusal('claude'), undefined);
      assert.equal(usage.entry('claude@second').latest.paid, true);
      assert.match(usage.refusal('claude@second'), /plan limit is used up/);
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(root, '.spar', 'usage.json'), 'utf8'))).sort(), ['claude', 'claude@second']);
    }
    ok('one real usage store shared by two overlapping fast plays keeps each player apart and stops the run on paid overage');

    {
      // Round 1 replies arrive out of order, and the closer shares a ledger segment with its opening.
      const ctx = context([answers(150, 'slow'), answers(20, 'quick')]);
      ctx.save = () => saveMatch(db, ctx.record);
      await runFast(ctx);
      const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(ctx.record.id);
      const details = matchDetails(db, row);
      assert.deepEqual(details.turns.map(turn => turn.round), [1, 1, 2]);
      for (const turn of details.turns) {
        assert.ok(!Number.isNaN(Date.parse(turn.started_at)) && !Number.isNaN(Date.parse(turn.ended_at)));
        assert.equal(typeof turn.seconds, 'number');
        const saved = ctx.record.turns.find(item => item.sequence === turn.sequence);
        const timing = ({ round, started_at: start, ended_at: end, seconds }) => ({ round, start, end, seconds });
        assert.deepEqual(timing(turn), timing(saved));
      }
      assert.deepEqual(details.turns.map(turn => turn.attempts[0].reply), ['slow at low', 'quick at low', 'slow at medium']);
      const messages = db.prepare(`SELECT m.role, m.content FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
        WHERE s.conversation_id = ? ORDER BY s.native_id, m.position`).all(ctx.record.id);
      assert.equal(messages.filter(message => message.role === 'assistant').length, 3);
      assert.equal(messages.filter(message => message.role === 'user').length, 3);
      // The turn copy in messages.raw_json is written with the first attempt, before the turn has its end
      // time, and rewritten on later saves. Read it directly: it holds the final timings.
      const copies = db.prepare(`SELECT m.raw_json FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
        WHERE s.conversation_id = ? AND m.raw_json IS NOT NULL`).all(ctx.record.id).map(row => JSON.parse(row.raw_json));
      assert.equal(copies.length, 3);
      for (const copy of copies) {
        const saved = ctx.record.turns.find(item => item.sequence === copy.sequence);
        assert.deepEqual([copy.started_at, copy.ended_at, copy.seconds], [saved.started_at, saved.ended_at, saved.seconds]);
      }
    }
    ok('fast turn rounds and timings round-trip through saveMatch and matchDetails, with replies that arrive out of order');

    {
      // schedule() throws after the start committed: the record ends and the leases go at once, so
      // the players are not held for the lease TTL.
      const stops = new Set();
      let refuseStops = false;
      stops.add = function (stop) {
        if (refuseStops) throw new Error('Fixture stop set refused');
        return Set.prototype.add.call(this, stop);
      };
      const failing = new Map();
      addRunTools(db, { id: account }, failing, { stops });
      const { plan_id: planId } = await failing.get('spar_plan_run').run({ project, task: 'Scheduling fails', players: ['openrouter:a/one', 'openrouter:b/two'] });
      const { activeMatches } = require('../lib/active');
      const registered = () => activeMatches().filter(match => match.pid === process.pid && match.players.includes('openrouter:a/one')).length;
      const before = registered();
      refuseStops = true;
      await assert.rejects(async () => failing.get('spar_start_run').run({ plan_id: planId }), /Fixture stop set refused/);
      refuseStops = false;
      // The active-match registration taken before the start is released, so no run slot stays held.
      assert.equal(registered(), before);
      assert.equal(db.prepare('SELECT count(*) AS total FROM connector_run_leases WHERE run_id = ?').get(planId).total, 0);
      const saved = JSON.parse(db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(planId).raw_json);
      assert.deepEqual([saved.status, saved.outcome.ended_reason, saved.outcome.error_code], ['finished', 'error', 'internal_error']);
      const shown = await failing.get('spar_get_run').run({ run_id: planId });
      assert.deepEqual([shown.status, shown.error_code], ['error', 'internal_error']);
      assert.equal(stops.size, 0);
    }
    ok('a run whose scheduling throws after the start ends as internal_error and releases its leases and registration at once');

    {
      const { recipes, connectorCommand } = require('../lib/connector-recipes');
      const codex = connectorCommand('codex', 'Question', [...recipes.codex.lockdownArgs(false), ...recipes.codex.effortArgs('low')]).args;
      assert.deepEqual(codex.slice(-3), ['-c', 'model_reasoning_effort=low', '-']);
      const gemini = connectorCommand('gemini', 'Question', [...recipes.gemini.lockdownArgs(), ...recipes.gemini.effortArgs('medium')]).args;
      assert.deepEqual(gemini.slice(-2), ['--effort', 'medium']);
      assert.deepEqual([recipes.codex.effortArgs(undefined), recipes.gemini.effortArgs(undefined)], [[], []]);
      assert.deepEqual([recipes.codex.id, recipes.gemini.id], ['codex-exec-readonly-2', 'gemini-reentry-23']);
    }
    ok('Codex and Gemini connector commands carry the effort the way CLI matches do, and both recipes are bumped');
  } finally {
    for (const { child } of children) child.kill('SIGKILL');
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};
