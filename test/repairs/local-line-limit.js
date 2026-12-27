'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-local-line-limit-'));
fs.mkdirSync(path.join(home, '.spar'), { mode: 0o700 });
fs.mkdirSync(path.join(home, '.spar', 'api-keys'), { mode: 0o700 });
process.env.HOME = home;
process.env.USERPROFILE = home;

const real = performance.now.bind(performance);
let ahead = 0;
Object.defineProperty(performance, 'now', { configurable: true, value: () => real() + ahead });
function jump(ms) { ahead += ms; }
async function waitReal(ms) { await new Promise(resolve => setTimeout(resolve, ms)); }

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

const localPlayer = require('../../lib/local-player');
const { makePlayer } = localPlayer;
const { setQueueClass } = require('../../lib/local-slot');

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
    maxMinutes: 5,
    contextTokens: 262144,
    auto: true,
    inputs: { text: true, images: false },
    maxSlots: 1,
  });
  return makePlayer(alias);
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = real() + timeoutMs;
  while (real() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error('Timed out waiting for condition');
}

function sha256hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function slotFolder(srv) {
  const base = localPlayer.endpoint(srv.url).base;
  const folder = path.join(home, '.spar', 'api-keys', 'local-slots', sha256hex(base));
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  return folder;
}

function ticketPath(folder, number, token) {
  return path.join(folder, `${number}-${token}.json`);
}

function writeTicket(folder, number, token, options = {}) {
  const data = {
    pid: process.pid,
    boot: Date.now() - os.uptime() * 1000,
    host_hash: sha256hex(os.hostname()),
    token,
    acquired_at: options.acquired_at === undefined ? (options.state === 'running' ? Date.now() : null) : options.acquired_at,
    heartbeat_at: Date.now(),
    queue_class: options.queue_class || 'feeder',
    queued_at: options.queued_at === undefined ? Date.now() : options.queued_at,
    state: options.state || 'waiting',
  };
  if (options.state !== undefined) data.state = options.state;
  const target = ticketPath(folder, number, token);
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, target);
  return target;
}

function rewriteTicket(folder, number, token, patch) {
  const target = ticketPath(folder, number, token);
  const data = JSON.parse(fs.readFileSync(target, 'utf8'));
  Object.assign(data, patch);
  data.heartbeat_at = Date.now();
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, target);
  return target;
}

function removeTicket(folder, number, token) {
  fs.rmSync(ticketPath(folder, number, token), { force: true });
}

async function startTurn(player) {
  setQueueClass('feeder');
  let settled = null;
  player.play({ prompt: 'hi' }).then(
    reply => { settled = { reply }; },
    error => { settled = { error }; },
  );
  return () => settled;
}

async function main() {
  let requests1 = 0;
  const srv1 = await startServer(() => { requests1 += 1; });
  const player1 = register('alpha', srv1.url);
  const folder1 = slotFolder(srv1);
  writeTicket(folder1, 1, 'token-a-1', { queue_class: 'person', state: 'running' });
  writeTicket(folder1, 2, 'token-w-1', { queue_class: 'feeder', state: 'waiting' });
  const getSettled1 = await startTurn(player1);
  await waitReal(300);
  jump(500000);
  await waitReal(300);
  assert.equal(getSettled1(), null);
  writeTicket(folder1, 4, 'token-b-1', { queue_class: 'person', state: 'running' });
  await waitReal(300);
  removeTicket(folder1, 1, 'token-a-1');
  await waitReal(300);
  jump(500000);
  await waitReal(300);
  assert.equal(getSettled1(), null);
  jump(101000);
  await waitFor(() => getSettled1() !== null, 5000);
  const settled1 = getSettled1();
  assert.equal(settled1.error && settled1.error.code, 'local_slot_timeout');
  assert.match(settled1.error.message, /another order on this computer is using/);
  assert.equal(requests1, 0);
  removeTicket(folder1, 2, 'token-w-1');
  removeTicket(folder1, 4, 'token-b-1');

  let requests2 = 0;
  const srv2 = await startServer(() => { requests2 += 1; });
  const player2 = register('beta', srv2.url);
  const folder2 = slotFolder(srv2);
  writeTicket(folder2, 1, 'token-a-2', { queue_class: 'person', state: 'running' });
  writeTicket(folder2, 2, 'token-w-2', { queue_class: 'feeder', state: 'waiting' });
  const getSettled2 = await startTurn(player2);
  await waitReal(300);
  jump(500000);
  await waitReal(300);
  assert.equal(getSettled2(), null);
  writeTicket(folder2, 4, 'token-arrival-2', { queue_class: 'feeder', state: 'waiting' });
  await waitReal(300);
  assert.equal(getSettled2(), null);
  removeTicket(folder2, 2, 'token-w-2');
  await waitReal(300);
  assert.equal(getSettled2(), null);
  rewriteTicket(folder2, 4, 'token-arrival-2', { queued_at: Date.now() - 400000 });
  await waitReal(300);
  assert.equal(getSettled2(), null);
  rewriteTicket(folder2, 1, 'token-a-2', { state: 'waiting' });
  await waitReal(300);
  assert.equal(getSettled2(), null);
  jump(101000);
  await waitFor(() => getSettled2() !== null, 5000);
  const settled2 = getSettled2();
  assert.equal(settled2.error && settled2.error.code, 'local_slot_timeout');
  assert.equal(requests2, 0);
  removeTicket(folder2, 1, 'token-a-2');
  removeTicket(folder2, 4, 'token-arrival-2');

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
