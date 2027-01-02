'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const renewing = require('../../lib/claude-renewing');
const { privateJson } = require('../../lib/private-json');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-claude-renewing-'));
const savedEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  SPAR_TEST_DISABLE_AUTO_PROBE: process.env.SPAR_TEST_DISABLE_AUTO_PROBE,
  SPAR_TEST_CLAUDE_RENEWAL_MS: process.env.SPAR_TEST_CLAUDE_RENEWAL_MS,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function makeHome(name) {
  const dir = path.join(tempRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  delete process.env.CLAUDE_CONFIG_DIR;
  return dir;
}

function keyFor(dir) {
  return crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 16);
}

function spawnWaiter(script, env) {
  return new Promise((resolveReady, rejectReady) => {
    const child = spawn(process.execPath, ['-e', script], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let ready = false;
    let finishResolve;
    let finishReject;
    const done = new Promise((res, rej) => {
      finishResolve = res;
      finishReject = rej;
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (!ready && out.includes('READY\n')) {
        ready = true;
        resolveReady({
          go() {
            child.stdin.write('GO\n');
            child.stdin.end();
          },
          done,
        });
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', (error) => {
      if (!ready) rejectReady(error);
      else finishReject(error);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        const error = new Error(`Child exited ${code}: ${err}`);
        if (!ready) rejectReady(error);
        else finishReject(error);
        return;
      }
      const lines = out.trim().split(/\r?\n/).filter((line) => line && line !== 'READY');
      try {
        finishResolve(JSON.parse(lines[lines.length - 1]));
      } catch (parseError) {
        finishReject(new Error(`Unexpected child output ${JSON.stringify(out)}: ${parseError.message}`));
      }
    });
  });
}

function testBasicsAndWords() {
  const home = makeHome('basics');
  assert.equal(renewing.said('Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh.'), true);
  assert.equal(renewing.said('ANOTHER CLAUDE CODE PROCESS IS REFRESHING IT'), true);
  assert.equal(renewing.said('something exited mid-refresh'), true);
  assert.equal(renewing.said('plain answer'), false);
  assert.equal(renewing.said(null), false);
  assert.equal(renewing.said(42), false);

  const primary = { id: 'claude' };
  const cedar = { id: 'claude-cedar', configDir: path.join(home, 'cedar-dir'), login: 'CLAUDE_CONFIG_DIR=/cedar claude auth login' };

  assert.equal(renewing.dirOf(primary), path.join(home, '.claude'));
  process.env.CLAUDE_CONFIG_DIR = path.join(home, 'env-dir');
  assert.equal(renewing.dirOf(primary), path.join(home, 'env-dir'));
  assert.equal(renewing.dirOf(cedar), cedar.configDir);
  delete process.env.CLAUDE_CONFIG_DIR;

  assert.equal(renewing.who(primary), 'Claude');
  assert.equal(renewing.who(cedar), 'claude-cedar');
  assert.equal(renewing.listText, 'renewing its sign-in, try again in about a minute');
  assert.equal(renewing.waitText(primary), 'Claude is renewing its sign-in. spar asks again in about a minute.');
  assert.equal(renewing.waitText(cedar), 'claude-cedar is renewing its sign-in. spar asks again in about a minute.');

  const f1 = renewing.failure({ begun: false, sure: true });
  assert.equal(f1.renewing, true);
  assert.equal(f1.again, true);
  assert.equal(f1.begun, false);
  assert.equal(f1.runFailure, 'sign_in_renewing');

  const f2 = renewing.failure({ begun: true, sure: true });
  assert.equal(f2.again, false);
  assert.equal(f2.begun, true);

  const f3 = renewing.failure({ begun: false, sure: false });
  assert.equal(f3.again, false);
  assert.equal(f3.begun, false);

  assert.deepEqual(renewing.allowance(), { used: false });

  const checkSecond = renewing.explain(renewing.failure({ begun: false, sure: true }), {
    agent: primary,
    model: 'claude-fable-5-2',
    second: true,
  });
  assert.equal(
    checkSecond.message,
    'Claude is still renewing its sign-in, so model claude-fable-5-2 was not checked. Try again in a few minutes. If it stays, close other Claude Code programs or sign in again: claude auth login.'
  );
  assert.equal(checkSecond.modelRefusal, checkSecond.message);

  const checkSecondCedar = renewing.explain(renewing.failure({ begun: false, sure: true }), {
    agent: cedar,
    model: 'claude-fable-5-2',
    second: true,
  });
  assert.equal(
    checkSecondCedar.message,
    'claude-cedar is still renewing its sign-in, so model claude-fable-5-2 was not checked. Try again in a few minutes. If it stays, close other Claude Code programs or sign in again: CLAUDE_CONFIG_DIR=/cedar claude auth login.'
  );

  const checkConnector = renewing.explain(renewing.failure({ begun: false, sure: true }), {
    agent: primary,
    model: 'claude-fable-5-2',
    connector: true,
    second: true,
  });
  assert.equal(
    checkConnector.message,
    'Claude is still renewing its sign-in, so model claude-fable-5-2 was not checked. Try again in a few minutes. If it stays, close other Claude Code programs or sign in again on that computer.'
  );
  assert.equal(checkConnector.modelRefusal, checkConnector.message);

  const turnSecondConnector = renewing.explain(renewing.failure({ begun: false, sure: true }), {
    agent: cedar,
    connector: true,
    second: true,
  });
  assert.equal(
    turnSecondConnector.message,
    'claude-cedar is still renewing its sign-in, so this turn did not start. Try again in a few minutes. If it stays, close other Claude Code programs or sign in again on that computer.'
  );
  assert.equal(turnSecondConnector.modelRefusal, undefined);

  const turnFirst = renewing.explain(renewing.failure({ begun: false, sure: false }), {
    agent: primary,
    second: false,
  });
  assert.equal(
    turnFirst.message,
    'Claude is renewing its sign-in, so this turn did not start. Try again in a few minutes.'
  );

  const turnBegun = renewing.explain(renewing.failure({ begun: true, sure: true }), {
    agent: primary,
    second: true,
  });
  assert.equal(turnBegun.message, "Claude's sign-in renewal interrupted this turn. spar did not ask again.");

  const checkBegun = renewing.explain(renewing.failure({ begun: true, sure: true }), {
    agent: cedar,
    model: 'claude-fable-5-2',
    second: false,
  });
  assert.equal(checkBegun.message, "claude-cedar's sign-in renewal interrupted this check. spar did not ask again.");
  assert.equal(checkBegun.modelRefusal, checkBegun.message);
}

async function testTwiceAndQueue() {
  const home = makeHome('twice');
  const agent = { id: 'claude', configDir: path.join(home, 'profile-a') };
  fs.mkdirSync(agent.configDir, { recursive: true });
  process.env.SPAR_TEST_DISABLE_AUTO_PROBE = '1';
  process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = '120';

  // Retry once and succeed, clearing the note.
  const allow1 = renewing.allowance();
  const saidMessages = [];
  let ticks = 0;
  let beforeCount = 0;
  let calls = 0;
  const answer = await renewing.twice(
    agent,
    {
      allowance: allow1,
      say: (text) => saidMessages.push(text),
      tick: () => { ticks++; },
      beforeAgain: async () => { beforeCount++; },
    },
    async () => {
      calls++;
      if (calls === 1) throw renewing.failure({ begun: false, sure: true });
      return 'clean answer';
    }
  );
  assert.equal(answer, 'clean answer');
  assert.equal(calls, 2);
  assert.equal(allow1.used, true);
  assert.equal(beforeCount, 1);
  assert.ok(ticks >= 1);
  assert.deepEqual(saidMessages, [renewing.waitText(agent)]);
  assert.deepEqual(renewing.state(agent), { renewing: false, waiting: false });

  // Spent allowance does not wait again and uses second-failure wording.
  let spentCalls = 0;
  const spentStart = Date.now();
  await assert.rejects(
    () => renewing.twice(agent, { allowance: allow1 }, async () => {
      spentCalls++;
      throw renewing.failure({ begun: false, sure: true });
    }),
    (error) => {
      assert.equal(error.runFailure, 'sign_in_renewing');
      assert.match(error.message, /still renewing its sign-in, so this turn did not start/);
      return true;
    }
  );
  assert.equal(spentCalls, 1);
  assert.equal(Date.now(), spentStart);
  assert.equal(renewing.state(agent).renewing, true);

  // Two failures report second-failure wording.
  let twoCalls = 0;
  await assert.rejects(
    () => renewing.twice(agent, { allowance: renewing.allowance(), model: 'claude-fable-5-2' }, async () => {
      twoCalls++;
      throw renewing.failure({ begun: false, sure: true });
    }),
    (error) => {
      assert.equal(error.runFailure, 'sign_in_renewing');
      assert.match(error.message, /still renewing its sign-in, so model claude-fable-5-2 was not checked/);
      assert.equal(error.modelRefusal, error.message);
      return true;
    }
  );
  assert.equal(twoCalls, 2);

  // Second call failing with another error throws that error as it is.
  const otherError = new Error('network dropped');
  let mixedCalls = 0;
  await assert.rejects(
    () => renewing.twice(agent, { allowance: renewing.allowance() }, async () => {
      mixedCalls++;
      if (mixedCalls === 1) throw renewing.failure({ begun: false, sure: true });
      throw otherError;
    }),
    (error) => error === otherError
  );
  assert.equal(mixedCalls, 2);

  // API key (subscription false) does not wait.
  let apiCalls = 0;
  await assert.rejects(
    () => renewing.twice(agent, { allowance: renewing.allowance(), subscription: false }, async () => {
      apiCalls++;
      throw renewing.failure({ begun: false, sure: true });
    }),
    (error) => {
      assert.equal(error.message, 'Claude is renewing its sign-in, so this turn did not start. Try again in a few minutes.');
      return true;
    }
  );
  assert.equal(apiCalls, 1);

  // Begun work does not wait.
  let begunCalls = 0;
  await assert.rejects(
    () => renewing.twice(agent, { allowance: renewing.allowance() }, async () => {
      begunCalls++;
      throw renewing.failure({ begun: true, sure: true });
    }),
    (error) => {
      assert.equal(error.message, "Claude's sign-in renewal interrupted this turn. spar did not ask again.");
      return true;
    }
  );
  assert.equal(begunCalls, 1);

  // Queue returns at once when nobody waits.
  const idleAgent = { id: 'claude-pine', configDir: path.join(home, 'profile-pine') };
  const idleStart = Date.now();
  let idleSaid = 0;
  await renewing.queue(idleAgent, { say: () => { idleSaid++; } });
  assert.equal(idleSaid, 0);
  assert.equal(Date.now(), idleStart);

  // Pruning drops entries older than a day when writing.
  const store = privateJson(home, 'claude-renewing');
  const oldKey = keyFor(path.join(home, 'old-profile'));
  const recentKey = keyFor(path.join(home, 'recent-profile'));
  const now = Date.now();
  store.update((data) => {
    data[oldKey] = { seen: now - 25 * 60 * 60 * 1000, next: now - 25 * 60 * 60 * 1000 };
    data[recentKey] = { seen: now - 60 * 60 * 1000 };
  });
  renewing.reserve(idleAgent);
  const afterPrune = store.read();
  assert.equal(afterPrune[oldKey], undefined);
  assert.ok(afterPrune[recentKey]);
}

async function testStopAndGuard_e() {
  const home = makeHome('stop-guard');
  const agent = { id: 'claude', configDir: path.join(home, 'profile') };
  fs.mkdirSync(agent.configDir, { recursive: true });
  process.env.SPAR_TEST_DISABLE_AUTO_PROBE = '1';
  process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = '3000';

  // Stop during wait ends well within 1 s, no second call.
  const ac = new AbortController();
  const stopReason = new Error('stopped by user');
  const timer = setTimeout(() => ac.abort(stopReason), 80);
  let calls = 0;
  let beforeCalled = false;
  const started = Date.now();
  await assert.rejects(
    () => renewing.twice(
      agent,
      {
        allowance: renewing.allowance(),
        signal: ac.signal,
        beforeAgain: () => { beforeCalled = true; },
      },
      async () => {
        calls++;
        throw renewing.failure({ begun: false, sure: true });
      }
    ),
    (error) => error === stopReason
  );
  clearTimeout(timer);
  assert.ok(Date.now() - started < 1000);
  assert.equal(calls, 1);
  assert.equal(beforeCalled, false);

  // Guard refuses after wait: no second call.
  process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = '80';
  const freshAgent = { id: 'claude', configDir: path.join(home, 'profile-guard') };
  const guardError = new Error('usage stopped');
  let guardCalls = 0;
  await assert.rejects(
    () => renewing.twice(
      freshAgent,
      {
        allowance: renewing.allowance(),
        beforeAgain: async () => { throw guardError; },
      },
      async () => {
        guardCalls++;
        throw renewing.failure({ begun: false, sure: true });
      }
    ),
    (error) => error === guardError
  );
  assert.equal(guardCalls, 1);

  // Signal aborted inside beforeAgain prevents second call.
  const ac2 = new AbortController();
  const abortAfterGuard = new Error('stopped at guard');
  const thirdAgent = { id: 'claude', configDir: path.join(home, 'profile-guard-abort') };
  let abortGuardCalls = 0;
  await assert.rejects(
    () => renewing.twice(
      thirdAgent,
      {
        allowance: renewing.allowance(),
        signal: ac2.signal,
        beforeAgain: async () => { ac2.abort(abortAfterGuard); },
      },
      async () => {
        abortGuardCalls++;
        throw renewing.failure({ begun: false, sure: true });
      }
    ),
    (error) => error === abortAfterGuard
  );
  assert.equal(abortGuardCalls, 1);
}

async function testTooLittleTime_f() {
  const home = makeHome('deadline');
  const agent = { id: 'claude', configDir: path.join(home, 'profile') };
  fs.mkdirSync(agent.configDir, { recursive: true });
  process.env.SPAR_TEST_DISABLE_AUTO_PROBE = '1';
  process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = '200';

  const allow = renewing.allowance();
  let calls = 0;
  let saidCount = 0;
  const started = Date.now();
  await assert.rejects(
    () => renewing.twice(
      agent,
      {
        allowance: allow,
        deadlineAt: Date.now() + 300,
        say: () => { saidCount++; },
      },
      async () => {
        calls++;
        throw renewing.failure({ begun: false, sure: true });
      }
    ),
    (error) => {
      assert.equal(error.message, 'Claude is renewing its sign-in, so this turn did not start. Try again in a few minutes.');
      return true;
    }
  );
  assert.equal(Date.now(), started);
  assert.equal(calls, 1);
  assert.equal(saidCount, 0);
  assert.equal(allow.used, false);
  assert.deepEqual(renewing.state(agent), { renewing: true, waiting: false });
}

async function testTwoProcesses_h() {
  const home = makeHome('two-procs');
  const modulePath = path.resolve(__dirname, '../../lib/claude-renewing.js');

  // Part 1: simultaneous reserve() with constant Math.random gives slots at least 3 s apart.
  const reserveProfile = path.join(home, 'profile-reserve');
  fs.mkdirSync(reserveProfile, { recursive: true });
  const envReserve = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    SPAR_TEST_DISABLE_AUTO_PROBE: '1',
    SPAR_TEST_CLAUDE_RENEWAL_MS: '200',
    SPAR_TEST_MODULE: modulePath,
    SPAR_TEST_PROFILE: reserveProfile,
  };
  const reserveScript = `
    'use strict';
    Math.random = () => 0.42;
    const renewing = require(process.env.SPAR_TEST_MODULE);
    const agent = { id: 'claude', configDir: process.env.SPAR_TEST_PROFILE };
    process.stdout.write('READY\\n');
    let started = false;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', () => {
      if (started) return;
      started = true;
      const second = renewing.reserve(agent);
      process.stdout.write(JSON.stringify({ second }) + '\\n');
      process.exit(0);
    });
  `;
  const [p1, p2] = await Promise.all([
    spawnWaiter(reserveScript, envReserve),
    spawnWaiter(reserveScript, envReserve),
  ]);
  p1.go();
  p2.go();
  const [r1, r2] = await Promise.all([p1.done, p2.done]);
  assert.equal(typeof r1.second, 'number');
  assert.equal(typeof r2.second, 'number');
  assert.ok(Math.abs(r1.second - r2.second) >= 3000, `Expected >= 3000 ms apart, got ${Math.abs(r1.second - r2.second)}`);

  // Part 2: two real processes calling twice() at once with constant Math.random wait at least ~3 s apart.
  const twiceProfile = path.join(home, 'profile-twice');
  fs.mkdirSync(twiceProfile, { recursive: true });
  const envTwice = {
    ...envReserve,
    SPAR_TEST_CLAUDE_RENEWAL_MS: '500',
    SPAR_TEST_PROFILE: twiceProfile,
  };
  const twiceScript = `
    'use strict';
    Math.random = () => 0.42;
    const renewing = require(process.env.SPAR_TEST_MODULE);
    const agent = { id: 'claude', configDir: process.env.SPAR_TEST_PROFILE };
    process.stdout.write('READY\\n');
    let started = false;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', async () => {
      if (started) return;
      started = true;
      let calls = 0;
      let at = 0;
      const res = await renewing.twice(agent, { allowance: renewing.allowance() }, async () => {
        calls++;
        if (calls === 1) throw renewing.failure({ begun: false, sure: true });
        at = Date.now();
        return 'ok';
      });
      process.stdout.write(JSON.stringify({ res, at }) + '\\n');
      process.exit(0);
    });
  `;
  const [t1, t2] = await Promise.all([
    spawnWaiter(twiceScript, envTwice),
    spawnWaiter(twiceScript, envTwice),
  ]);
  t1.go();
  t2.go();
  const [tr1, tr2] = await Promise.all([t1.done, t2.done]);
  assert.equal(tr1.res, 'ok');
  assert.equal(tr2.res, 'ok');
  assert.ok(Math.abs(tr1.at - tr2.at) >= 2900, `Expected retries ~3 s apart, got ${Math.abs(tr1.at - tr2.at)}`);
}

async function testStateAndUntouchedFiles_i() {
  const home = makeHome('state-i');
  const profile = path.join(home, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  const agent = { id: 'claude', configDir: profile };
  process.env.SPAR_TEST_DISABLE_AUTO_PROBE = '1';
  const credsFile = path.join(profile, '.credentials.json');
  const credsContent = '{"token":"made-up-secret"}\n';
  fs.writeFileSync(credsFile, credsContent, 'utf8');
  const oldTime = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(credsFile, oldTime, oldTime);
  const credsMtimeBefore = fs.lstatSync(credsFile).mtimeMs;

  // Clean state.
  assert.deepEqual(renewing.state(agent), { renewing: false, waiting: false });

  // After a failure without any lock.
  await assert.rejects(() => renewing.twice(agent, { allowance: renewing.allowance() }, async () => {
    throw renewing.failure({ begun: false, sure: false });
  }));
  assert.deepEqual(renewing.state(agent), { renewing: true, waiting: false });

  // After a good call.
  const ok = await renewing.twice(agent, { allowance: renewing.allowance() }, async () => 'good');
  assert.equal(ok, 'good');
  assert.deepEqual(renewing.state(agent), { renewing: false, waiting: false });

  // Fresh lock folder.
  const lockDir = path.join(profile, '.oauth_refresh.lock');
  fs.mkdirSync(lockDir);
  const ownerFile = path.join(lockDir, 'owner');
  fs.writeFileSync(ownerFile, 'made-up-owner\n', 'utf8');
  const lockMtimeFresh = fs.lstatSync(lockDir).mtimeMs;
  assert.deepEqual(renewing.state(agent), { renewing: true, waiting: false });
  assert.equal(fs.lstatSync(lockDir).mtimeMs, lockMtimeFresh);
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), 'made-up-owner\n');

  // Lock 61 s old.
  const stale = new Date(Date.now() - 61 * 1000);
  fs.utimesSync(lockDir, stale, stale);
  const lockMtimeStale = fs.lstatSync(lockDir).mtimeMs;
  assert.deepEqual(renewing.state(agent), { renewing: false, waiting: false });
  assert.equal(fs.lstatSync(lockDir).mtimeMs, lockMtimeStale);

  // While somebody waits, state reports waiting true, and queue waits too.
  // The queue aborts on announcement, so a full renewal window costs no time.
  process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = '65000';
  renewing.reserve(agent);
  assert.equal(renewing.state(agent).waiting, true);
  const queueAc = new AbortController();
  const queueReason = new Error('queue stopped');
  let queueSaid = '';
  await assert.rejects(
    () => renewing.queue(agent, {
      signal: queueAc.signal,
      say: (text) => {
        queueSaid = text;
        queueAc.abort(queueReason);
      },
    }),
    (error) => error === queueReason
  );
  assert.equal(queueSaid, renewing.waitText(agent));

  // Lock folder, owner file, and credentials are untouched (point 8).
  assert.equal(fs.lstatSync(lockDir).isDirectory(), true);
  assert.equal(fs.lstatSync(lockDir).mtimeMs, lockMtimeStale);
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), 'made-up-owner\n');
  assert.equal(fs.readFileSync(credsFile, 'utf8'), credsContent);
  assert.equal(fs.lstatSync(credsFile).mtimeMs, credsMtimeBefore);

  // A regular file named .oauth_refresh.lock does not count as a lock folder.
  fs.rmSync(lockDir, { recursive: true, force: true });
  fs.writeFileSync(lockDir, 'not a folder\n', 'utf8');
  await renewing.twice(agent, { allowance: renewing.allowance() }, async () => 'clear');
  // A good call removes what was seen. A second already given to a waiter stays.
  assert.deepEqual(renewing.state(agent), { renewing: false, waiting: true });

  // state() never throws and never writes when the note is damaged.
  const badHome = makeHome('state-bad');
  const sparDir = path.join(badHome, '.spar');
  fs.mkdirSync(sparDir, { recursive: true });
  const badNote = path.join(sparDir, 'claude-renewing.json');
  fs.writeFileSync(badNote, '{not valid json', 'utf8');
  const badAgent = { id: 'claude', configDir: path.join(badHome, 'profile') };
  assert.deepEqual(renewing.state(badAgent), { renewing: false, waiting: false });
  assert.equal(fs.readFileSync(badNote, 'utf8'), '{not valid json');
  await renewing.queue(badAgent, { say: () => { throw new Error('should not wait'); } });
}

async function testWithFakeClock() {
  const realDateNow = Date.now;
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const realRandom = Math.random;

  let clock = realDateNow();
  const delays = [];
  Date.now = () => clock;
  global.setTimeout = (fn, ms = 0, ...args) => {
    delays.push(ms);
    let cancelled = false;
    const handle = { cancel() { cancelled = true; } };
    setImmediate(() => {
      if (cancelled) return;
      clock += ms;
      fn(...args);
    });
    return handle;
  };
  global.clearTimeout = (handle) => {
    if (handle && typeof handle.cancel === 'function') handle.cancel();
  };

  try {
    await testTwiceAndQueue();
    await testStopAndGuard_e();
    await testTooLittleTime_f();
    delays.length = 0;

    const home = makeHome('fake-clock');
    const profile = path.join(home, 'profile');
    fs.mkdirSync(profile, { recursive: true });
    const agent = { id: 'claude', configDir: profile };

    // Test variable must be ignored unless SPAR_TEST_DISABLE_AUTO_PROBE is '1'.
    delete process.env.SPAR_TEST_DISABLE_AUTO_PROBE;
    process.env.SPAR_TEST_CLAUDE_RENEWAL_MS = '100';

    // 65 s real wait and 5 s look intervals.
    const start1 = clock;
    let calls1 = 0;
    let secondCallAt = 0;
    let ticks1 = 0;
    const res1 = await renewing.twice(
      agent,
      { allowance: renewing.allowance(), tick: () => { ticks1++; } },
      async () => {
        calls1++;
        if (calls1 === 1) throw renewing.failure({ begun: false, sure: true });
        secondCallAt = Date.now();
        return 'ok';
      }
    );
    assert.equal(res1, 'ok');
    assert.equal(secondCallAt - start1, 65000);
    assert.ok(ticks1 >= 12);
    assert.ok(delays.every((ms) => ms <= 5000));

    // 60 s deadline rule: 59.999 s left does not wait; 60.000 s left waits.
    const start2 = clock;
    let tightCalls = 0;
    await assert.rejects(
      () => renewing.twice(
        agent,
        { allowance: renewing.allowance(), deadlineAt: start2 + 65000 + 59999 },
        async () => {
          tightCalls++;
          throw renewing.failure({ begun: false, sure: true });
        }
      ),
      (error) => {
        assert.equal(error.message, 'Claude is renewing its sign-in, so this turn did not start. Try again in a few minutes.');
        return true;
      }
    );
    assert.equal(tightCalls, 1);
    assert.equal(clock, start2);

    let enoughCalls = 0;
    const resEnough = await renewing.twice(
      agent,
      { allowance: renewing.allowance(), deadlineAt: start2 + 65000 + 60000 },
      async () => {
        enoughCalls++;
        if (enoughCalls === 1) throw renewing.failure({ begun: false, sure: true });
        return 'made it';
      }
    );
    assert.equal(resEnough, 'made it');
    assert.equal(enoughCalls, 2);
    assert.equal(clock, start2 + 65000);

    // 125 s cap: next + 3 s == now + 125 s succeeds; next + 3 s == now + 125.001 s returns null and writes nothing.
    const store = privateJson(home, 'claude-renewing');
    const key = keyFor(profile);
    store.update((data) => {
      data[key] = { seen: clock, next: clock + 122000 };
    });
    assert.equal(renewing.reserve(agent), clock + 125000);
    assert.equal(store.read()[key].next, clock + 125000);

    store.update((data) => {
      data[key] = { seen: clock - 1000, next: clock + 122001 };
    });
    assert.equal(renewing.reserve(agent), null);
    assert.deepEqual(store.read()[key], { seen: clock - 1000, next: clock + 122001 });

    // twice() at the 125 s cap does not wait, updates seen, and leaves next untouched.
    const capStart = clock;
    await assert.rejects(
      () => renewing.twice(agent, { allowance: renewing.allowance() }, async () => {
        throw renewing.failure({ begun: false, sure: true });
      }),
      (error) => {
        assert.equal(error.message, 'Claude is renewing its sign-in, so this turn did not start. Try again in a few minutes.');
        return true;
      }
    );
    assert.equal(clock, capStart);
    assert.deepEqual(store.read()[key], { seen: capStart, next: capStart + 122001 });

    // 5-minute seen window in state().
    clock = capStart + 299999;
    assert.equal(renewing.state(agent).renewing, true);
    clock = capStart + 300000;
    assert.equal(renewing.state(agent).renewing, false);

    // Fallback when note fails: now + 65000 + Math.random() * 20000.
    const brokenHome = makeHome('fake-clock-broken');
    const brokenSpar = path.join(brokenHome, '.spar');
    fs.mkdirSync(brokenSpar, { recursive: true });
    fs.mkdirSync(path.join(brokenSpar, 'claude-renewing.json'));
    Math.random = () => 0.5;
    assert.equal(renewing.reserve(agent), clock + 75000);
  } finally {
    Date.now = realDateNow;
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    Math.random = realRandom;
  }
}

async function main() {
  try {
    testBasicsAndWords();
    await testTwoProcesses_h();
    await testStateAndUntouchedFiles_i();
    await testWithFakeClock();
    console.log('claude-renewing: ok');
  } finally {
    restoreEnv();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
