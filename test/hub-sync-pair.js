'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PassThrough, Writable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, addProject } = require('../lib/hub/store');
const sync = require('../lib/hub/sync');
const pairing = require('../lib/hub/sync-pair');

async function withTimes(changes, run) {
  const saved = { ...pairing.times };
  Object.assign(pairing.times, changes);
  try { return await run(); }
  finally { Object.assign(pairing.times, saved); }
}

// Runs the real readline prompt on streams. Each queued answer is typed once the question shows.
async function atPrompt(temp, { onFingerprint, before, answers = [] }) {
  const input = new PassThrough();
  const queued = [...answers];
  const printed = [];
  let shown = '', code, armed = true;
  const output = new Writable({
    write(chunk, encoding, done) {
      shown += chunk;
      if (armed && String(chunk).includes('Enter the fingerprint')) {
        armed = false;
        const next = queued.shift();
        if (next) setImmediate(() => input.write(next(code)));
      }
      done();
    }
  });
  const io = pairing.terminal({ input, output });
  io.print = line => {
    printed.push(line);
    armed = true;
    const match = /fingerprint on both devices: (\S+)$/.exec(line);
    if (match) {
      code = match[1];
      onFingerprint?.(input);
    }
  };
  let watchdog;
  try {
    if (before) {
      input.write(before);
      await delay(20);
    }
    await Promise.race([
      pairing.confirm(io, Buffer.from('test'), path.join(temp, 'none.cancel')),
      new Promise((resolve, reject) => { watchdog = setTimeout(() => reject(new Error('prompt watchdog expired')), 5000); })
    ]);
    return { printed };
  } catch (error) {
    throw Object.assign(error, { shown, fingerprint: code });
  } finally {
    clearTimeout(watchdog);
    io.close();
  }
}

async function promptCases(temp) {
  const streams = [process.stdin, process.stdout];
  const saved = streams.map(stream => Object.getOwnPropertyDescriptor(stream, 'isTTY'));
  for (const stream of streams) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  const typed = code => code + '\r';
  const early = text => input => setImmediate(() => input.write(text));
  const cases = {
    'told to wait': async () => {
      const { printed } = await atPrompt(temp, { answers: [typed] });
      assert.equal(printed[1], 'Wait for the prompt before you type. Earlier keys are ignored.');
    },
    'pending Enter': () => atPrompt(temp, { onFingerprint: early('\r'), answers: [typed] }),
    'leftover text': () => atPrompt(temp, { before: 'zz', answers: [typed] }),
    'moved cursor': () => atPrompt(temp, { before: 'zz\x1b[D', answers: [typed] }),
    'pending Esc': () => atPrompt(temp, { onFingerprint: early('\x1b'), answers: [typed] }),
    'empty answers': async () => {
      const { printed } = await atPrompt(temp, { answers: [() => '\r', () => '   \r', typed] });
      assert.equal(printed.filter(line => line.startsWith('No fingerprint was entered')).length, 2);
    },
    'wrong code': () => assert.rejects(atPrompt(temp, { answers: [() => '0000\r'] }), error => {
      assert.match(error.message, /4 characters, expected 19/);
      assert.ok(!error.message.includes('0000') && !error.message.includes(error.fingerprint));
      return true;
    }),
    'Ctrl C while flushing': () => assert.rejects(atPrompt(temp, { onFingerprint: early('\x03') }), error => {
      assert.equal(error.name, 'AbortError');
      assert.ok(!error.shown.includes('Enter the fingerprint'), 'no prompt may show');
      return true;
    })
  };
  const failures = [];
  try {
    for (const [name, run] of Object.entries(cases)) {
      try { await run(); }
      catch (error) { failures.push(`${name}: ${error.message.split('\n')[0]}`); }
    }
  } finally {
    streams.forEach((stream, i) => {
      if (saved[i]) Object.defineProperty(stream, 'isTTY', saved[i]);
      else delete stream.isTTY;
    });
  }
  assert.deepEqual(failures, []);
  console.log('keys pressed before the fingerprint prompt never answer it, and an empty answer asks again');
}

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

    // Only one side answers wrongly, then the other must stop without a grant.
    for (const wrong of ['pair', 'join']) {
      let authorizing, shown;
      const io = side => ({
        print(line) {
          shown = /([a-f0-9]{4}(?:-[a-f0-9]{4}){3})$/.exec(line)?.[1] ?? shown;
          const request = side === 'join' && /pair ([a-f0-9]{32})/.exec(line);
          if (request) authorizing = pairing.pair(owner, request[1], options, io('pair'));
        },
        ask: async () => (side === wrong ? '0000-0000-0000-0000' : shown),
        close() {}
      });
      const joining = pairing.join(rejected, shared, options, io('join'));
      const [joined, paired] = await Promise.allSettled([joining, authorizing]);
      const [mistaken, other] = wrong === 'pair' ? [paired, joined] : [joined, paired];
      assert.match(mistaken.reason?.message, /fingerprint mismatch/i);
      assert.match(other.reason?.message, /cancelled on the other device/);
      assert.ok(!fs.readdirSync(root).some(file => file.endsWith('.grant')));
    }
    console.log('a wrong fingerprint on either device cancels the other and grants nothing');

    const stopped = new AbortController();
    let abandoned;
    await assert.rejects(pairing.join(rejected, shared, options, {
      signal: stopped.signal,
      print(line) {
        abandoned = /pair ([a-f0-9]{32})/.exec(line)?.[1] ?? abandoned;
        stopped.abort();
      },
      close() {}
    }), { name: 'AbortError' });
    await assert.rejects(pairing.pair(owner, abandoned, options, {
      print() {},
      ask: async () => assert.fail('an abandoned request must not reach the fingerprint prompt'),
      close() {}
    }), /cancelled on the other device/);
    console.log('an interrupted join cancels its request, and pair refuses it');

    assert.deepEqual(pairing.times, { wait: 1800000, progress: 30000, poll: 500, settle: 600 });

    // The offer never arrives.
    let slow;
    const lines = [];
    await withTimes({ wait: 300, progress: 50, poll: 10 }, () => assert.rejects(pairing.join(rejected, shared, options, {
      print(line) {
        lines.push(line);
        slow = /pair ([a-f0-9]{32})/.exec(line)?.[1] ?? slow;
      },
      close() {}
    }), /timed out waiting for Dropbox/));
    assert.ok(lines.includes(`waiting for ${slow}.offer via Dropbox`), lines.join('\n'));
    const marker = path.join(root, slow + '.cancel');
    assert.equal(fs.readFileSync(marker, 'utf8'), '"expired"\n');
    console.log('a wait names the file it waits for, and a timeout marks the request expired');

    // The computer sleeps past the deadline, and the offer arrives meanwhile.
    await withTimes({ wait: 50, poll: 100 }, () => assert.rejects(pairing.join(rejected, shared, options, {
      print(line) {
        const request = /pair ([a-f0-9]{32})/.exec(line)?.[1];
        if (request) setImmediate(() => fs.writeFileSync(path.join(root, request + '.offer'), '"late"\n'));
      },
      close() {}
    }), /Update spar on both devices/));
    console.log('a wait takes a last look at the file after its deadline');

    const unasked = { print() {}, ask: async () => assert.fail('an expired request must not reach the prompt'), close() {} };
    const offered = path.join(root, slow + '.offer');
    await assert.rejects(pairing.pair(owner, slow, options, unasked), /has expired/);
    assert.equal(fs.existsSync(offered), false);
    fs.rmSync(marker);
    const age = minutes => {
      const then = new Date(Date.now() - minutes * 60 * 1000);
      fs.utimesSync(path.join(root, slow + '.request'), then, then);
    };
    age(31);
    await assert.rejects(pairing.pair(owner, slow, options, unasked), /has expired/);
    assert.equal(fs.existsSync(offered), false);
    assert.equal(fs.existsSync(marker), false);
    age(29);
    await assert.rejects(pairing.pair(owner, slow, options,
      { print() {}, ask: async () => { throw new Error('reached'); }, close() {} }), /reached/);
    console.log('pair refuses a request that is marked expired or is over 30 minutes old');

    await promptCases(temp);

    // The owner is still at the fingerprint prompt when the joiner cancels.
    fs.rmSync(path.join(root, abandoned + '.cancel'));
    await assert.rejects(pairing.pair(owner, abandoned, options, {
      print() {},
      ask() {
        fs.writeFileSync(path.join(root, abandoned + '.cancel'), 'true');
        return new Promise(resolve => setTimeout(resolve, 1200, 'wrong'));
      },
      close() {}
    }), /cancelled on the other device/);
    console.log('a remote cancellation ends an open fingerprint prompt');

    // An older spar uses fully random request IDs and sends bare keys.
    const oldKey = crypto.generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const noPrompt = async () => assert.fail('an incompatible device must not reach the fingerprint prompt');
    const oldRequest = 'ab'.repeat(16);
    fs.writeFileSync(path.join(root, oldRequest + '.request'), JSON.stringify(oldKey) + '\n');
    await assert.rejects(pairing.pair(owner, oldRequest, options, { print() {}, ask: noPrompt, close() {} }),
      /Update spar on both devices/);
    assert.equal(fs.existsSync(path.join(root, oldRequest + '.offer')), false);
    // An older joiner that watches for this marker stops waiting.
    assert.equal(fs.existsSync(path.join(root, oldRequest + '.cancel')), true);
    await assert.rejects(pairing.join(rejected, shared, options, {
      print(line) {
        const request = /pair ([a-f0-9]{32})/.exec(line)?.[1];
        if (request) fs.writeFileSync(path.join(root, request + '.offer'), JSON.stringify(oldKey) + '\n');
      },
      ask: noPrompt,
      close() {}
    }), /Update spar on both devices/);
    assert.equal(sync.config(rejected), undefined);
    console.log('a device with an older spar is refused at once in both directions, with a message to update');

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
