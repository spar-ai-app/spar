'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'players-list-at-once-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.on('exit', () => {
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch (_) {}
});

const apiKeys = require('../../lib/api-keys');
let agents = {};
apiKeys.inventory = provider => provider === 'local' ? [{ alias: 'a' }, { alias: 'b' }, { alias: 'c' }] : [];
apiKeys.selectorProvider = id => id.startsWith('local:') ? { label: 'Local', player: { makePlayer: model => agents[model] } } : null;
apiKeys.parseSelector = id => ({ model: id.slice('local:'.length) });

const runPlayers = require('../../lib/hub/run-players');
runPlayers.localIds = () => ['local:a', 'local:b', 'local:c'];
runPlayers.budgetIds = () => [];

const { listLocal, otherWorkingPlayers } = require('../../lib/players');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function waitImmediates(n) {
  let p = Promise.resolve();
  for (let i = 0; i < n; i++) {
    p = p.then(() => new Promise(r => setImmediate(r)));
  }
  return p;
}

function fillAgents(started, shared, owns) {
  agents = {
    a: {
      id: 'local:a',
      name: 'A',
      runs_on: 'my PC',
      probe: async () => {
        started.n += 1;
        await shared.promise;
        await owns.a.promise;
      },
    },
    b: {
      id: 'local:b',
      name: 'B',
      runs_on: 'my PC',
      probe: async () => {
        started.n += 1;
        await shared.promise;
        await owns.b.promise;
      },
    },
    c: {
      id: 'local:c',
      name: 'C',
      runs_on: 'my PC',
      probe: async () => {
        started.n += 1;
        await shared.promise;
        await owns.c.promise;
      },
    },
  };
}

async function caseListLocal() {
  const started = { n: 0 };
  const shared = deferred();
  const owns = { a: deferred(), b: deferred(), c: deferred() };
  owns.b.promise.catch(() => {});
  fillAgents(started, shared, owns);

  const lines = [];
  const done = listLocal(line => {
    lines.push(line);
  });

  await waitImmediates(20);
  assert.strictEqual(started.n, 3);

  shared.resolve();
  await waitImmediates(20);
  owns.c.resolve();
  await waitImmediates(20);
  owns.b.reject(new Error('b is off'));
  await waitImmediates(20);
  owns.a.resolve();
  await done;

  assert.deepStrictEqual(lines, [
    'local:a | A | my PC | $0 | ready',
    'local:b | B | my PC | $0 | b is off',
    'local:c | C | my PC | $0 | ready',
  ]);
}

async function caseOtherWorkingPlayers() {
  const started = { n: 0 };
  const shared = deferred();
  const owns = { a: deferred(), b: deferred(), c: deferred() };
  owns.b.promise.catch(() => {});
  fillAgents(started, shared, owns);

  const done = otherWorkingPlayers();

  await waitImmediates(20);
  assert.strictEqual(started.n, 3);

  shared.resolve();
  await waitImmediates(20);
  owns.c.resolve();
  await waitImmediates(20);
  owns.b.reject(new Error('b is off'));
  await waitImmediates(20);
  owns.a.resolve();
  const ids = await done;

  assert.deepStrictEqual(ids, ['local:a', 'local:c']);
}

(async () => {
  await caseListLocal();
  await caseOtherWorkingPlayers();
})().catch(err => {
  throw err;
});
