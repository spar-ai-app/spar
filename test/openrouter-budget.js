'use strict';
const assert = require('node:assert/strict');
const { makePlayer, estimateTurn, preflight } = require('../lib/openrouter');

module.exports = async function (ok) {
  const fetch = global.fetch;
  const key = process.env.OPENROUTER_API_KEY;
  const base = process.env.OPENROUTER_BASE_URL;
  process.env.OPENROUTER_BASE_URL = 'https://router.example/api/v1';
  const calls = [];
  let data = { limit: null, limit_remaining: 2 };
  let keyStatus = 200;
  process.env.OPENROUTER_API_KEY = 'fixture-key';
  global.fetch = async (url, options) => {
    const endpoint = url.split('/').at(-1);
    calls.push(endpoint);
    if (endpoint === 'models') {
      const pricing = { prompt: '0.000002', completion: '0.00001' };
      return new Response(JSON.stringify({ data: [
        { id: 'fixture/spruce', pricing, context_length: 64000, top_provider: { max_completion_tokens: 32000 } },
        { id: 'fixture/sedge', pricing, top_provider: {} },
        { id: 'fixture/alder', pricing, context_length: 64000, top_provider: { max_completion_tokens: null } },
      ] }));
    }
    if (endpoint === 'key') {
      assert.equal(options.headers.authorization, 'Bearer fixture-key');
      assert.equal(options.redirect, 'error');
      return new Response(JSON.stringify({ data }), { status: keyStatus });
    }
    assert.equal(endpoint, 'completions');
    assert.equal(JSON.parse(options.body).max_tokens, 32000);
    return new Response('data: {"choices":[{"delta":{"content":"A spruce grows."}}],"usage":{"cost":0.02}}\n');
  };
  try {
    const player = makePlayer('fixture/spruce');
    const turn = { prompt: 'Describe a spruce.' };
    for (const limit of [null, 0, -1, '2']) {
      data.limit = limit;
      await assert.rejects(player.play(turn), /set a credit limit .*openrouter\.ai\/settings\/keys/i);
    }
    assert.deepEqual(calls.splice(0), ['key', 'key', 'key', 'key']);
    data = { limit: 2, limit_remaining: 0 };
    await assert.rejects(player.play(turn), /no remaining credit/);
    keyStatus = 401;
    await assert.rejects(player.play(turn), /could not verify/i);
    keyStatus = 200;
    assert.deepEqual(calls.splice(0), ['key', 'key']);

    const { likely, maximum } = await estimateTurn(player.model);
    assert.equal(likely.toFixed(3), '0.023');
    assert.equal(maximum.toFixed(3), '0.328');
    data = { limit: 2, limit_remaining: 0.34 };
    const first = await player.play(turn);
    assert.equal(first.text, 'A spruce grows.');
    data.limit_remaining = 0.1;
    await assert.rejects(player.play({ ...turn, resume: first.session }), /has \$0\.10 left.*cost \$0\.32/);
    data.limit_remaining = 0.34;
    await assert.rejects(player.play({ prompt: 'spruce '.repeat(3000), resume: first.session }), /next turn could cost/i);
    await assert.rejects(makePlayer('fixture/sedge').play(turn), /could not estimate the maximum/i);
    assert.deepEqual(calls, ['models', 'key', 'completions', 'key', 'key', 'key']);
    assert.equal((await estimateTurn('fixture/alder')).maxOutput, 64000);
    assert.equal((await estimateTurn(player.model, { web: true })).maximum.toFixed(3), '0.460');
    data = { limit: 2, limit_remaining: 1, include_byok_in_limit: false };
    await assert.rejects(preflight(player.model), /include BYOK usage.*settings\/keys/i);
    data = { limit: 2, limit_remaining: 1, byok_usage: 0.02 };
    await assert.rejects(preflight(player.model), /include BYOK usage.*settings\/keys/i);
    data.include_byok_in_limit = true;
    assert.equal((await preflight(player.model)).maxOutput, 32000);
    ok('OpenRouter checks fresh key credit against full-output estimates before sending terminal turns');
  } finally {
    global.fetch = fetch;
    if (base === undefined) delete process.env.OPENROUTER_BASE_URL;
    else process.env.OPENROUTER_BASE_URL = base;
    if (key === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = key;
  }
};
