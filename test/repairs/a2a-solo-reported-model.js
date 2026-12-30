'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-a2a-solo-reported-model-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

async function main() {
  const { play } = require('../../lib/match');
  const { soloAnswer } = require('../../lib/solo-stream');
  const { createUsage } = require('../../lib/usage');

  const agent = (id, playFn) => ({ id, name: id, bin: 'fake', color: 'blue', play: playFn });
  const reporting = (model, text = 'OK') => async ({ provenance }) => {
    if (provenance) provenance.model = model;
    return { text };
  };
  const plain = async () => ({ text: 'OK' });

  function makeHistory(left, right) {
    return { turns: [], players: [{ id: left, side: 'left' }, { id: right, side: 'right' }], outcome: {} };
  }

  async function run({ left, right, leftPlay, rightPlay = plain, models = {}, historyEnabled = false, solo = true }) {
    const state = { persistCalls: 0 };
    const history = historyEnabled ? makeHistory(left, right) : undefined;
    const result = await play({
      noTools: true, task: 'Name a boat', materials: [], hasFiles: false,
      left, right, leftAgent: agent(left, leftPlay), rightAgent: agent(right, rightPlay),
      code: false, web: false, turns: 1, interactive: false, models, efforts: {},
      user: 'the user', cwd: home, spar: 'spar', history,
      persistHistory: () => { state.persistCalls++; },
      noHistory: !historyEnabled,
      usage: createUsage({ memoryOnly: true }),
      solo, answer: solo ? soloAnswer() : undefined,
      quiet: true, noAnim: true,
    });
    return { result, history, state };
  }

  // 1. Single Codex, no history, requested wanted, reports actual.
  {
    const { result, state } = await run({ left: 'codex', right: 'claude', models: { left: 'wanted' }, leftPlay: reporting('actual') });
    assert.equal(result.reportedModel, 'actual');
    assert.equal(result.answer, 'OK');
    assert.equal(state.persistCalls, 0);
  }

  // 2. Single Claude, history enabled, reports opus.
  {
    const { result, history } = await run({ left: 'claude', right: 'codex', historyEnabled: true, leftPlay: reporting('opus') });
    assert.equal(result.reportedModel, 'opus');
    assert.equal(history.players[0].reported_model, 'opus');
  }

  // 3. Single Codex, requested wanted, no report.
  {
    const { result } = await run({ left: 'codex', right: 'claude', models: { left: 'wanted' }, leftPlay: plain });
    assert.equal(result.reportedModel, null);
  }

  // 4. Single Codex reports m, fails after partial P, returns a result.
  {
    const failing = async ({ provenance, onText }) => {
      if (provenance) provenance.model = 'm';
      onText('P');
      throw Object.assign(new Error('Stopped'), { partialText: 'P' });
    };
    const { result } = await run({ left: 'codex', right: 'claude', leftPlay: failing });
    assert.equal(result.reportedModel, 'm');
    assert.equal(result.cause, 'cut_off');
  }

  // 5. Single Grok reports advertised.
  {
    const { result, history } = await run({ left: 'grok', right: 'claude', historyEnabled: true, leftPlay: reporting('advertised') });
    assert.equal(result.reportedModel, null);
    assert.equal(Object.hasOwn(history.players[0], 'reported_model'), false);
  }

  // 6. First attempt reports old, next attempt reports nothing.
  {
    let calls = 0;
    const retrying = async ({ provenance }) => {
      calls++;
      if (calls === 1) {
        if (provenance) provenance.model = 'old';
        throw Object.assign(new Error('Lost session'), { lostSession: true });
      }
      return { text: 'OK' };
    };
    const { result } = await run({ left: 'codex', right: 'claude', leftPlay: retrying });
    assert.equal(calls, 2);
    assert.equal(result.reportedModel, null);
  }

  // 7. Multiplayer with history, eligible report m.
  {
    const { result, history } = await run({ left: 'codex', right: 'claude', historyEnabled: true, solo: false, leftPlay: reporting('m') });
    assert.equal(Object.hasOwn(result, 'reportedModel'), false);
    assert.equal(history.players[0].reported_model, 'm');
  }

  // 8. Stop that already propagates from play().
  {
    const stop = Object.assign(new Error('Stopped by user'), { code: 'SPAR_STOPPED' });
    const stopping = async () => { throw stop; };
    let caught;
    try {
      await run({ left: 'codex', right: 'claude', leftPlay: stopping });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught, stop);
  }

  console.log('ok');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  fs.rmSync(home, { recursive: true, force: true });
});
