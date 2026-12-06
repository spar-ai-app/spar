'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openHub, addProject } = require('../lib/hub/store');
const sync = require('../lib/hub/sync');
const pairing = require('../lib/hub/sync-pair');

async function test() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-pair-'));
  const owner = openHub(path.join(temp, 'owner'));
  const joiner = openHub(path.join(temp, 'joiner'));
  const rejected = openHub(path.join(temp, 'rejected'));
  const shared = fs.mkdirSync(path.join(temp, 'shared'), { recursive: true });
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) };
  try {
    const bin = path.resolve(__dirname, '../bin/spar.js');
    for (const args of [['join', shared], ['pair', '0'.repeat(32)], ['init', shared, '--recovery']]) {
      const result = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), bin, 'hub', 'sync', ...args], { encoding: 'utf8',
        env: { ...process.env, SPAR_HUB_DIR: path.join(temp, 'must-not-exist') } });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /in a terminal, not inside an AI session/);
    }
    assert.equal(fs.existsSync(path.join(temp, 'must-not-exist')), false);
    console.log('pair, join and paper recovery setup refuse non-TTY input or output');

    addProject(owner, 'Orchard', 'Snapshot instructions', new Date().toISOString());
    sync.init(owner, shared, { keystore });
    const options = { keystore };
    async function attempt(db, mismatch) {
      const matches = [];
      let authorizing;
      const io = print => ({
        print,
        ask: async () => mismatch ? '0000-0000-0000-0000' : matches.at(-1),
        close() {}
      });
      const remember = line => {
        const match = /([a-f0-9]{4}(?:-[a-f0-9]{4}){3})$/.exec(line);
        if (match) matches.push(match[1]);
      };
      const joining = pairing.join(db, shared, options, io(line => {
        remember(line);
        const request = /pair ([a-f0-9]{32})/.exec(line);
        if (request) authorizing = pairing.pair(owner, request[1], options, io(remember));
      }));
      assert.ok(authorizing);
      return { results: await Promise.allSettled([joining, authorizing]), matches };
    }

    const denied = await attempt(rejected, true);
    for (const result of denied.results) assert.match(result.reason?.message, /fingerprint mismatch/i);
    assert.equal(sync.config(rejected), undefined);
    const root = sync.journal(shared, false);
    assert.ok(!fs.readdirSync(root).some(file => file.endsWith('.grant')));
    console.log('fingerprint mismatch leaves the joiner unconfigured and writes no wrapped group key');

    const approved = await attempt(joiner, false);
    for (const result of approved.results) assert.equal(result.status, 'fulfilled', result.reason?.stack);
    assert.equal(approved.matches.length, 2);
    assert.equal(approved.matches[0], approved.matches[1]);
    assert.equal(sync.config(joiner).group_id, sync.config(owner).group_id);
    sync.syncIfEnabled(joiner, keystore);
    assert.equal(joiner.prepare('SELECT instructions FROM projects').get().instructions, 'Snapshot instructions');
    const key = keys.get(sync.config(owner).device);
    for (const file of fs.readdirSync(root).filter(name => /\.(request|offer|grant)$/.test(name))) {
      const content = fs.readFileSync(path.join(root, file), 'utf8');
      assert.ok(!content.includes(key.toString('base64url')));
      assert.ok(!content.includes(key.toString('hex')));
    }
    console.log('X25519 pairing shows matching fingerprints and a new device loads the owner snapshot');

    const done = new Promise((resolve, reject) => {
      const watchdog = setTimeout(() => reject(new Error('background sync watchdog expired')), 3000);
      assert.equal(sync.scheduleSync(owner, {
        timeout: 1,
        onError(error) { clearTimeout(watchdog); resolve(error); }
      }), true);
      assert.equal(sync.scheduleSync(owner), false);
    });
    owner.exec("UPDATE projects SET instructions = 'Capture can still write'");
    assert.equal(owner.prepare('SELECT instructions FROM projects').get().instructions, 'Capture can still write');
    assert.match((await done).message, /timed out/);
    console.log('background sync has an independent deadline and capture can write while it is pending');
  } finally {
    for (const db of [owner, joiner, rejected]) db.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

test().catch(error => { console.error(error); process.exitCode = 1; });
