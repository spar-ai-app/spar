'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { makePlayer } = require('../../lib/openrouter.js');

const model = 'test/model';

async function waitFor(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the stub to receive the chat request.');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-openrouter-negative-cost-'));
  const beforeHome = process.env.HOME;
  const beforeUserProfile = process.env.USERPROFILE;
  process.env.HOME = process.env.USERPROFILE = tmpDir;
  let mode = 'negative';
  let receivedChat = false;
  let releaseAbortHold;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/key') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { limit: 100, limit_remaining: 100, include_byok_in_limit: true, is_byok: false, byok_usage: 0, byok_usage_daily: 0, byok_usage_weekly: 0, byok_usage_monthly: 0 } }));
      return;
    }
    if (url.pathname === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: model, pricing: { prompt: '0.000001', completion: '0.000002', request: 0 }, context_length: 8192, top_provider: { max_completion_tokens: 1024 } }] }));
      return;
    }
    if (url.pathname === '/chat/completions') {
      for await (const chunk of req) { void chunk; }
      receivedChat = true;
      if (mode === 'abort') {
        await new Promise(resolve => {
          releaseAbortHold = resolve;
          res.once('close', resolve);
        });
        return;
      }
      const cost = mode === 'negative' ? -1 : 0.25;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', model, choices: [{ delta: { content: 'hello' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.OPENROUTER_API_KEY = 'test-key';
  process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  try {
    mode = 'negative';
    const negativePlayer = makePlayer(model);
    const negativeProvenance = {};
    const negativeResult = await negativePlayer.play({ prompt: 'x', provenance: negativeProvenance });
    assert.equal(negativeResult.text, 'hello');
    assert.equal(negativeResult.cost, null);
    assert.equal(negativePlayer.unpriced, 1);
    assert.equal(negativePlayer.spent, 0);
    const roundTripped = JSON.parse(JSON.stringify(negativeProvenance));
    assert.equal('cost' in roundTripped.usage, false);
    assert.equal(roundTripped.usage.prompt_tokens, 10);

    mode = 'positive';
    const positivePlayer = makePlayer(model);
    const positiveProvenance = {};
    const positiveResult = await positivePlayer.play({ prompt: 'x', provenance: positiveProvenance });
    assert.equal(positiveResult.text, 'hello');
    assert.equal(positiveResult.cost, 0.25);
    assert.equal(positivePlayer.spent, 0.25);
    assert.equal(positiveProvenance.usage.cost, 0.25);
    assert.equal(positivePlayer.unpriced, undefined);

    mode = 'abort';
    receivedChat = false;
    const abortPlayer = makePlayer(model);
    const abortProvenance = {};
    const controller = new AbortController();
    const pending = abortPlayer.play({ prompt: 'x', provenance: abortProvenance, signal: controller.signal });
    await waitFor(() => receivedChat);
    controller.abort();
    await assert.rejects(pending);
    assert.equal(abortPlayer.unpriced, 1);
  } finally {
    if (releaseAbortHold) releaseAbortHold();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(() => resolve()));
    if (beforeHome === undefined) delete process.env.HOME;
    else process.env.HOME = beforeHome;
    if (beforeUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = beforeUserProfile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})();
