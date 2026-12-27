'use strict';
const assert = require('node:assert/strict');
const { runFast } = require('../../lib/hub/run-engine.js');
const { summarize } = require('../../lib/hub/run-status.js');

function makeAgent(id, bin, play) {
  const agent = {
    id, name: id, bin, kind: 'cli', max_minutes: 5, billing: 'subscription',
    signedIn: async () => true,
    play, playWatched: play, run: play, invoke: play,
  };
  return agent;
}

function makeCtx(agents) {
  return {
    record: {
      id: 'run-1', task: 'Answer the task.', turns: [], warnings: [],
      players: agents.map((agent, index) => ({ id: agent.id, side: index === 0 ? 'left' : 'right' })),
    },
    agents,
    signal: new AbortController().signal,
    save: async () => {},
    prepare: async () => true,
    web: () => false,
    promptFor: (_agent, text) => text,
    recordedPrompt: (_agent, prompt) => prompt,
    systemPrompt: () => 'system',
    running: () => true,
  };
}

function failedAttempt(record) {
  return record.turns.flatMap(turn => turn.attempts)
    .find(attempt => attempt.error_code === 'player_failed');
}

async function main() {
  {
    const agents = [
      makeAgent('a', 'codex', async () => { throw new Error('codex requires a native executable for connector runs on Windows.'); }),
      makeAgent('b', 'claude', async () => ({ text: 'peer answer' })),
    ];
    const ctx = makeCtx(agents);
    await runFast(ctx);
    const attempt = failedAttempt(ctx.record);
    assert.ok(attempt, 'expected a player_failed attempt');
    assert.equal(attempt.error_reason, 'codex requires a native executable for connector runs on Windows.');
    const summary = summarize({ record: ctx.record, save: [], run_id: 'x', status: 'completed' });
    assert.equal(summary.turns[0].error_reason, 'codex requires a native executable for connector runs on Windows.');
  }
  {
    const agents = [
      makeAgent('a', 'codex', async () => { throw new Error('ENOENT /Users/someone/secret'); }),
      makeAgent('b', 'claude', async () => ({ text: 'peer answer' })),
    ];
    const ctx = makeCtx(agents);
    await runFast(ctx);
    const attempt = failedAttempt(ctx.record);
    assert.ok(attempt, 'expected a player_failed attempt');
    assert.equal(attempt.error_reason, undefined);
  }
  {
    const agents = [
      makeAgent('a', 'codex', async () => { throw new Error(''); }),
      makeAgent('b', 'claude', async () => ({ text: 'peer answer' })),
    ];
    const ctx = makeCtx(agents);
    await runFast(ctx);
    const attempt = failedAttempt(ctx.record);
    assert.ok(attempt, 'expected a player_failed attempt');
    assert.equal(attempt.error_reason, undefined);
  }
  {
    const agents = [
      makeAgent('a', 'claude', async () => ({ text: 'first answer' })),
      makeAgent('b', 'codex', async () => ({ text: 'second answer' })),
    ];
    const ctx = makeCtx(agents);
    await runFast(ctx);
    const replies = ctx.record.turns.flatMap(turn => turn.attempts.filter(attempt => attempt.reply));
    assert.ok(replies.length >= 2, 'expected normal replies');
    for (const attempt of replies) {
      assert.equal(attempt.error_code, undefined);
      assert.equal(attempt.error_reason, undefined);
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
