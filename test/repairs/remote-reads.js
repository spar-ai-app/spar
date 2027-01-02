'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

require('./remote-reads.cjs')(async ({ call, limitQueueProbe, ready, gated, release, text, success, clients, activation, settings, busy, storage, dir, identity, project, conversation, preload }) => {
  gated();
  const first = call('list_projects');
  const one = await ready();
  const second = call('list_projects', {}, 1);
  const two = await ready();
  const start = performance.now();
  assert.deepEqual(await call('ping'), {});
  assert.ok(performance.now() - start < 1000);
  settings.execArgv = [];
  const searchStart = performance.now();
  success(await call('search_history', { query: 'orchard' }));
  assert.ok(performance.now() - searchStart < 1000);
  const order = [];
  const third = call('list_projects').then(result => { success(result); order.push(0); });
  const fourth = call('list_projects', {}, 2).then(result => { success(result); order.push(2); });
  const restore = limitQueueProbe();
  try {
    assert.equal(text(await call('list_projects', { limit: 1 })), busy);
  } finally { restore(); }
  release(two);
  await Promise.race([third, fourth]);
  assert.deepEqual(order, [2]);
  release(one);
  await Promise.all([first, second, third, fourth]);
  gated();
  const search = call('search_history', { query: 'orchard' });
  const pid = await ready();
  settings.execArgv = [];
  const before = performance.now();
  success(await call('list_projects'));
  assert.ok(performance.now() - before < 1000);
  release(pid);
  success(await search);

  gated();
  settings.ms = settings.readMs = 1200;
  const slow = call('get_messages', { conversation });
  const killed = await ready();
  assert.equal(text(await slow), 'The read timed out.');
  assert.throws(() => process.kill(killed, 0), { code: 'ESRCH' });
  settings.ms = settings.readMs = 10000;
  settings.execArgv = [];
  assert.match(text(await call('get_messages', { conversation })), /Moon Orchard/);
  gated();
  const crashed = call('get_project', { project });
  process.kill(await ready(), 'SIGKILL');
  const failure = await crashed;
  assert.equal(failure.isError, true);
  assert.match(text(failure), /read stopped/);
  const stop = new AbortController();
  const cancelled = call('get_project', { project }, 0, stop.signal);
  const stopped = await ready();
  stop.abort();
  assert.equal(text(await cancelled), 'The read timed out.');
  assert.throws(() => process.kill(stopped, 0), { code: 'ESRCH' });
  settings.execArgv = [];
  success(await call('list_projects'));
  // Stop the actual worker with both slots occupied and a third request waiting.
  const active = { ...activation, run: 'lake', dir, pid: process.pid, port: 8787 };
  storage.saveState(active);
  storage.saveConfig({ ...storage.config(), clients: clients.map(client => ({
    ...client, name: 'Lake', created: client.last_used, revoked: false, redirects: ['https://example.invalid/callback']
  })) });
  const worker = require('node:child_process').fork(require.resolve('../../lib/remote/worker'), [], {
    env: { ...process.env, SPAR_REMOTE_WORKER: '1', SPAR_TEST_DISABLE_AUTO_PROBE: '1' },
    execArgv: [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '--require', preload]
  });
  const closed = require('node:events').once(worker, 'close');
  const timer = setTimeout(() => worker.kill('SIGKILL'), 12000);
  try {
    worker.send({ type: 'init', activation: active, identity });
    const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spar_list_projects' } });
    const checkBusy = async (reqId, elapsedMs) => {
      const response = new Promise(resolve => worker.on('message', message => {
        if (message.type === 'response' && message.reqId === reqId) resolve(message);
      }));
      const probe = JSON.parse(raw);
      if (reqId === 'queue') probe.params.arguments = { limit: 1 };
      const request = () => worker.send({ type: 'request', raw: JSON.stringify(probe), reqId, clientId: clients[0].id, elapsedMs });
      if (reqId === 'delivery') request();
      const child = reqId === 'delivery' && await ready();
      const wait = async () => {
        if (child) release(child);
        else request();
        return Promise.race([response, delay(3000).then(() => null)]);
      };
      const reply = reqId === 'queue' ? await wait() : await storage.lockAsync(wait, 'operation');
      assert.equal(reply?.status, 503);
      assert.equal(reply.headers['Retry-After'], '5');
      assert.equal(JSON.parse(reply.body).error.code, -32001);
    };
    await checkBusy('admission', 23500);
    await checkBusy('delivery', 23500);
    for (const client of clients) worker.send({ type: 'request', raw, reqId: client.id, clientId: client.id });
    const running = [await ready(), await ready()];
    await checkBusy('queue', 0);
    assert.equal(storage.lock(() => true), true);
    worker.send({ type: 'stop' });
    assert.equal((await closed)[0], 0);
    for (const child of running) assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
  } finally {
    clearTimeout(timer);
    if (worker.exitCode === null) worker.kill('SIGKILL');
    await closed;
  }
});
