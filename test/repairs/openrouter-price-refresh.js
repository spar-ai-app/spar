'use strict';
// Prices were read once per process, so a long run never noticed a price rise.
const assert = require('node:assert/strict');
const openrouter = require('../../lib/openrouter');

const real = { fetch: globalThis.fetch, now: Date.now };
let clock = Date.parse('2026-10-10T10:00:00Z'), price = '0.000001', up = true, reads = 0, odd = null;
Date.now = () => clock;
process.env.OPENROUTER_API_KEY = 'made-up';
process.env.OPENROUTER_BASE_URL = 'http://127.0.0.1:9';
globalThis.fetch = async url => {
  if (!String(url).endsWith('/models')) throw new Error('unexpected ' + url);
  reads++;
  if (!up) throw new Error('down');
  if (odd) return Response.json(odd);
  return Response.json({ data: [{ id: 'made/up', pricing: { prompt: price, completion: price } }] });
};
(async () => {
  try {
    const shown = async () => (await openrouter.prices()).get('made/up')?.pricing.prompt;
    assert.equal(await shown(), '0.000001');
    price = '0.0001';
    clock += 9 * 60000;
    assert.equal(await shown(), '0.000001');
    assert.equal(reads, 1, 'not read again within ten minutes');
    clock += 2 * 60000;
    assert.equal(await shown(), '0.0001', 'the rise is seen');
    up = false;
    clock += 11 * 60000;
    assert.equal(await shown(), '0.0001', 'a failed refresh keeps the last known price');
    assert.equal(reads, 3);
    up = true;
    for (odd of [{ data: [] }, { data: [{}] }, { data: [null] }, { data: [{ id: 'made/up' }] }, {},
      { data: [{ id: 'made/up', pricing: {} }] }, { data: [{ id: 'made/up', pricing: 'broken' }] }]) {
      assert.equal(await shown(), '0.0001', 'an unusable list keeps the last known price');
    }
    assert.equal(reads, 10, 'and is asked for again at once');
    odd = null;
    price = '0';
    assert.equal(await shown(), '0', 'free is a price');
    console.log('ok');
  } finally { globalThis.fetch = real.fetch; Date.now = real.now; }
})().catch(error => { console.error(error); process.exitCode = 1; });
