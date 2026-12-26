'use strict';
const assert = require('node:assert/strict');
const { estimateTurn } = require('../../lib/openrouter.js');

const fetched = [];
let reply = { ok: false, status: 404, body: null };
const origFetch = globalThis.fetch;
globalThis.fetch = async url => {
  fetched.push(String(url));
  return reply;
};

const catalog = {
  ok: true,
  json: async () => ({
    data: [{
      id: 'm',
      pricing: { prompt: '0.000001', completion: '0.000002' },
      context_length: 8192,
      top_provider: { max_completion_tokens: 512 },
    }],
  }),
};

(async () => {
  try {
    for (const base of [
      'https://openrouter.ai/api/v1?x=1',
      'https://openrouter.ai/api/v1#f',
      'https://openrouter.ai/api/v1?',
    ]) {
      fetched.length = 0;
      reply = { ok: false, status: 404, body: null };
      await assert.rejects(() => estimateTurn('m', { base }), /query or fragment/);
      assert.equal(fetched.length, 0);
    }

    fetched.length = 0;
    reply = catalog;
    const messages = [{ role: 'user', content: 'hi' }];
    const got = await estimateTurn('m', { messages, base: 'https://openrouter.ai/api/v1/' });
    const input = 32;
    const likely = input * Number('0.000001') + Number('0.000002') * Math.min(1500, 512);
    const maximum = input * Number('0.000001') + Number('0.000002') * 512;
    assert.deepEqual(got, { likely, maximum, maxOutput: 512 });
    assert.equal(Number.isFinite(got.likely), true);
    assert.equal(Number.isFinite(got.maximum), true);
    assert.deepEqual(fetched, ['https://openrouter.ai/api/v1/models']);
  } finally {
    globalThis.fetch = origFetch;
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
