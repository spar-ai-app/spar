'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-local-hung-'));
fs.mkdirSync(path.join(home, '.spar'), { mode: 0o700 });
fs.mkdirSync(path.join(home, '.spar', 'api-keys'), { mode: 0o700 });
process.env.HOME = home;
process.env.USERPROFILE = home;

const registry = new Map();
const apiKeysPath = require.resolve('../../lib/api-keys');
require.cache[apiKeysPath] = {
  id: apiKeysPath,
  filename: apiKeysPath,
  loaded: true,
  exports: {
    resolve: (_kind, alias) => {
      const key = registry.get(alias);
      if (!key) throw new Error('unknown alias ' + alias);
      return key;
    },
    read: () => 'test-secret',
    localRedactor: () => text => text,
    thinkMinutes: () => 6,
    validAlias: () => true,
  },
};

require('../../lib/stop').check = () => {};

const { SYSTEM } = require('../../lib/openrouter');
const { line, speed, answered, noReply, condition } = require('../../lib/local-slot');
const { makePlayer, checkLimits, settings } = require('../../lib/local-player');
const { describe } = require('../../lib/local-state');

const servers = [];

async function startServer(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function register(alias, url) {
  registry.set(alias, {
    id: 'id-' + alias,
    alias,
    url,
    displayName: alias[0].toUpperCase() + alias.slice(1),
    model: 'test-model',
    maxMinutes: 15,
    contextTokens: 262144,
    auto: true,
    inputs: { text: true, images: false },
    maxSlots: 1,
  });
  return makePlayer(alias);
}

function sendSse(res, text) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error('Timed out waiting for condition');
}

async function main() {
  // 1. Two prefill timeouts mark the model stuck and warn once; a third does not warn again; SSE clears stuck.
  {
    let mode = 'hang';
    const srv = await startServer((req, res) => {
      req.resume();
      if (mode === 'sse') sendSse(res, 'hello');
    });
    const player = register('hung', srv.url);
    // Seed a fast measured prompt speed so the tiny prompt should fit in half of the short prefill limit.
    // Create the endpoint folder so speed() can persist; otherwise the write is dropped.
    answered(srv.url);
    speed(srv.url, { prompt: 5000 });
    assert.equal(speed(srv.url).prompt, 5000);
    const promptTokens = Math.ceil((Buffer.byteLength(SYSTEM) + 2) / 3);
    const prefill = Math.max(60, Math.ceil(promptTokens / 5000 * 2000) + 10);
    const warnings = [];
    const onWarning = text => warnings.push(text);

    await assert.rejects(
      () => player.play({ prompt: 'hi', localLimits: { prefill }, onWarning }),
      { code: 'local_prefill_timeout' },
    );
    assert.equal(warnings.length, 0);
    assert.equal(player.standing().stuck, false);
    assert.equal(player.standing().resting, false);

    await assert.rejects(
      () => player.play({ prompt: 'hi', localLimits: { prefill }, onWarning }),
      { code: 'local_prefill_timeout' },
    );
    assert.equal(warnings.length, 1);
    assert.equal(
      warnings[0],
      'Hung may be stuck: its last 2 turns got no answer at all, although its server says it is ready. Check or restart the model on its computer.',
    );
    assert.equal(player.standing().stuck, true);
    assert.equal(player.standing().resting, true);
    assert.equal(player.standing().failures, 2);

    await assert.rejects(
      () => player.play({ prompt: 'hi', localLimits: { prefill }, onWarning }),
      { code: 'local_prefill_timeout' },
    );
    assert.equal(warnings.length, 1);
    assert.equal(player.standing().failures, 3);

    mode = 'sse';
    const reply = await player.play({ prompt: 'hi', onWarning });
    assert.equal(reply.text, 'hello');
    assert.equal(player.standing().stuck, false);
    assert.equal(player.standing().resting, false);
    assert.equal(player.standing().failures, 0);
  }

  // 2. Slow HTTP 500 counts as no answer and skips effort retry; fast HTTP 500 still retries without effort.
  {
    let hitsSlow = 0;
    const srvSlow = await startServer((req, res) => {
      hitsSlow++;
      req.resume();
      setTimeout(() => { res.writeHead(500); res.end('error'); }, 50);
    });
    const pSlow = register('slowerr', srvSlow.url);
    await assert.rejects(
      () => pSlow.play({ prompt: 'hi', effort: 'high', localLimits: { slowError: 20 } }),
      { status: 500 },
    );
    assert.equal(hitsSlow, 1);
    assert.equal(pSlow.standing().failures, 1);

    let hitsFast = 0;
    const seenEfforts = [];
    const srvFast = await startServer((req, res) => {
      hitsFast++;
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        seenEfforts.push(JSON.parse(body).reasoning_effort);
        setTimeout(() => {
          if (hitsFast === 1) { res.writeHead(500); res.end('bad effort'); }
          else sendSse(res, 'ok');
        }, 50);
      });
    });
    const pFast = register('fasterr', srvFast.url);
    const reply = await pFast.play({ prompt: 'hi', effort: 'high', localLimits: { slowError: 60_000 } });
    assert.equal(reply.text, 'ok');
    assert.equal(hitsFast, 2);
    assert.deepEqual(seenEfforts, ['high', undefined]);
    assert.equal(pFast.standing().failures, 0);
  }

  // 3. Slow hanging /health and /v1/models, closed port, and hang-once-then-answer.
  {
    const saved = { ...checkLimits };
    checkLimits.first = 60;
    checkLimits.total = 180;
    checkLimits.pause = 20;
    try {
      const srvHang = await startServer((req, _res) => { req.resume(); });
      const pHang = register('slowcheck', srvHang.url);
      assert.deepEqual(await pHang.probe(), { slow: true });
      const reachHang = pHang.reachable(true);
      assert.equal(await reachHang.done, true);
      assert.equal(reachHang.ok, true);
      assert.equal(reachHang.slow, true);

      const temp = http.createServer();
      await new Promise(resolve => temp.listen(0, '127.0.0.1', resolve));
      const closedPort = temp.address().port;
      await new Promise(resolve => temp.close(resolve));
      const pClosed = register('closed', `http://127.0.0.1:${closedPort}`);
      await assert.rejects(() => pClosed.probe(), { code: 'local_unreachable' });
      const reachClosed = pClosed.reachable(true);
      assert.equal(await reachClosed.done, false);
      assert.equal(reachClosed.ok, false);
      assert.equal(reachClosed.code, 'local_unreachable');

      let hits = 0;
      const srvFlaky = await startServer((req, res) => {
        req.resume();
        hits++;
        if (hits === 1) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'test-model', context_length: 8192 }] }));
      });
      const pFlaky = register('flaky', srvFlaky.url);
      assert.deepEqual(await pFlaky.probe(), { slow: false });
      assert.equal(hits, 2);
    } finally {
      Object.assign(checkLimits, saved);
    }
  }

  // 4. line(): started before first text, writing after first text, with one turn waiting.
  {
    let reqCount = 0;
    let markArrived, allowFirstText, allowFinish, markGotText;
    const arrived = new Promise(resolve => { markArrived = resolve; });
    const firstText = new Promise(resolve => { allowFirstText = resolve; });
    const finish = new Promise(resolve => { allowFinish = resolve; });
    const gotText = new Promise(resolve => { markGotText = resolve; });

    const srv = await startServer(async (req, res) => {
      req.resume();
      reqCount++;
      if (reqCount === 1) {
        markArrived();
        await firstText;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"part1"}}]}\n\n');
        await finish;
        res.end('data: {"choices":[{"delta":{"content":"part2"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      } else {
        sendSse(res, 'second');
      }
    });
    const player = register('lined', srv.url);
    const turn1 = player.play({ prompt: 'one', onText: () => markGotText() });
    await arrived;
    const turn2 = player.play({ prompt: 'two' });
    await waitFor(() => line(srv.url).waiting === 1);
    assert.deepEqual(line(srv.url), { playing: 'started', waiting: 1 });

    allowFirstText();
    await gotText;
    assert.deepEqual(line(srv.url), { playing: 'writing', waiting: 1 });

    allowFinish();
    const [r1, r2] = await Promise.all([turn1, turn2]);
    assert.equal(r1.text, 'part1part2');
    assert.equal(r2.text, 'second');
    assert.deepEqual(line(srv.url), { playing: null, waiting: 0 });
  }

  // 5. Queue clock resets when the head of the line moves: three 600 ms turns all finish with queue 1000 ms.
  {
    const srv = await startServer((req, res) => {
      req.resume();
      setTimeout(() => sendSse(res, 'ok'), 600);
    });
    const player = register('queued', srv.url);
    const t0 = performance.now();
    const replies = await Promise.all([
      player.play({ prompt: '1', localLimits: { queue: 1000 } }),
      player.play({ prompt: '2', localLimits: { queue: 1000 } }),
      player.play({ prompt: '3', localLimits: { queue: 1000 } }),
    ]);
    assert.deepEqual(replies.map(r => r.text), ['ok', 'ok', 'ok']);
    assert.ok(performance.now() - t0 >= 1700);
  }

  // 6. describe() texts for ready, busy, slow, stuck, unavailable.
  {
    const fake = status => ({
      standing: () => ({
        stuck: false, resting: false, failures: 0, failed_at: null, answered_at: null,
        playing: null, waiting: 0, ...status,
      }),
    });

    assert.deepEqual(describe(fake({}), { ok: true, slow: false }), { state: 'ready', text: 'ready' });
    assert.deepEqual(describe(fake({}), { ok: true, slow: true }), { state: 'slow', text: 'answers slowly' });
    assert.deepEqual(
      describe(fake({ playing: 'started', waiting: 0 }), { ok: true, slow: false }),
      { state: 'busy', text: 'busy, started, no byte yet' },
    );
    assert.deepEqual(
      describe(fake({ playing: 'writing', waiting: 2 }), { ok: true, slow: false }),
      { state: 'busy', text: 'busy, writing, 2 waiting in line' },
    );
    assert.deepEqual(
      describe(fake({ playing: null, waiting: 3 }), { ok: true, slow: false }),
      { state: 'busy', text: 'busy, 3 waiting in line' },
    );
    assert.deepEqual(
      describe(fake({ playing: 'writing', waiting: 1 }), { ok: true, slow: true }),
      { state: 'busy', text: 'answers slowly, busy, writing, 1 waiting in line' },
    );
    assert.deepEqual(
      describe(fake({ stuck: true, failures: 3, failed_at: Date.now() - 5 * 60_000 }), { ok: true, slow: false }),
      {
        state: 'stuck',
        text: 'may be stuck: its last 3 turns got no answer at all, the last one 5 min ago. Check or restart the model on its computer.',
      },
    );
    assert.deepEqual(
      describe(fake({}), { ok: false, slow: false, message: 'Server is unreachable.' }),
      { state: 'unavailable', text: 'Server is unreachable.' },
    );
  }

  // 7. HTTP 503 on /health and /v1/models is busy: twice gives slow; once then an answer gives slow false.
  {
    const srvBusy = await startServer((req, res) => {
      req.resume();
      res.writeHead(503);
      res.end();
    });
    const pBusy = register('busy503', srvBusy.url);
    assert.deepEqual(await pBusy.probe(), { slow: true });
    const reachBusy = pBusy.reachable(true);
    assert.equal(await reachBusy.done, true);
    assert.equal(reachBusy.ok, true);
    assert.equal(reachBusy.slow, true);

    let modelHits = 0;
    const srvModel = await startServer((req, res) => {
      req.resume();
      modelHits++;
      if (modelHits === 1) { res.writeHead(503); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'test-model', context_length: 8192 }] }));
    });
    const pModel = register('once503m', srvModel.url);
    assert.deepEqual(await pModel.probe(), { slow: false });
    assert.equal(modelHits, 2);

    let healthHits = 0;
    const srvHealth = await startServer((req, res) => {
      req.resume();
      healthHits++;
      if (healthHits === 1) { res.writeHead(503); res.end(); return; }
      res.writeHead(200);
      res.end('ok');
    });
    const pHealth = register('once503h', srvHealth.url);
    const reachHealth = pHealth.reachable(true);
    assert.equal(await reachHealth.done, true);
    assert.equal(reachHealth.ok, true);
    assert.equal(reachHealth.slow, false);
    assert.equal(healthHits, 2);
  }

  // 8. First try times out and the second is refused; a recent answer gives slow.
  {
    const saved = { ...checkLimits };
    checkLimits.first = 60;
    checkLimits.total = 180;
    checkLimits.pause = 20;
    try {
      let connected = false;
      const srv = await startServer((req, _res) => {
        req.resume();
        connected = true;
      });
      answered(srv.url);
      const player = register('timerefuse', srv.url);
      const pending = player.probe();
      await waitFor(() => connected);
      await delay(checkLimits.first + 15);
      srv.server.closeAllConnections?.();
      await new Promise(resolve => srv.server.close(resolve));
      assert.deepEqual(await pending, { slow: true });
    } finally {
      Object.assign(checkLimits, saved);
    }
  }

  // 9. settings() names a slow check instead of unreachable.
  {
    const saved = { ...checkLimits };
    checkLimits.first = 60;
    checkLimits.total = 180;
    checkLimits.pause = 20;
    try {
      const srv = await startServer((req, _res) => { req.resume(); });
      await assert.rejects(
        () => settings('slowset', { url: srv.url, name: 'Lake' }, 'test-secret'),
        {
          code: 'local_slow_check',
          message: 'Lake is busy or answers slowly, so spar could not read its model name. Try again, or name the model with --model.',
        },
      );
    } finally {
      Object.assign(checkLimits, saved);
    }
  }

  // 10. Failures keep counting with no expiry.
  {
    const srv = await startServer((req, res) => {
      req.resume();
      res.writeHead(200);
      res.end();
    });
    noReply(srv.url);
    const file = path.join(home, '.spar', 'api-keys', 'local-slots', createHash('sha256').update(srv.url).digest('hex'), 'health');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.failed_at = Date.now() - 3 * 24 * 60 * 60_000;
    fs.writeFileSync(file, JSON.stringify(data));
    assert.equal(noReply(srv.url), 2);
    assert.equal(condition(srv.url).stuck, true);
    assert.equal(condition(srv.url).failures, 2);
  }

  // 11. A turn that holds the slot but waits on HTTP 503 counts as waiting.
  {
    const srv = await startServer((req, res) => {
      req.resume();
      res.writeHead(503, { 'Retry-After': '2' });
      res.end();
    });
    const player = register('wait503', srv.url);
    const ac = new AbortController();
    const turn = player.play({ prompt: 'hi', signal: ac.signal, localLimits: { queue: 5000, backoff: 200 } });
    await waitFor(() => {
      const view = line(srv.url);
      return view.playing === null && view.waiting === 1;
    });
    assert.deepEqual(line(srv.url), { playing: null, waiting: 1 });
    ac.abort();
    await assert.rejects(() => turn);
  }

  // 12. A turn that waited in line longer than half its queue limit still has the whole limit for a 503 wait.
  {
    let n = 0;
    const srv = await startServer((req, res) => {
      req.resume();
      n++;
      if (n === 1) setTimeout(() => sendSse(res, 'one'), 1800);
      else if (n === 2) { res.writeHead(503); res.end(); }
      else sendSse(res, 'two');
    });
    const player = register('clock503', srv.url);
    const first = player.play({ prompt: '1', localLimits: { queue: 2500, backoff: 1200 } });
    await waitFor(() => line(srv.url).playing === 'started');
    const second = player.play({ prompt: '2', localLimits: { queue: 2500, backoff: 1200 } });
    await waitFor(() => line(srv.url).waiting === 1);
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.text, 'one');
    assert.equal(b.text, 'two');
  }
}

main()
  .finally(() => {
    for (const server of servers) {
      server.closeAllConnections?.();
      server.close();
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  })
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
