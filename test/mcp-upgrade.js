'use strict';

// spar mcp and a new version that has its data to upgrade, hangs or fails. The install is a copy of this
// spar; gate files hold a made-up upgrade, so no check depends on how fast the computer is.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, addAccount, schemaVersion, restarting } = require('../lib/hub/store');

const source = path.join(__dirname, '..');
const sqliteArgs = process.execArgv.filter(arg => arg === '--experimental-sqlite');
const upgradingText = 'spar is upgrading your history, try again in a minute.';

// Code for the made-up install: stops this process until the file exists.
const gate = name => `{ const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (!require('node:fs').existsSync(process.env.FIXTURE_GATE + '.${name}')) Atomics.wait(sleeper, 0, 0, 20); }`;

const fixtureTools = `'use strict';
const fs = require('node:fs');
const schema = { type: 'object', properties: {}, required: [], additionalProperties: false };
module.exports = (tools, stops) => {
  tools.set('spar_fixture_pid', { description: 'Worker pid.', inputSchema: schema, run: () => ({ pid: process.pid }) });
  // A tool that writes: each run adds a line, then waits, so that it is under way while things change.
  tools.set('spar_fixture_write', { description: 'Write once.', inputSchema: schema, run: () => {
    fs.appendFileSync(process.env.FIXTURE_GATE + '.written', process.pid + '\\n');
    ${gate('write')}
    return { pid: process.pid };
  } });
  tools.set('spar_fixture_hold', { description: 'Hold a run.', inputSchema: schema, run: () => {
    const stop = () => { clearInterval(timer); stops.delete(stop); };
    const timer = setInterval(() => { if (fs.existsSync(process.env.FIXTURE_GATE + '.release')) stop(); }, 20);
    stops.add(stop);
    return { pid: process.pid };
  } });
};
`;

function makeInstall() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-mcp-upgrade-'));
  const install = path.join(root, 'spar install');
  fs.mkdirSync(install);
  for (const name of ['package.json', 'bin', 'lib']) {
    fs.cpSync(path.join(source, name), path.join(install, name), { recursive: true });
  }
  let bump = 0;
  const edit = (name, change) => {
    const file = path.join(install, ...name.split('/'));
    const before = fs.readFileSync(file, 'utf8');
    const after = change(before);
    assert.notEqual(after, before, 'the made-up update changed nothing in ' + name);
    fs.writeFileSync(file, after);
    const future = new Date(Date.now() + 60_000 * ++bump);
    fs.utimesSync(file, future, future);
  };
  const hook = fs.readFileSync(path.join(install, 'lib', 'hub', 'mcp.js'), 'utf8').split('\n')
    .find(line => line.includes('available.set(imageToolName, imageTool('))?.trim();
  assert.ok(hook);
  fs.writeFileSync(path.join(install, 'lib', 'hub', 'fixture-tools.js'), fixtureTools);
  edit('lib/hub/mcp.js', before => "const fixtureTools = require('./fixture-tools');\n" +
    before.replace(hook, hook + ' fixtureTools(available, stops);'));
  return { root, install, edit };
}

// One more step for the data, held at the gate "migrate" (and then failing, if failure says so).
// The empty hub the front makes to list the tools is left out: a real new hub has no step to run.
function nextSchema(edit, { failure = '', hold = `if (!dir.includes('spar-mcp-list-')) ${gate('migrate')}` } = {}) {
  edit('lib/hub/store.js', before => {
    const bumped = before.replace(`schemaVersion = ${schemaVersion}`, `schemaVersion = ${schemaVersion + 1}`);
    assert.notEqual(bumped, before, 'the schema version was not found');
    const stepped = bumped.replace(/^ *migrate\(db, from\);\r?$/m, line => `${line}
          if (from === ${schemaVersion}) {
            ${hold}
            ${failure}
            db.prepare('INSERT INTO migrations VALUES (${schemaVersion + 1}, ?)').run(now());
          }`);
    assert.notEqual(stepped, bumped, 'the migration step was not put in');
    return stepped;
  });
}

// Code at the start of the server, so that it runs in every worker started from here on.
const atStart = (edit, code) => edit('lib/hub/mcp.js', before => {
  const marker = /^async function runMcp\(.*$/m;
  assert.match(before, marker);
  return before.replace(marker, line => `${line}\n  ${code}`);
});

async function withMcp({ env: extra = {}, prepare } = {}, work) {
  const made = makeInstall();
  const { root, install } = made;
  const hub = path.join(root, 'hub');
  const db = openHub(hub);
  addAccount(db, 'test', 'Caller');
  db.close();
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: hub, FIXTURE_GATE: path.join(root, 'gate'),
    FIXTURE_CLOCK: path.join(root, 'clock'), FIXTURE_PIDS: path.join(root, 'pids'), SPAR_MCP_CHECK_MS: '0', SPAR_MCP_START_MS: '3000', ...extra
  };
  delete env.SPAR_MCP_NO_RELOAD;
  delete env.SPAR_MCP_WORKER;
  const open = name => fs.writeFileSync(env.FIXTURE_GATE + '.' + name, '');
  const read = name => { try { return fs.readFileSync(env.FIXTURE_GATE + '.' + name, 'utf8'); } catch { return ''; } };
  prepare?.({ ...made, hub });
  const children = [];
  const connect = () => {
    const child = spawn(process.execPath, [...sqliteArgs, '--require', require.resolve('./fakes/clock'),
      path.join(install, 'bin', 'spar.js'), 'mcp', '--as', 'Caller'], { env });
    children.push(child);
    const session = { child, received: [], stderr: '', sent: 0 };
    session.exited = new Promise(resolve => child.once('close', resolve));
    child.stderr.setEncoding('utf8').on('data', text => { session.stderr += text; });
    let partial = '';
    child.stdout.setEncoding('utf8').on('data', text => {
      const lines = (partial + text).split('\n');
      partial = lines.pop();
      for (const line of lines) session.received.push(JSON.parse(line));
    });
    session.send = (method, params = {}, id = ++session.sent) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params }) + '\n');
      return id;
    };
    session.reply = async (id, within = 15_000) => {
      for (const end = Date.now() + within; Date.now() < end; await delay(10)) {
        const found = session.received.find(message => message.id === id && !message.method);
        if (found) return found;
      }
      throw new Error(`no reply ${id} in ${within} ms. stderr: ${session.stderr}`);
    };
    session.request = (method, params) => session.reply(session.send(method, params));
    session.tool = name => session.send('tools/call', { name, arguments: {} });
    session.text = async id => {
      const answer = await session.reply(id);
      return answer.error ? answer.error.message : answer.result.content[0].text;
    };
    session.pid = async () => JSON.parse(await session.text(session.tool('spar_fixture_pid'))).pid;
    session.hello = async within => {
      const id = session.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'upgrade-test', version: '1' } });
      const answer = await session.reply(id, within);
      session.send('notifications/initialized', {}, null);
      return answer;
    };
    session.changes = () => session.received.filter(message => message.method === 'notifications/tools/list_changed').length;
    // Every request has one answer, and no answer was made twice.
    session.answeredOnce = () => assert.deepEqual(
      session.received.filter(message => !message.method).map(message => message.id).toSorted((a, b) => a - b),
      Array.from({ length: session.sent }, (_, i) => i + 1));
    // Calls until another worker than old answers.
    session.until = async old => {
      let pid = old;
      for (let i = 0; i < 100 && pid === old; i++) {
        const text = await session.text(session.tool('spar_fixture_pid'));
        try { pid = JSON.parse(text).pid; } catch { /* an error text while it changes */ }
        if (pid === old) await delay(100);
      }
      assert.notEqual(pid, old, 'the new worker never took over: ' + session.stderr);
      return pid;
    };
    session.close = async () => {
      child.stdin.end();
      assert.equal(await session.exited, 0, session.stderr);
    };
    return session;
  };
  const advance = ms => fs.writeFileSync(env.FIXTURE_CLOCK, String((Number(fs.existsSync(env.FIXTURE_CLOCK) &&
    fs.readFileSync(env.FIXTURE_CLOCK, 'utf8')) || 0) + ms));
  const version = () => {
    const check = new (require('node:sqlite').DatabaseSync)(path.join(hub, 'spar.db'), { readOnly: true });
    try { return check.prepare('SELECT max(version) AS v FROM migrations').get().v; }
    finally { check.close(); }
  };
  try {
    await work({ ...made, hub, connect, open, read, advance, version });
  } finally {
    for (const name of ['migrate', 'ready', 'write', 'release', 'pass']) open(name);
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.stdin.end();
      const kill = setTimeout(() => child.kill('SIGKILL'), 8000);
      await exited;
      clearTimeout(kill);
      // A worker left behind by a failed check can still hold these.
      child.stdout.destroy();
      child.stderr.destroy();
    }
    // The folder goes only when every process of the case has ended: on Windows one that is still ending
    // holds its files. One that does not end by itself is one of this case's own, and is stopped.
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const running = () => (fs.existsSync(env.FIXTURE_PIDS) ? fs.readFileSync(env.FIXTURE_PIDS, 'utf8') : '')
      .split('\n').filter(Boolean).map(Number).filter(alive);
    for (let i = 0; i < 500 && running().length; i++) await delay(20);
    for (const pid of running()) { try { process.kill(pid, 'SIGKILL'); } catch { /* it just ended */ } }
    for (let i = 0; i < 500 && running().length; i++) await delay(20);
    assert.deepEqual(running(), [], 'processes of this case have not ended');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const count = (text, pattern) => text.match(pattern)?.length ?? 0;

async function upgradeWhileOldServes(ok) {
  await withMcp({}, async ({ connect, open, edit, version }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    nextSchema(edit);
    // The new version is ready only when the test says so, so the time after the upgrade is seen too.
    edit('lib/hub/mcp.js', before => before.replace(/^ *if \(front\) \{\r?$/m, line => `    ${gate('ready')}\n${line}`));
    await session.pid();
    const ids = [session.tool('spar_fixture_pid'), session.send('tools/list'), session.send('ping'),
      session.tool('spar_fixture_pid')];
    for (const id of ids) await session.reply(id, 10_000);
    assert.equal(JSON.parse(await session.text(ids[0])).pid, old);
    assert.equal(JSON.parse(await session.text(ids[3])).pid, old);
    assert.deepEqual(session.received.filter(message => ids.includes(message.id)).map(message => message.id), ids);
    // Longer than the start limit: an upgrade under way is not cut short.
    await delay(4000);
    assert.equal(JSON.parse(await session.text(session.tool('spar_fixture_pid'))).pid, old);
    open('migrate');
    for (let i = 0; i < 100 && version() === schemaVersion; i++) await delay(50);
    assert.equal(version(), schemaVersion + 1);
    // The old version cannot read the new data: it says so, and is never silent.
    assert.equal(await session.text(session.send('tools/list')), restarting);
    open('ready');
    await session.until(old);
    assert.equal(session.changes(), 1);
    assert.doesNotMatch(session.stderr, /did not start|still updating/);
    session.answeredOnce();
    await session.close();
  });
  ok('spar mcp lets a new version upgrade the data while the old worker answers each request once, in order');
}

async function writeAtTheSwitch(ok) {
  await withMcp({}, async ({ connect, open, read, edit, hub }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    const db = openHub(hub);
    db.exec('DROP TABLE saved_by; DROP TABLE saved_by_notice');
    // The new version has a one-time pass to run. The old worker's data stays readable and writable.
    edit('lib/hub/quarantine.js', before => before.replace(/if \(done\(\)\) return;\r?\n\s*upgrading\(\);/,
      found => `${found}\n    ${gate('pass')}`));
    edit('lib/hub/mcp.js', before => before.replace(/^ *if \(front\) \{\r?$/m,
      line => `    require('node:fs').writeFileSync(process.env.FIXTURE_GATE + '.loaded', '');\n${line}`));
    db.close();
    await session.pid();
    const writing = session.tool('spar_fixture_write');
    for (let i = 0; i < 300 && !read('written'); i++) await delay(20);
    assert.equal(read('written'), old + '\n', 'the old worker did not take the write');
    open('pass');
    for (let i = 0; i < 300 && !fs.existsSync(path.join(hub, '..', 'gate.loaded')); i++) await delay(20);
    await delay(500);
    // The new worker is ready while the write is under way: the old one still takes what comes.
    const after = session.tool('spar_fixture_pid');
    await delay(300);
    assert.equal(session.received.some(message => message.id === writing), false);
    open('write');
    assert.equal(JSON.parse(await session.text(writing)).pid, old);
    assert.equal(JSON.parse(await session.text(after)).pid, old);
    await session.until(old);
    assert.equal(read('written'), old + '\n', 'a write ran twice');
    assert.equal(session.changes(), 1);
    session.answeredOnce();
    await session.close();
  });
  ok('a write under way when the new worker is ready runs once, and the switch waits for its answer');
}

async function runBegunDuringUpgrade(ok) {
  await withMcp({}, async ({ connect, open, edit, hub }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    const db = openHub(hub);
    db.exec('DROP TABLE saved_by; DROP TABLE saved_by_notice');
    edit('lib/hub/quarantine.js', before => before.replace(/if \(done\(\)\) return;\r?\n\s*upgrading\(\);/,
      found => `${found}\n    ${gate('pass')}`));
    db.close();
    await session.pid();
    await session.reply(session.tool('spar_fixture_hold'));
    open('pass');
    await delay(1500);
    for (let i = 0; i < 3; i++) assert.equal(await session.pid(), old, 'a worker with a run was swapped');
    open('release');
    await session.until(old);
    session.answeredOnce();
    await session.close();
  });
  ok('a run begun while the new version upgrades keeps the old worker until it ends');
}

async function hangIsStoppedAndTriedAgain(ok) {
  await withMcp({ env: { SPAR_MCP_START_MS: '1500' } }, async ({ connect, read, edit, advance }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    atStart(edit, `require('node:fs').appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);`);
    await session.pid();
    const began = Date.now();
    assert.equal(await session.pid(), old);
    assert.ok(Date.now() - began < 10_000, 'a hang got more than the start limit');
    assert.match(session.stderr, /did not start, so the running one stays in use\. It is tried again/);
    assert.equal(await session.pid(), old);
    assert.equal(read('launches'), '1', 'tried again before the pause was over');
    advance(31_000);
    assert.equal(await session.pid(), old);
    assert.equal(read('launches'), '11', 'not tried again');
    assert.equal(count(session.stderr, /did not start/g), 1, session.stderr);
    session.answeredOnce();
    await session.close();
  });
  ok('spar mcp stops a new version that hangs after the start limit and tries it again');
}

async function failureIsBoundedAndSaidOnce(ok) {
  await withMcp({}, async ({ connect, read, edit, advance, root }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    const secret = 'sk-ant-made-up-' + 'Ab3'.repeat(20);
    atStart(edit, `require('node:fs').appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');
      throw new Error('made-up failure with ' + ${JSON.stringify(secret)} + ' in ' + require('node:os').homedir() + '/notes');`);
    for (let second = 0; second < 3600; second += 30) {
      advance(30_000);
      assert.equal(await session.pid(), old);
    }
    const tries = read('launches').length;
    assert.ok(tries >= 5 && tries <= 10, String(tries));
    assert.equal(count(session.stderr, /did not start/g), 1, session.stderr);
    assert.equal(count(session.stderr, /made-up failure/g), 1, session.stderr);
    assert.doesNotMatch(session.stderr, /Ab3Ab3/);
    assert.ok(!session.stderr.includes(root), session.stderr);
    assert.match(session.stderr, /made-up failure with .* in ~\/notes/);
    session.answeredOnce();
    await session.close();
  });
  ok('a new version that keeps failing is tried at growing pauses and said once, in one redacted line');
}

async function upgradePastTheLimit(ok) {
  await withMcp({ env: { SPAR_MCP_UPGRADE_MS: '1500' } }, async ({ connect, edit, advance, version }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    nextSchema(edit);
    atStart(edit, "require('node:fs').appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');");
    await session.pid();
    assert.equal(await session.pid(), old);
    await delay(2500);
    for (let i = 0; i < 5; i++) {
      advance(3600_000);
      assert.equal(await session.pid(), old);
    }
    assert.equal(count(session.stderr, /still updating its data.*not tried again/g), 1, session.stderr);
    assert.equal(version(), schemaVersion);
    session.answeredOnce();
    await session.close();
  });
  ok('spar mcp stops an upgrade past the upper limit once and does not repeat it');
}

// The old worker ends while the new one is upgrading, and the upgrade then runs past its limit.
async function oldWorkerGoneAndPastTheLimit(ok) {
  await withMcp({ env: { SPAR_MCP_UPGRADE_MS: '2500' } }, async ({ connect, read, edit }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    nextSchema(edit);
    atStart(edit, "require('node:fs').appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');");
    await session.pid();
    assert.equal(await session.pid(), old);
    process.kill(old, 'SIGKILL');
    await delay(300);
    assert.equal(await session.text(session.tool('spar_fixture_pid')), upgradingText);
    await delay(3500);
    assert.match(await session.text(session.tool('spar_fixture_pid')), /Restart the app/);
    assert.match(session.stderr, /still updating its data/);
    await delay(500);
    assert.equal(read('launches'), '1', 'the upgrade was started and cut short again');
    session.answeredOnce();
    await session.close();
  });
  ok('an upgrade stopped at the limit is not started again when the old worker is gone too');
}

// The crash restart fails while newer files land: no worker is left, and every request still gets an answer.
async function restartFailsAsFilesChange(ok) {
  await withMcp({}, async ({ connect, edit }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    atStart(edit, `{ const fs = require('node:fs');
      const once = process.env.FIXTURE_GATE + '.once';
      if (!fs.existsSync(once)) {
        fs.writeFileSync(once, '');
        fs.appendFileSync(require('node:path').join(__dirname, 'lines.js'), '// changed meanwhile\\n');
        throw new Error('made-up failure');
      } }`);
    process.kill(old, 'SIGKILL');
    await delay(1500);
    let pid;
    for (let i = 0; i < 10 && !pid; i++) {
      const id = session.tool('spar_fixture_pid');
      const answer = await session.reply(id, 8000);
      if (answer.error) assert.match(answer.error.message, /Restart the app/);
      else pid = JSON.parse(answer.result.content[0].text).pid;
    }
    assert.ok(pid && pid !== old, 'the newer files were not taken: ' + session.stderr);
    session.answeredOnce();
    await session.close();
  });
  ok('a crash restart that fails as newer files land leaves no request without an answer');
}

// Requests sent along with initialize, while the first start upgrades.
async function requestsWithInitialize(ok) {
  await withMcp({ prepare: ({ edit }) => nextSchema(edit) }, async ({ connect, open }) => {
    const session = connect();
    const early = session.send('ping');
    const first = session.send('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const ids = [early, first, session.send('ping'), session.send('tools/list'), session.tool('spar_fixture_pid'),
      session.send('ping')];
    for (const id of ids) await session.reply(id, 9000);
    assert.ok((await session.reply(first)).result);
    assert.equal((await session.reply(ids[4])).result.content[0].text, upgradingText);
    open('migrate');
    let text = upgradingText;
    for (let i = 0; i < 100 && text === upgradingText; i++) {
      await delay(100);
      text = await session.text(session.tool('spar_fixture_pid'));
    }
    assert.ok(JSON.parse(text).pid, text);
    await delay(500);
    session.answeredOnce();
    // A later request may carry the id initialize had.
    const before = session.received.length;
    session.send('ping', {}, first);
    for (let i = 0; i < 300 && !session.received.slice(before).some(message => message.id === first); i++) await delay(20);
    assert.ok(session.received.slice(before).some(message => message.id === first), 'the answer was swallowed');
    await session.close();
  });
  ok('every request sent along with initialize gets exactly one answer during a first upgrade');
}

// The client starts spar mcp right after an update: there is no old worker to answer.
async function firstStartUpgrade(ok) {
  await withMcp({ prepare: ({ edit }) => nextSchema(edit) }, async ({ connect, open, version }) => {
    const session = connect();
    const began = Date.now();
    const hello = await session.hello(8000);
    assert.ok(Date.now() - began < 8000);
    assert.equal(hello.result.serverInfo.name, 'spar');
    assert.equal(hello.result.capabilities.tools.listChanged, true);
    const listed = (await session.request('tools/list')).result.tools.map(tool => tool.name);
    for (const name of ['spar_list_projects', 'spar_search_history', 'spar_run', 'spar_fixture_pid']) {
      assert.ok(listed.includes(name), name);
    }
    assert.deepEqual((await session.request('ping')).result, {});
    const busy = await session.request('tools/call', { name: 'spar_fixture_pid', arguments: {} });
    assert.equal(busy.result.isError, true);
    assert.equal(busy.result.content[0].text, upgradingText);
    // A second app starts meanwhile. Its worker waits for the first one's upgrade.
    const second = connect();
    await second.hello(8000);
    assert.equal(await second.text(second.tool('spar_fixture_pid')), upgradingText);
    // Longer than the start limit, and longer than a second worker used to wait for the first.
    await delay(6000);
    assert.equal(await session.text(session.tool('spar_fixture_pid')), upgradingText);
    assert.equal(await second.text(second.tool('spar_fixture_pid')), upgradingText);
    open('migrate');
    for (const each of [session, second]) {
      for (let i = 0; i < 200 && version() === schemaVersion; i++) await delay(50);
      let text = upgradingText;
      for (let i = 0; i < 100 && text === upgradingText; i++) {
        await delay(100);
        text = await each.text(each.tool('spar_fixture_pid'));
      }
      assert.ok(JSON.parse(text).pid, text);
      assert.equal(each.changes(), 1);
      // What the front listed by itself is what the server lists.
      assert.deepEqual((await each.request('tools/list')).result.tools.map(tool => tool.name), listed);
      assert.doesNotMatch(each.stderr, /did not start/);
      each.answeredOnce();
      await each.close();
    }
    assert.equal(version(), schemaVersion + 1);
  });
  ok('spar mcp answers initialize and tools/list at once while the first start upgrades, also in a second app');
}

async function firstStartHang(ok) {
  const prepare = ({ edit }) => atStart(edit, `const launches = process.env.FIXTURE_GATE + '.launches';
      const fs = require('node:fs');
      if (!process.env.SPAR_HUB_DIR.includes('spar-mcp-list-')) {
        fs.appendFileSync(launches, '1');
        if (fs.readFileSync(launches, 'utf8') === '1') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
      }`);
  await withMcp({ env: { SPAR_MCP_START_MS: '1500' }, prepare }, async ({ connect, read, advance }) => {
    const session = connect();
    await session.hello(10_000);
    assert.match(await session.text(session.tool('spar_fixture_pid')), /Restart the app|did not start/);
    assert.match(session.stderr, /did not start/);
    advance(31_000);
    let text = '';
    for (let i = 0; i < 100 && !text.startsWith('{'); i++) {
      text = await session.text(session.tool('spar_fixture_pid'));
      await delay(100);
    }
    assert.ok(JSON.parse(text).pid);
    assert.equal(read('launches'), '11');
    session.answeredOnce();
    await session.close();
  });
  ok('a first start that hangs is stopped after the start limit, answered for, and tried again');
}

const cases = {
  upgradeWhileOldServes, writeAtTheSwitch, runBegunDuringUpgrade, hangIsStoppedAndTriedAgain,
  failureIsBoundedAndSaidOnce, upgradePastTheLimit, oldWorkerGoneAndPastTheLimit,
  firstStartUpgrade, firstStartHang, restartFailsAsFilesChange, requestsWithInitialize
};
module.exports = async function testMcpUpgrade(ok = console.log) {
  for (const run of Object.values(cases)) await run(ok);
};
module.exports.cases = cases;
