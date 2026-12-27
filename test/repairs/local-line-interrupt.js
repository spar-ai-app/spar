'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-local-line-interrupt-'));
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

const { makePlayer, lineWaits } = require('../../lib/local-player');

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

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error('Timed out waiting for condition');
}

async function main() {
  let hits = 0;
  const srv = await startServer((req, res) => { hits++; req.resume(); });
  const player = register('line', srv.url);
  const first = new AbortController();
  const firstTurn = player.play({ prompt: 'hi', signal: first.signal }).catch(() => {});
  try {
    await waitFor(() => hits >= 1);
    assert.deepEqual(lineWaits(), []);
    const second = new AbortController();
    const secondTurn = player.play({ prompt: 'hi', signal: second.signal }).catch(() => {});
    try {
      await delay(50);
      assert.deepEqual(lineWaits(), ['The turn was stopped while waiting: another order on this computer is using Line, waited less than 1 s.']);
      second.abort();
      await secondTurn;
    } finally {
      second.abort();
      await secondTurn;
    }
  } finally {
    first.abort();
    await firstTurn;
  }
  assert.deepEqual(lineWaits(), []);

  const spar = fs.readFileSync(path.join(__dirname, '../../bin/spar.js'), 'utf8');
  const interruptStart = spar.indexOf('const interrupt =');
  const lineWaitsAt = spar.indexOf('lineWaits()', interruptStart);
  const finishAt = spar.indexOf('finish(endedAt)', interruptStart);
  assert.notEqual(interruptStart, -1);
  assert.notEqual(lineWaitsAt, -1);
  assert.notEqual(finishAt, -1);
  assert.ok(lineWaitsAt > interruptStart && lineWaitsAt < finishAt);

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
