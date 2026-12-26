'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makePlayer } = require('../../lib/openrouter.js');

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const prev = {
    HOME: process.env.HOME,
    KEY: process.env.OPENROUTER_API_KEY,
    BASE: process.env.OPENROUTER_BASE_URL,
    fetch: global.fetch,
  };
  process.env.HOME = process.env.USERPROFILE = dir;
  process.env.OPENROUTER_API_KEY = 'test-key';
  delete process.env.OPENROUTER_BASE_URL;
  const keyJson = { data: { limit: 100, limit_remaining: 100, include_byok_in_limit: true } };
  const modelsJson = { data: [{ id: 'm', pricing: { prompt: '0', completion: '0' }, top_provider: { max_completion_tokens: 100 } }] };
  const stub = (chatBody) => {
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/chat/completions')) return new Response(chatBody);
      if (u.includes('/models')) return new Response(JSON.stringify(modelsJson), { status: 200 });
      if (u.includes('/key')) return new Response(JSON.stringify(keyJson), { status: 200 });
      throw new Error('unexpected fetch ' + u);
    };
  };
  try {
    stub('data: {"choices":[{"delta":{"content":"half"}}]}\ndata: {"choi');
    const cut = await makePlayer('m').play({ prompt: 'p', solo: false });
    assert.equal(cut.text, 'half');
    assert.equal(cut.incomplete, true);
    assert.deepEqual(cut.warnings, ['OpenRouter (m) ended its reply without saying it had finished, so it may be incomplete.']);

    stub('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    const ok = await makePlayer('m').play({ prompt: 'p', solo: false });
    assert.equal(ok.text, 'ok');
    assert.equal(ok.rawText, 'ok');
    assert.equal(ok.incomplete, undefined);
    assert.equal(ok.warnings, undefined);

    stub('data: {"choices":[{"delta":{"content":"cut"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
    const len = await makePlayer('m').play({ prompt: 'p', solo: false });
    assert.equal(len.text, 'cut');
    assert.equal(len.incomplete, true);
    assert.deepEqual(len.warnings, ['OpenRouter (m) reached its output limit, so its reply may be incomplete.']);
  } finally {
    global.fetch = prev.fetch;
    if (prev.HOME === undefined) delete process.env.HOME; else process.env.HOME = process.env.USERPROFILE = prev.HOME;
    if (prev.KEY === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = prev.KEY;
    if (prev.BASE === undefined) delete process.env.OPENROUTER_BASE_URL; else process.env.OPENROUTER_BASE_URL = prev.BASE;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

run();
