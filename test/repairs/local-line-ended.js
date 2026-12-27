'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-local-line-ended-'));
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

const { makePlayer, waitedText } = require('../../lib/local-player');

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
  {
    let hits = 0;
    const srv = await startServer((req, res) => { hits++; req.resume(); });
    const player = register('line', srv.url);
    const first = new AbortController();
    const firstTurn = player.play({ prompt: 'hi', signal: first.signal }).catch(() => {});
    try {
      await waitFor(() => hits >= 1);
      await assert.rejects(
        () => player.play({ prompt: 'hi', localLimits: { queue: 40 } }),
        error => {
          assert.equal(error.code, 'local_slot_timeout');
          assert.equal(error.message, 'Line stayed busy too long: another order on this computer is using Line, waited less than 1 s. Try again later or pick another player.');
          return true;
        },
      );
    } finally {
      first.abort();
      await firstTurn;
    }
  }

  {
    let hits = 0;
    const srv = await startServer((req, res) => { hits++; req.resume(); });
    const player = register('stop', srv.url);
    const first = new AbortController();
    const firstTurn = player.play({ prompt: 'hi', signal: first.signal }).catch(() => {});
    try {
      await waitFor(() => hits >= 1);
      const controller = new AbortController();
      const warnings = [];
      const turn = player.play({
        prompt: 'hi',
        signal: controller.signal,
        onWarning: text => warnings.push(text),
      });
      await delay(50);
      controller.abort();
      await assert.rejects(() => turn, error => error.name === 'AbortError');
      assert.deepEqual(warnings, ['The turn was stopped while waiting: another order on this computer is using Stop, waited less than 1 s.']);
    } finally {
      first.abort();
      await firstTurn;
    }
  }

  {
    let hits = 0;
    const srv = await startServer((req, res) => {
      hits++;
      req.resume();
      setTimeout(() => sendSse(res, 'ok'), 200);
    });
    const player = register('working', srv.url);
    const controller = new AbortController();
    const warnings = [];
    const turn = player.play({
      prompt: 'hi',
      signal: controller.signal,
      onWarning: text => warnings.push(text),
    });
    await waitFor(() => hits >= 1);
    controller.abort();
    await assert.rejects(() => turn, error => error.name === 'AbortError');
    assert.deepEqual(warnings, []);
  }

  assert.equal(waitedText(999), 'less than 1 s');
  assert.equal(waitedText(60000), '60 s');
  assert.equal(waitedText(119999), '119 s');
  assert.equal(waitedText(600000), '10 min');

  {
    const srv = await startServer((req, res) => { req.resume(); sendSse(res, 'hello'); });
    const player = register('plain', srv.url);
    const warnings = [];
    const reply = await player.play({ prompt: 'hi', onWarning: text => warnings.push(text) });
    assert.equal(reply.text, 'hello');
    assert.deepEqual(warnings, []);
  }

  console.log('ok');
}

main()
  .finally(async () => {
    for (const server of servers) {
      try { server.closeAllConnections?.(); } catch {}
      await new Promise(resolve => server.close(() => resolve()));
    }
    fs.rmSync(home, { recursive: true, force: true });
  })
  .catch(error => { console.error(error); process.exitCode = 1; });
