'use strict';
const assert = require('node:assert/strict');
const { estimateTurn } = require('../../lib/openrouter.js');

const asked = [];
let reply;
globalThis.fetch = async url => {
  asked.push(String(url));
  return reply(String(url));
};

function R(status, location, data) {
  return {
    status,
    ok: status === 200,
    headers: { get: n => (String(n).toLowerCase() === 'location' ? location ?? null : null) },
    body: null,
    json: async () => ({ data }),
  };
}

const fake = [{ id: 'fake/model', pricing: { prompt: '0', completion: '0' }, context_length: 100, top_provider: { max_completion_tokens: 10 } }];
const paid = [{ id: 'x/model', pricing: { prompt: '0.000003', completion: '0.000015' }, context_length: 1000, top_provider: { max_completion_tokens: 100 } }];
const hi = { messages: [{ role: 'user', content: 'hi' }] };
const hello = { messages: [{ role: 'user', content: 'hello' }] };
const want = { likely: 0.001605, maximum: 0.001605, maxOutput: 100 };

async function main() {
  process.env.OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
  asked.length = 0;
  reply = url => (url.startsWith('https:') ? R(302, 'http://127.0.0.1:9/models') : R(200, null, fake));
  assert.equal(await estimateTurn('fake/model', hi), null);
  assert.ok(!asked.some(u => u.startsWith('http:')));
  asked.length = 0;
  assert.equal(await estimateTurn('fake/model', hi), null);
  assert.ok(asked.length >= 1);
  assert.ok(!asked.some(u => u.startsWith('http:')));

  process.env.OPENROUTER_BASE_URL = 'https://prices-b.example.test/api/v1';
  asked.length = 0;
  reply = url => (url === 'https://prices-b.example.test/api/v1/models'
    ? R(302, 'https://mirror.example.test/api/v1/models')
    : R(200, null, paid));
  assert.deepEqual(await estimateTurn('x/model', hello), want);
  assert.ok(asked.includes('https://mirror.example.test/api/v1/models'));

  process.env.OPENROUTER_BASE_URL = 'https://prices-c.example.test/api/v1';
  asked.length = 0;
  reply = () => R(200, null, paid);
  assert.deepEqual(await estimateTurn('x/model', hello), want);
  assert.deepEqual(asked, ['https://prices-c.example.test/api/v1/models']);

  process.env.OPENROUTER_BASE_URL = 'https://prices-d.example.test/api/v1';
  asked.length = 0;
  reply = () => R(302, null, null);
  assert.equal(await estimateTurn('x/model', hello), null);
  assert.equal(asked.length, 1);
}

main();
