'use strict';

// spar mcp and a new version that has its data to upgrade, hangs or fails, and the runs the old one owns
// meanwhile. The install is a copy of this spar; gate files hold a made-up upgrade, so no check depends on how fast the computer is.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, addAccount, addProject, schemaVersion, restarting, updating } = require('../lib/hub/store');
const { startDeadline } = require('../lib/hub/front-common');
const { openWhenFree } = require('../lib/hub/mcp');

const source = path.join(__dirname, '..');
const sqliteArgs = process.execArgv.filter(arg => arg === '--experimental-sqlite');
const upgradingText = 'spar is upgrading your history, try again in a minute.';

// Code for the made-up install: stops this process until the file exists.
const gate = name => `{ const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (!require('node:fs').existsSync(process.env.FIXTURE_GATE + '.${name}')) Atomics.wait(sleeper, 0, 0, 20); }`;

// A file of the made-up install that nothing reads before the fixture tool below does.
const lateFile = text => `module.exports = '${text}'; if (require.main === module) console.log(module.exports);\n`;

const fixtureTools = `'use strict';
const fs = require('node:fs');
const schema = { type: 'object', properties: {}, required: [], additionalProperties: false };
module.exports = (tools, stops) => {
  tools.set('spar_fixture_exit', { description: 'End, output held open.', inputSchema: schema, run: () => {
    const holder = require('node:child_process').spawn(process.execPath, ['-e',
      'const fs = require("node:fs"); setInterval(() => { if (fs.existsSync(process.env.FIXTURE_GATE + ".release")) process.exit(0); }, 20);'],
    { stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true });
    fs.appendFileSync(process.env.FIXTURE_PIDS, holder.pid + '\\n');
    holder.unref();
    setTimeout(() => process.exit(3), 100);
    return { pid: process.pid };
  } });
  tools.set('spar_fixture_pid', { description: 'Worker pid.', inputSchema: schema, run: () => ({ pid: process.pid }) });
  // A file loaded only now, and a process started only now by its path.
  tools.set('spar_fixture_late', { description: 'Load late.', inputSchema: schema, run: () => ({
    loaded: require('./fixture-late'),
    child: require('node:child_process').spawnSync(process.execPath, [require('node:path').join(__dirname, 'fixture-late.js')],
      { encoding: 'utf8', windowsHide: true }).stdout.trim()
  }) });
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
  fs.writeFileSync(path.join(install, 'lib', 'hub', 'fixture-late.js'), lateFile('first'));
  edit('lib/hub/mcp.js', before => "const fixtureTools = require('./fixture-tools');\n" +
    before.replace(hook, hook + ' fixtureTools(available, stops);'));
  return { root, install, edit };
}

// One more step for the data, held at the gate "migrate".
function nextSchema(edit, { hold = gate('migrate') } = {}) {
  edit('lib/hub/store.js', before => {
    const bumped = before.replace(`schemaVersion = ${schemaVersion}`, `schemaVersion = ${schemaVersion + 1}`);
    assert.notEqual(bumped, before, 'the schema version was not found');
    const stepped = bumped.replace(/^ *migrate\(db, from\);\r?$/m, line => `${line}
          if (from === ${schemaVersion}) {
            ${hold}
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
  // Only a case about the start limit sets a short one itself.
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: hub, FIXTURE_GATE: path.join(root, 'gate'),
    FIXTURE_CLOCK: path.join(root, 'clock'), FIXTURE_PIDS: path.join(root, 'pids'), FAKE_STATE: root,
    SPAR_MCP_CHECK_MS: '0', SPAR_MCP_START_MS: '60000', ...extra
  };
  delete env.SPAR_MCP_NO_RELOAD;
  delete env.SPAR_MCP_WORKER;
  const open = name => fs.writeFileSync(env.FIXTURE_GATE + '.' + name, '');
  const read = name => { try { return fs.readFileSync(env.FIXTURE_GATE + '.' + name, 'utf8'); } catch { return ''; } };
  prepare?.({ ...made, hub });
  const children = [];
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // The processes of this case, fronts and workers, that have not ended.
  const running = () => (fs.existsSync(env.FIXTURE_PIDS) ? fs.readFileSync(env.FIXTURE_PIDS, 'utf8') : '')
    .split('\n').filter(Boolean).map(Number).filter(alive);
  const connect = ({ as = 'Caller', preload = [], env: more, args = [] } = {}) => {
    const child = spawn(process.execPath, [...sqliteArgs, ...[require.resolve('./fakes/clock'), ...preload].flatMap(file => ['--require', file]),
      path.join(install, 'bin', 'spar.js'), 'mcp', '--as', as, ...args], { env: { ...env, ...more } });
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
    session.reply = async (id, within = 75_000) => {
      for (const end = Date.now() + within; Date.now() < end; await delay(10)) {
        const found = session.received.find(message => message.id === id && !message.method);
        if (found) return found;
      }
      throw new Error(`no reply ${id} in ${within} ms. stderr: ${session.stderr}`);
    };
    session.request = (method, params) => session.reply(session.send(method, params));
    session.tool = (name, args = {}) => session.send('tools/call', { name, arguments: args });
    session.call = async (name, args) => JSON.parse(await session.text(session.tool(name, args)));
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
      session.received.filter(message => !message.method).map(message => message.id).sort((a, b) => a - b),
      Array.from({ length: session.sent }, (_, i) => i + 1));
    // Calls until another worker than old answers.
    session.until = async old => {
      let pid = old;
      const end = Date.now() + 75_000;
      while (Date.now() < end && pid === old) {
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
    await work({ ...made, hub, connect, open, read, advance, version, running });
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
    for (let i = 0; i < 500 && running().length; i++) await delay(20);
    for (const pid of running()) { try { process.kill(pid, 'SIGKILL'); } catch { /* it just ended */ } }
    for (let i = 0; i < 500 && running().length; i++) await delay(20);
    assert.deepEqual(running(), [], 'processes of this case have not ended');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const count = (text, pattern) => text.match(pattern)?.length ?? 0;

async function upgradeWhileOldServes(ok) {
  await withMcp({ env: { SPAR_MCP_START_MS: '3000' } }, async ({ connect, open, edit, version }) => {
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

// A new version changes the data's version and cannot start. The old worker goes on with its own files,
// also with those it loads, and the processes it starts, only after the install.
async function oldWorkerKeepsItsFiles(ok) {
  await withMcp({}, async ({ connect, edit, install, version }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    nextSchema(edit, { hold: '' });
    atStart(edit, "throw new Error('made-up failure');");
    fs.writeFileSync(path.join(install, 'lib', 'hub', 'fixture-late.js'), lateFile('second'));
    for (let i = 0; i < 2; i++) assert.equal(await session.pid(), old);
    assert.match(session.stderr, /did not start, so the running one stays in use/);
    assert.deepEqual(await session.call('spar_fixture_late'), { loaded: 'first', child: 'first' });
    const found = await session.text(session.tool('spar_search_history', { query: 'quokka' }));
    assert.match(found, /^\{/);
    assert.deepEqual(JSON.parse(found).items, []);
    assert.equal(version(), schemaVersion);
    session.answeredOnce();
    await session.close();
  });
  ok('while an update cannot start, the old worker loads and starts only its own files, searches included');
}

// No folder for the copy: the server starts from the install, as before, and that is said once.
async function noCopyPossible(ok) {
  const prepare = ({ root }) => {
    fs.mkdirSync(path.join(root, '.spar'), { mode: 0o700 });
    fs.writeFileSync(path.join(root, '.spar', 'worker-code'), 'a plain file');
  };
  await withMcp({ prepare }, async ({ connect, edit }) => {
    const session = connect();
    assert.ok((await session.hello()).result, session.stderr);
    const old = await session.pid();
    edit('lib/hub/lines.js', before => before + '// an update\n');
    await session.until(old);
    assert.equal(count(session.stderr, /could not copy the installed files/g), 1, session.stderr);
    session.answeredOnce();
    await session.close();
  });
  ok('without a copy of its files the server starts from the install, and says so once');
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
    assert.match(session.stderr, /did not start.*made-up failure/);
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
    const list = await session.request('tools/list');
    assert.equal(list.error?.message, upgradingText, JSON.stringify(list));
    assert.deepEqual((await session.request('ping')).result, {});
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
  await withMcp({}, async ({ connect, edit, install }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    atStart(edit, `{ const fs = require('node:fs');
      const once = process.env.FIXTURE_GATE + '.once';
      if (!fs.existsSync(once)) {
        fs.writeFileSync(once, '');
        fs.appendFileSync(${JSON.stringify(path.join(install, 'lib', 'hub', 'lines.js'))}, '// changed meanwhile\\n');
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

// Requests sent along with initialize, while the first start upgrades. No old worker can answer.
async function requestsWithInitialize(ok) {
  await withMcp({ env: { SPAR_MCP_START_MS: '3000' }, prepare: ({ edit }) => nextSchema(edit) }, async ({ connect, open }) => {
    const session = connect();
    const early = session.send('ping');
    const first = session.send('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const ids = [early, first, session.send('ping'), session.send('tools/list'), session.tool('spar_fixture_pid'),
      session.send('ping')];
    // Longer than the start limit: a first upgrade is not cut short.
    await delay(4000);
    open('migrate');
    for (const id of ids) await session.reply(id);
    assert.ok((await session.reply(first)).result);
    assert.ok((await session.reply(ids[3])).result.tools.length);
    assert.ok(JSON.parse(await session.text(ids[4])).pid);
    session.answeredOnce();
    await session.close();
  });
  ok('every request sent along with initialize gets exactly one answer after a first upgrade');
}

// A run belongs to the worker that started it. The front is made to believe that worker has none, so it
// is retired with the run: the run goes on past the retirement checks, and the new worker reads and
// cancels it, also while a new version waits for the run to upgrade the data.
async function runInRetiredWorker(ok) {
  const prepare = ({ edit, install, hub }) => {
    const db = openHub(hub);
    addAccount(db, 'local', 'Runner');
    db.close();
    fs.mkdirSync(path.join(install, 'test', 'fakes'), { recursive: true });
    for (const name of ['connector-leases.js', 'in-copy.js']) {
      fs.copyFileSync(path.join(source, 'test', 'fakes', name), path.join(install, 'test', 'fakes', name));
    }
    edit('lib/hub/mcp.js', before => before.replace('count: stops.size',
      "count: require('node:fs').existsSync(process.env.FIXTURE_GATE + '.none') ? 0 : stops.size"));
  };
  await withMcp({ env: { SPAR_MCP_RETIRE_MS: '200' }, prepare }, async ({ connect, open, edit, advance, version, running, install, root }) => {
    const session = connect({ as: 'Runner', preload: [path.join(install, 'test', 'fakes', 'connector-leases.js')] });
    await session.hello();
    const old = await session.pid();
    const { plan_id } = await session.call('spar_plan_run', { task: 'held', players: ['codex@fern'], turns: 1 });
    const { run_id } = await session.call('spar_start_run', { plan_id, wait_seconds: 0 });
    for (let i = 0; i < 300 && !fs.existsSync(path.join(root, 'held.started')); i++) await delay(20);
    assert.ok(fs.existsSync(path.join(root, 'held.started')), session.stderr);
    open('none');
    edit('lib/hub/lines.js', before => before + '// an update\n');
    const fresh = await session.until(old);
    fs.rmSync(path.join(root, 'gate.none'));
    // The minute between two retirement checks is made 200 ms here, so this is many of them. (The made-up
    // clock cannot be used: a jump makes a run's owner look like a process from before a restart.)
    await delay(1500);
    assert.ok(running().includes(old), 'the worker that owns the run was stopped');
    assert.equal((await session.call('spar_get_run', { run_id })).status, 'running');
    // A new version with data to upgrade waits for the run.
    nextSchema(edit, { hold: '' });
    for (let i = 0; i < 2; i++) assert.equal(await session.pid(), fresh);
    assert.match(session.stderr, /did not start, so the running one stays in use/);
    assert.equal((await session.call('spar_cancel_run', { run_id })).cancellation_requested, true);
    let status;
    for (let i = 0; i < 100 && status !== 'cancelled'; i++) {
      await delay(100);
      ({ status } = await session.call('spar_get_run', { run_id }));
    }
    assert.equal(status, 'cancelled');
    for (let i = 0; i < 300 && running().includes(old); i++) await delay(20);
    assert.ok(!running().includes(old), 'the retired worker stayed after its run ended');
    // The new version is tried again, and upgrades now that no run is left.
    for (let i = 0; i < 100 && version() === schemaVersion; i++) {
      advance(31_000);
      await session.text(session.tool('spar_fixture_pid'));
      await delay(200);
    }
    assert.equal(version(), schemaVersion + 1, session.stderr);
    await session.until(fresh);
    assert.equal((await session.call('spar_get_run', { run_id })).status, 'cancelled');
    assert.equal((await session.call('spar_get_run_result', { run_id })).status, 'cancelled');
    session.answeredOnce();
    await session.close();
  });
  ok('a run in a retired worker goes on, and is read and cancelled through the new one, also across a schema upgrade');
}

async function cancelDuringLaunch(ok) {
  const prepare = ({ edit }) => edit('lib/hub/mcp.js', before => before.replace("if (request.method === 'notifications/cancelled') {",
    found => `${found}\n          require('node:fs').appendFileSync(process.env.FIXTURE_GATE + '.cancels', process.pid + '\\n');`));
  await withMcp({ prepare }, async ({ connect, open, read, edit }) => {
    const session = connect();
    await session.hello();
    const old = await session.pid();
    nextSchema(edit);
    await session.pid();
    // This request starts the new version, and its cancel comes while that is starting.
    const writing = session.tool('spar_fixture_write');
    session.send('notifications/cancelled', { requestId: writing }, null);
    for (let i = 0; i < 300 && !read('written'); i++) await delay(20);
    open('write');
    assert.equal(JSON.parse(await session.text(writing)).pid, old);
    open('migrate');
    await session.until(old);
    assert.equal(read('cancels'), old + '\n', 'the cancel did not reach the worker that owns the request alone');
    session.answeredOnce();
    await session.close();
  });
  ok('a cancellation sent while a new version starts reaches the worker that owns the request');
}

// Waits for the front to end after the client left, and for every process of the case with it.
async function ended(session, running, within) {
  const timer = delay(within, 'still running', { ref: false });
  assert.notEqual(await Promise.race([session.exited, timer]), 'still running', `the front did not end in ${within} ms`);
  for (let i = 0; i < 250 && running().length; i++) await delay(20);
  assert.deepEqual(running(), [], 'processes were left behind');
}

async function closeDuringUpgrade(ok) {
  // An upgrade that ends is let finish.
  await withMcp({ env: { SPAR_MCP_START_MS: '3000' } }, async ({ connect, open, edit, version, running }) => {
    const session = connect();
    await session.hello();
    await session.pid();
    nextSchema(edit);
    await session.pid();
    await session.pid();
    session.child.stdin.end();
    await delay(6000);
    assert.equal(session.child.exitCode, null, 'the upgrade was cut short');
    open('migrate');
    await ended(session, running, 10_000);
    assert.equal(version(), schemaVersion + 1);
  });
  // One that does not end is stopped at its limit, with an old worker or without one.
  await withMcp({ env: { SPAR_MCP_UPGRADE_MS: '4000' } }, async ({ connect, edit, running }) => {
    const session = connect();
    await session.hello();
    await session.pid();
    nextSchema(edit);
    await session.pid();
    await session.pid();
    session.child.stdin.end();
    await ended(session, running, 12_000);
  });
  await withMcp({ env: { SPAR_MCP_UPGRADE_MS: '1500' }, prepare: ({ edit }) => nextSchema(edit) }, async ({ connect, running }) => {
    const session = connect();
    session.send('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    // The limit passes while the app is still there.
    await delay(3000);
    session.child.stdin.end();
    await ended(session, running, 12_000);
  });
  // So is the wait for an upgrade that another process runs.
  await withMcp({ env: { SPAR_MCP_UPGRADE_MS: '4000' }, prepare: ({ edit }) => nextSchema(edit) }, async ({ connect, running, hub }) => {
    const other = openHub(hub);
    other.exec('BEGIN IMMEDIATE');
    try {
      const session = connect();
      session.send('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      await delay(1000);
      session.child.stdin.end();
      await ended(session, running, 15_000);
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
  });
  ok('spar mcp ends within the upgrade limit when the app closes during an upgrade, and leaves no process');
}

// A server that starts and then crashes is not started again at once because an older failed start of the
// same files has had its pause.
async function crashesAfterRevivalPause(ok) {
  const prepare = ({ edit }) => atStart(edit, `{ const fs = require('node:fs');
      fs.appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');
      if (fs.existsSync(process.env.FIXTURE_GATE + '.fail')) throw new Error('made-up failure'); }`);
  await withMcp({ prepare }, async ({ connect, open, read, advance, root }) => {
    const session = connect();
    await session.hello();
    const revived = async () => {
      for (let i = 0; i < 50; i++) {
        const answer = await session.reply(session.tool('spar_fixture_pid'));
        if (answer.result) return JSON.parse(answer.result.content[0].text).pid;
        await delay(100);
      }
      throw new Error('never started again: ' + session.stderr);
    };
    const kill = async pid => {
      process.kill(pid, 'SIGKILL');
      await delay(1500);
    };
    const refused = async () => {
      const launches = read('launches');
      for (let i = 0; i < 3; i++) assert.match(await session.text(session.tool('spar_fixture_pid')), /Restart the app/);
      assert.equal(read('launches'), launches, 'started again before the pause was over');
    };
    open('fail');
    await kill(await session.pid());
    await refused();
    fs.rmSync(path.join(root, 'gate.fail'));
    advance(31_000);
    await kill(await revived());
    await kill(await revived());
    await refused();
    // The second failure of these files has the longer pause.
    advance(31_000);
    await refused();
    advance(31_000);
    await revived();
    session.answeredOnce();
    await session.close();
  });
  ok('a revived server that keeps crashing goes back into the growing pause');
}

async function requestAfterExitBeforeClose(ok) {
  await withMcp({}, async ({ connect, open }) => {
    const session = connect();
    await session.hello();
    const old = JSON.parse(await session.text(session.tool('spar_fixture_exit'))).pid;
    await delay(1000);
    assert.throws(() => process.kill(old, 0), 'the worker did not end');
    const answer = await session.reply(session.tool('spar_fixture_pid'), 5000);
    assert.match(answer.error?.message ?? '', /stopped before it answered/);
    // Its output closes: that is the crash, and the server is started again.
    open('release');
    await session.until(old);
    session.answeredOnce();
    await session.close();
  });
  ok('a request after the server has ended is answered at once, also while its output is still open');
}

// Only the wait for another process's upgrade is long. An ordinary busy database afterwards is not.
async function ordinaryBusyAfterUpgrade(ok) {
  const busy = message => () => { throw Object.assign(new Error(message), { errcode: 5 }); };
  let tries = 0;
  const open = () => (tries++ < 2 ? busy(updating) : busy('database is locked'))();
  const told = [];
  const before = process.env.SPAR_MCP_UPGRADE_MS;
  process.env.SPAR_MCP_UPGRADE_MS = '6000';
  const began = Date.now();
  try {
    await assert.rejects(openWhenFree(open, 500, state => told.push(state)), { message: 'database is locked' });
  } finally {
    if (before === undefined) delete process.env.SPAR_MCP_UPGRADE_MS;
    else process.env.SPAR_MCP_UPGRADE_MS = before;
  }
  assert.ok(Date.now() - began < 4000, 'an ordinary busy database got the time of an upgrade');
  assert.deepEqual(told, [true, true, false]);
  ok('after another process has upgraded, a busy database gets the ordinary wait again');
}

async function repeatedReportsDoNotExtend(ok) {
  let expired;
  const deadline = startDeadline(300, 1500, overran => { expired = overran; });
  try {
    for (let i = 0; i < 12 && expired === undefined; i++) {
      deadline.report(true);
      await delay(200);
    }
    assert.equal(expired, true, 'the same piece of work was given its time again and again');
  } finally { deadline.stop(); }
  // Two pieces, each with its own start and end, have their own time.
  let cut = false;
  const pieces = startDeadline(5000, 1500, () => { cut = true; });
  try {
    for (let i = 0; i < 2; i++) {
      pieces.report(true);
      await delay(1000);
      pieces.report(false);
    }
    assert.equal(cut, false);
  } finally { pieces.stop(); }
  ok('a repeated report of the same upgrade work does not start its time again, a new piece does');
}

// The app closes while the first start upgrades, and the server then stays although its input has ended.
async function readyAfterClose(ok) {
  const prepare = ({ edit }) => {
    nextSchema(edit);
    edit('lib/hub/mcp.js', before => before.replace(/^ *front\.send\(\{ type: 'ready', version \}.*$/m,
      line => `${line}\n      setInterval(() => {}, 1000);`));
  };
  await withMcp({ env: { SPAR_MCP_START_MS: '3000' }, prepare }, async ({ connect, open, running }) => {
    const session = connect();
    session.send('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    await delay(1000);
    session.child.stdin.end();
    await delay(6000);
    open('migrate');
    await ended(session, running, 12_000);
  });
  ok('a server that is ready only after the app has closed is ended too');
}

// The server crashes again while a newer install is held back. That crash does not lift the hold.
async function crashKeepsTheOtherHold(ok) {
  const prepare = ({ edit }) => atStart(edit, "require('node:fs').appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');");
  const scenario = (env, breakIt, check) => withMcp({ env, prepare }, async made => {
    const session = made.connect();
    await session.hello();
    const kill = async () => {
      process.kill(await session.pid(), 'SIGKILL');
      await delay(1500);
    };
    await kill();
    const old = await session.pid();
    breakIt(made.edit);
    for (let i = 0; i < 2; i++) assert.equal(await session.pid(), old);
    await delay(3000);
    assert.equal(await session.pid(), old);
    await kill();
    const launches = made.read('launches');
    // Asks often enough for two matching readings. True when the held install was started.
    const tried = async () => {
      const before = made.read('launches');
      for (let i = 0; i < 3; i++) assert.match(await session.text(session.tool('spar_fixture_pid')), /Restart the app/);
      return made.read('launches') !== before;
    };
    assert.equal(await tried(), false, `started again although held: ${launches} then ${made.read('launches')}`);
    await check(made, tried);
    session.answeredOnce();
    await session.close();
  });
  // Stopped at the upgrade limit: never again without a new install.
  await scenario({ SPAR_MCP_UPGRADE_MS: '1500' }, edit => nextSchema(edit), async ({ advance }, tried) => {
    for (let i = 0; i < 3; i++) {
      advance(3600_000);
      assert.equal(await tried(), false);
    }
  });
  // Failed to start: its own pause, 30 seconds and then 60, is neither removed nor shortened.
  await scenario({}, edit => atStart(edit, `require('node:fs').appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');
    throw new Error('made-up failure');`), async ({ advance }, tried) => {
    advance(31_000);
    assert.equal(await tried(), true);
    advance(31_000);
    assert.equal(await tried(), false);
    advance(31_000);
    assert.equal(await tried(), true);
  });
  ok('a crash of the running server leaves the hold of another install as it is');
}

// A first server that ends while another process keeps its output open: stale, its initialize is answered;
// refused to start, spar mcp ends with its exit code and nothing on stdout.
async function firstWorkerEndsWithOutputHeld(ok) {
  const held = end => ({ edit }) => atStart(edit, `{ const holder = require('node:child_process').spawn(process.execPath, ['-e',
      'const fs = require("node:fs"); setInterval(() => { if (fs.existsSync(process.env.FIXTURE_GATE + ".release")) process.exit(0); }, 20);'],
    { stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true });
    require('node:fs').appendFileSync(process.env.FIXTURE_PIDS, holder.pid + '\\n');
    holder.unref();
    await new Promise(resolve => setTimeout(resolve, 500));
    ${end} }`);
  await withMcp({ prepare: held("throw Object.assign(new Error('made-up newer data'), { code: 'SPAR_HUB_NEWER' });") }, async ({ connect }) => {
    const session = connect();
    const id = session.send('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal((await session.reply(id, 8000)).error?.message, restarting);
    session.answeredOnce();
    await session.close();
  });
  await withMcp({ prepare: held('process.exit(3);') }, async ({ connect }) => {
    const session = connect();
    session.send('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const timer = delay(8000, 'still running', { ref: false });
    assert.equal(await Promise.race([session.exited, timer]), 3, session.stderr);
    assert.deepEqual(session.received, []);
  });
  ok('a first server that ends with its output held open leaves no request waiting');
}

// The log says what happens: unchanged files are not "updated", and a restart is not the only way back.
async function crashWording(ok) {
  await withMcp({}, async ({ connect, advance }) => {
    const session = connect();
    await session.hello();
    const firstPid = await session.pid();
    process.kill(firstPid, 'SIGKILL');
    const secondPid = await session.until(firstPid);
    process.kill(secondPid, 'SIGKILL');
    const deadline = Date.now() + 30_000;
    while (!session.stderr.includes('started again by itself') && Date.now() < deadline) {
      await delay(20);
    }
    assert.match(await session.text(session.tool('spar_fixture_pid')), /started again by itself/);
    assert.match(session.stderr, /started again by itself/);
    advance(31_000);
    assert.ok(await session.pid());
    assert.match(session.stderr, /the spar server started again\./);
    assert.doesNotMatch(session.stderr, /updated/);
    session.answeredOnce();
    await session.close();
  });
  ok('after two crashes the log and the answer say that the server comes back by itself');
}

// What the first start says before the server is ready. Every case waits at most about 15 s.
const hello = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'upgrade-test', version: '1' } };
const sqlite = hub => new (require('node:sqlite').DatabaseSync)(path.join(hub, 'spar.db'));
const names = answer => answer.result.tools.map(tool => tool.name);
const granted = ['spar_save_conversation', 'spar_request_run_access'];
// Every file beside the hub with its bytes and its time of change.
const files = hub => fs.readdirSync(hub).sort().map(name => {
  const file = path.join(hub, name);
  const stat = fs.statSync(file, { bigint: true });
  return stat.isFile() ? [name, stat.mtimeNs, require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')].join() : name;
});

// The first app start after an update: initialize and tools/list, sent at once, and the time they took.
async function first(session) {
  const began = Date.now();
  const ids = [session.send('initialize', hello), session.send('tools/list')];
  const [started, listed] = [await session.reply(ids[0], 9000), await session.reply(ids[1], 9000)];
  return { started, listed, took: Date.now() - began };
}

async function firstStartDuringUpgrade(ok) {
  const accounts = [{ write: false, run: false }, { write: true, run: false }, { write: false, run: true }, { write: true, run: true }];
  for (const { write, run } of accounts) {
    // The server has opened nothing for writing while the gate "look" holds it in the upgrade step.
    const prepare = ({ edit, hub }) => {
      const { initialize, historyScope, setSaveEveryReply } = require('../lib/hub/runs');
      const db = openHub(hub);
      addAccount(db, 'claude', 'Owner');
      initialize(db);
      const { id } = db.prepare("SELECT id FROM provider_accounts WHERE label = 'Owner'").get();
      if (write) {
        db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(id, addProject(db, 'Orchard'), historyScope);
        setSaveEveryReply(db, id, true);
      }
      // run: the owner turned runs everywhere off, so this account may ask for it again.
      if (run) db.prepare('INSERT INTO connector_runs_everywhere VALUES (?, 0)').run(id);
      db.close();
      nextSchema(edit);
    };
    await withMcp({ prepare }, async ({ connect, open, version }) => {
      const session = connect({ as: 'Owner' });
      const { started, listed, took } = await first(session);
      assert.ok(took < 7000, `answered after ${took} ms`);
      assert.equal(started.result.protocolVersion, hello.protocolVersion);
      assert.equal(started.result.capabilities.tools.listChanged, true);
      assert.equal(/spar_save_conversation/.test(started.result.instructions), write, started.result.instructions);
      assert.equal(/After every reply/.test(started.result.instructions), write);
      assert.match(started.result.instructions, /spar_run/);
      assert.deepEqual(granted.filter(name => names(listed).includes(name)), granted.filter((_, i) => [write, run][i]));
      assert.ok(names(listed).includes('generate_image'));
      assert.equal(await session.text(session.tool('spar_fixture_pid')), upgradingText);
      assert.equal(version(), schemaVersion);
      session.send('notifications/initialized', {}, null);
      open('migrate');
      let after;
      for (let i = 0; i < 100 && !after; i++) {
        const answer = await session.reply(session.tool('spar_fixture_pid'));
        if (answer.result.isError) await delay(100);
        else after = await session.reply(session.send('tools/list'));
      }
      assert.deepEqual(after.result.tools, listed.result.tools);
      await delay(500);
      assert.equal(session.changes(), 0);
      session.answeredOnce();
      await session.close();
    });
  }
  ok('the first initialize and tools/list are answered during an upgrade, with the list of this account');
}

// The look alone, with the server held right after it, on a closed hub and on one another process writes.
async function lookChangesNothing(ok) {
  for (const writer of [false, true]) {
    let other;
    const prepare = ({ edit, hub }) => {
      edit('lib/hub/mcp.js', before => before.replace(/^( *)(let db = recall \? openHubReadOnly.*)$/m, (_, space, line) =>
        `${space}${gate('pass')}\n${space}${line}`));
      if (writer) {
        other = openHub(hub);
        addAccount(other, 'test', 'Writing');
      }
    };
    await withMcp({ prepare }, async ({ connect, open, hub }) => {
      try {
        const before = files(hub);
        const session = connect();
        const { listed, took } = await first(session);
        assert.ok(took < 7000, `answered after ${took} ms`);
        assert.ok(!names(listed).includes('spar_save_conversation'), 'the exact list was not sent');
        assert.deepEqual(files(hub), before);
        open('pass');
        await session.reply(session.tool('spar_fixture_pid'));
        await session.close();
      } finally { other?.close(); }
    });
  }
  ok('the look at the hub changes no file beside it and makes none');
}

async function firstStartWithoutTheExactList(ok) {
  // Unreadable for the look, and a server that sends nothing at all.
  const unreadable = ({ edit, hub }) => {
    const db = openHub(hub);
    require('../lib/hub/runs').initialize(db);
    db.exec('DROP TABLE connector_permissions; CREATE TABLE connector_permissions (other TEXT)');
    db.close();
    edit('lib/hub/mcp.js', before => before.replace(/^( *)(let db = recall \? openHubReadOnly.*)$/m, (_, space, line) =>
      `${space}${gate('pass')}\n${space}db_repair();\n${space}${line}`) + `
function db_repair() {
  const db = new (require('node:sqlite').DatabaseSync)(require('node:path').join(process.env.SPAR_HUB_DIR, 'spar.db'));
  db.exec('DROP TABLE connector_permissions; CREATE TABLE connector_permissions (account_id TEXT, project_id TEXT, scope TEXT)');
  db.close();
}
`);
  };
  const silent = ({ edit }) => atStart(edit, gate('pass'));
  for (const prepare of [unreadable, silent]) {
    await withMcp({ prepare }, async ({ connect, open }) => {
      const session = connect();
      const { started, listed, took } = await first(session);
      assert.ok(took < 7000, `answered after ${took} ms`);
      assert.deepEqual(granted.filter(name => names(listed).includes(name)), granted);
      assert.ok(names(listed).length > 20);
      assert.doesNotMatch(started.result.instructions, /spar_save_conversation|spar_request_run_access/);
      assert.equal(await session.text(session.tool('spar_save_conversation')), upgradingText);
      session.send('notifications/initialized', {}, null);
      open('pass');
      const noticeFrom = performance.now();
      while (performance.now() - noticeFrom < 1500 || (session.changes() === 0 && performance.now() - noticeFrom < 30000)) await delay(50);
      assert.notEqual(session.changes(), 0, `no notice arrived within 30 s; stderr: ${session.stderr}`);
      await delay(500);
      // This account was told two tools it does not get: it is told once, and a call is refused.
      assert.equal(session.changes(), 1, `${prepare === silent ? 'silent' : 'unreadable'}: ${session.stderr}`);
      for (const name of granted) assert.match(await session.text(session.tool(name)), /^Unknown tool\./);
      const real = await session.reply(session.send('tools/list'));
      assert.deepEqual(granted.filter(name => names(real).includes(name)), []);
      session.answeredOnce();
      await session.close();
    });
  }
  ok('without the exact list the full list is answered, a tool not granted refuses, and the change is said once');
}

async function firstStartExactlyOnce(ok) {
  for (const kill of [false, true]) {
    const prepare = ({ edit }) => {
      atStart(edit, "require('node:fs').appendFileSync(process.env.FIXTURE_GATE + '.launches', process.pid + '\\n');");
      nextSchema(edit);
    };
    await withMcp({ prepare }, async ({ connect, open, read }) => {
      const session = connect();
      const started = session.send('initialize', hello);
      // A ping, a call and its cancel right behind initialize, before anything is ready.
      const ping = session.send('ping');
      const call = session.tool('spar_fixture_write');
      session.send('notifications/cancelled', { requestId: call }, null);
      // The upgrade waits for the gate below, so a slow computer may take its time here.
      await session.reply(ping);
      await session.reply(started, 9000);
      assert.equal(await session.text(call), upgradingText);
      session.send('notifications/initialized', {}, null);
      const during = session.tool('spar_fixture_write');
      session.send('notifications/cancelled', { requestId: during }, null);
      assert.equal(await session.text(during), upgradingText);
      if (kill) process.kill(Number(read('launches').split('\n')[0]), 'SIGKILL');
      await delay(1000);
      assert.equal(await session.text(session.tool('spar_fixture_write')), upgradingText);
      open('write');
      open('migrate');
      let pid;
      for (let i = 0; i < 100 && !pid; i++) {
        // A call and its cancel while the server takes over.
        const id = session.tool('spar_fixture_pid');
        session.send('notifications/cancelled', { requestId: id }, null);
        const answer = await session.reply(id);
        if (answer.result.isError) await delay(100);
        else pid = JSON.parse(answer.result.content[0].text).pid;
      }
      // No call of the upgrade time was passed on, and the next one runs once.
      assert.equal(read('written'), '');
      assert.deepEqual(JSON.parse(await session.text(session.tool('spar_fixture_write'))), { pid });
      assert.equal(read('written'), pid + '\n');
      assert.equal(read('launches').trim().split('\n').length, kill ? 2 : 1);
      // The server's own answer to initialize never shows: every id has one answer.
      session.answeredOnce();
      await session.close();
    });
  }
  ok('calls, cancels and a killed server during the first upgrade get one answer each, and nothing runs twice');
}

async function firstStartRefusals(ok) {
  // Lasting: an unknown account on a hub that has to be upgraded, found before the upgrade.
  await withMcp({ prepare: ({ edit }) => nextSchema(edit) }, async ({ connect, version }) => {
    const began = Date.now();
    const session = connect({ as: 'Nobody' });
    session.send('initialize', hello);
    assert.equal(await Promise.race([session.exited, delay(9000, 'still running', { ref: false })]), 2, session.stderr);
    assert.ok(Date.now() - began < 5000, 'refused late');
    assert.deepEqual(session.received, []);
    assert.match(session.stderr, /No account called "Nobody"/);
    assert.equal(version(), schemaVersion);
  });
  // Lasting, but only after the front has answered: an error on each request and no restart loop.
  const late = ({ edit }) => atStart(edit, `require('node:fs').appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');
    ${gate('pass')}
    throw new Error('made-up refusal');`);
  await withMcp({ prepare: late }, async ({ connect, open, read }) => {
    const session = connect();
    await first(session);
    session.send('notifications/initialized', {}, null);
    open('pass');
    await delay(1000);
    for (let i = 0; i < 3; i++) assert.match(await session.text(session.tool('spar_fixture_pid')), /made-up refusal/);
    assert.equal(read('launches'), '1');
    session.answeredOnce();
    await session.close();
  });
  // Passing: the hub stays busy for the first server. The connector stays and tries again.
  const busy = ({ edit }) => atStart(edit, `{ const fs = require('node:fs');
    fs.appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');
    if (!fs.existsSync(process.env.FIXTURE_GATE + '.release')) {
      throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    } }`);
  await withMcp({ prepare: busy }, async ({ connect, open, read, advance }) => {
    const session = connect();
    const { started, listed, took } = await first(session);
    assert.ok(started.result && listed, session.stderr);
    assert.ok(took < 7000);
    session.send('notifications/initialized', {}, null);
    await delay(1500);
    assert.match(await session.text(session.tool('spar_fixture_pid')), /Restart the app/);
    assert.equal(read('launches'), '11');
    open('release');
    advance(31_000);
    let pid;
    for (let i = 0; i < 50 && !pid; i++) {
      const answer = await session.reply(session.tool('spar_fixture_pid'));
      if (answer.result && !answer.result.isError) pid = JSON.parse(answer.result.content[0].text).pid;
      else await delay(100);
    }
    assert.ok(pid, session.stderr);
    session.answeredOnce();
    await session.close();
  });
  ok('a lasting refusal ends spar mcp as before, and a passing one keeps the connector and tries again');
}

// A start that is ready in time: the server's own answers, the same bytes as without the deadline.
async function fastStartUnchanged(ok) {
  await withMcp({}, async ({ connect }) => {
    const answers = async env => {
      const session = connect({ env });
      let raw = '';
      session.child.stdout.on('data', text => { raw += text; });
      const { started, listed } = await first(session);
      session.send('notifications/initialized', {}, null);
      await session.reply(session.send('ping'));
      await delay(300);
      await session.close();
      assert.equal(started.result.serverInfo.name, 'spar');
      assert.ok(listed.result.tools.length);
      return raw;
    };
    const normal = await answers();
    assert.equal(await answers({ SPAR_MCP_ANSWER_MS: '600000' }), normal);
    // The server's own answer with nothing in front of it, but for what the front always adds.
    const direct = await answers({ SPAR_MCP_NO_RELOAD: '1' });
    assert.equal(normal, direct.replace('"tools":{}', '"tools":{"listChanged":true}'));
  });
  ok('a start that is ready in time answers byte for byte as before');
}

// A passing failure of the first worker: the hub stays busy until the gate "release" opens.
const busyUntilReleased = (before = '') => ({ edit }) => atStart(edit, `{ const fs = require('node:fs');
  fs.appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');
  ${before}
  if (!fs.existsSync(process.env.FIXTURE_GATE + '.release')) {
    throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  } }`);

async function liveWorker(session) {
  for (let i = 0; i < 80; i++) {
    const answer = await session.reply(session.tool('spar_fixture_pid'));
    if (answer.result && !answer.result.isError) return;
    await delay(100);
  }
  throw new Error('no server: ' + session.stderr);
}

// An initialize the front cannot answer as the worker would gets an error, and the front goes on.
async function badInitializeAndPassingFailure(ok) {
  await withMcp({ prepare: busyUntilReleased() }, async ({ connect }) => {
    for (const params of [undefined, 7, { protocolVersion: 3 }]) {
      const session = connect();
      const id = ++session.sent;
      session.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params }) + '\n');
      assert.equal((await session.reply(id, 9000)).error?.code, -32602);
      // The front goes on: a ping and a proper initialize are answered, also while every server fails.
      await session.reply(session.send('ping'), 8000);
      assert.ok((await session.hello(9000)).result, session.stderr);
      await session.close();
      assert.doesNotMatch(session.stderr, /TypeError/);
    }
  });
  ok('an initialize without a usable protocol version gets an error and crashes nothing');
}

// The files go half installed after the front started and before its server loaded them.
async function halfInstalledAfterStart(ok) {
  await withMcp({}, async ({ connect, open, root, install }) => {
    const hold = path.join(root, 'hold.js');
    fs.writeFileSync(hold, `if (process.env.SPAR_MCP_WORKER === '1') ${gate('pass')}`);
    const session = connect({ preload: [hold] });
    await delay(1500);
    // The server's own copy too, or it would send its list and the front's would not be needed.
    const copies = path.join(root, '.spar', 'worker-code');
    const made = fs.readdirSync(copies).map(name => path.join(copies, name));
    assert.equal(made.length, 1);
    for (const folder of [install, ...made]) fs.writeFileSync(path.join(folder, 'lib', 'hub', 'mcp.js'), 'half written {');
    open('pass');
    const { started, listed } = await first(session);
    assert.ok(names(listed)?.length > 20);
    assert.match(started.result.instructions, /spar_run/);
    await session.close();
  });
  ok('the full list does not depend on files that are half installed later');
}

// The client is told an error, or sends initialized while no worker is left: it still hears once that the list changed.
async function toldAcrossFailures(ok) {
  for (const listWhileBroken of [true, false]) {
    await withMcp({ prepare: busyUntilReleased() }, async ({ connect, open, advance }) => {
      const session = connect();
      await session.reply(session.send('initialize', hello), 9000);
      if (!listWhileBroken) await session.reply(session.send('tools/list'), 9000);
      await delay(2000);
      session.send('notifications/initialized', {}, null);
      const answer = await session.reply(session.send('tools/list'));
      assert.match(answer.error?.message ?? '', /Restart the app/);
      open('release');
      advance(31_000);
      await liveWorker(session);
      await delay(1500);
      assert.equal(session.changes(), 1, session.stderr);
      session.answeredOnce();
      await session.close();
    });
  }
  // A client that never says initialized hears of a later update all the same.
  await withMcp({}, async ({ connect, open, edit }) => {
    const hold = () => { nextSchema(edit, { hold: gate('migrate') }); };
    hold();
    const session = connect();
    await first(session);
    open('migrate');
    await liveWorker(session);
    const old = await session.pid();
    edit('lib/hub/lines.js', before => before + '// an update\n');
    await session.until(old);
    await delay(500);
    assert.equal(session.changes(), 1, session.stderr);
    await session.close();
  });
  ok('after errors, a late initialized or none at all, a changed list is still said once');
}

// The look can miss an account that another process adds meanwhile, or fail on an old hub: no refusal then.
async function uncertainLook(ok) {
  const during = code => ({ edit }) => edit('lib/hub/mcp.js', before => before.replace(
    /^( *db\.exec\('PRAGMA busy_timeout = 0'\);\r?)$/m, line => `${line}\n    ${code}`));
  const added = during(`{ const store = require('./store'); global.writer = store.openHub();
      store.addAccount(global.writer, 'test', 'Late'); }`);
  for (const [prepare, as] of [[added, 'Late'], [during("null.missing();"), 'Caller']]) {
    await withMcp({ prepare }, async ({ connect }) => {
      const session = connect({ as });
      const answer = await session.hello(9000);
      assert.ok(answer.result, session.stderr);
      await liveWorker(session);
      await session.close();
    });
  }
  ok('an account the look may have missed, and a look that fails, refuse nothing');
}

// The server has refused, and its output is still open when the deadline passes.
async function refusedBeforeTheDeadline(ok) {
  const prepare = ({ edit }) => atStart(edit, `{ const holder = require('node:child_process').spawn(process.execPath, ['-e',
      'const fs = require("node:fs"); setInterval(() => { if (fs.existsSync(process.env.FIXTURE_GATE + ".release")) process.exit(0); }, 20);'],
    { stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true });
    require('node:fs').appendFileSync(process.env.FIXTURE_PIDS, holder.pid + '\\n');
    holder.unref();
    await new Promise(resolve => setTimeout(resolve, 2500));
    throw new Error('made-up refusal'); }`);
  await withMcp({ prepare, env: { SPAR_MCP_ANSWER_MS: '4000' } }, async ({ connect }) => {
    const session = connect();
    session.send('initialize', hello);
    assert.equal(await Promise.race([session.exited, delay(10_000, 'still running', { ref: false })]), 2, session.stderr);
    assert.deepEqual(session.received, []);
  });
  ok('the deadline does not answer for a server that has refused');
}

// A passing failure that cannot be reported is not read as a refusal.
async function unreportedPassingFailure(ok) {
  await withMcp({ prepare: busyUntilReleased('process.disconnect();') }, async ({ connect }) => {
    const session = connect();
    const { started, listed } = await first(session);
    assert.ok(started.result && listed.result, session.stderr);
    await session.close();
  });
  ok('a busy hub that the worker could not report keeps the connector');
}

// A front that does not read: the remote side drops the line as before, the desktop side gives up in time.
async function frontThatDoesNotRead(ok) {
  const code = `const fs = require('node:fs');
    fs.writeSync = () => { throw Object.assign(new Error('full'), { code: 'EAGAIN' }); };
    const common = require(${JSON.stringify(path.join(source, 'lib', 'hub', 'front-common.js'))});
    common.upgradeTeller()(true);
    common.upgradeTeller(300)(true);`;
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 0, 'the worker waited without end');
  clearTimeout(timer);
  ok('a front that does not read blocks no worker for good');
}

// With --machine the early list and its texts are those of the server itself.
async function machineNames(ok) {
  await withMcp({}, async ({ connect, open, edit }) => {
    nextSchema(edit);
    const args = ['--machine', 'Attic'];
    const session = connect({ args });
    const { listed } = await first(session);
    assert.ok(names(listed).every(name => name.startsWith('attic_spar_')));
    open('migrate');
    await delay(1500);
    const direct = connect({ args, env: { SPAR_MCP_NO_RELOAD: '1' } });
    const real = await first(direct);
    assert.deepEqual(listed.result.tools, real.listed.result.tools);
    await direct.close();
    await session.close();
  });
  ok('with --machine the early list is the list of the server');
}

// A malformed initialize is answered once, also when the server lives and is ready only later.
async function badInitializeWhileUpgrading(ok) {
  await withMcp({ prepare: ({ edit }) => nextSchema(edit) }, async ({ connect, open }) => {
    const session = connect();
    const bad = ++session.sent;
    session.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: bad, method: 'initialize', params: {} }) + '\n');
    assert.equal((await session.reply(bad, 9000)).error?.code, -32602);
    assert.ok((await session.hello(9000)).result);
    open('migrate');
    await liveWorker(session);
    session.answeredOnce();
    await session.close();
  });
  ok('a malformed initialize has one answer, also when the server is ready later');
}

// Neither an early list nor one of its own: the client gets an error, and hears of the list once it is there.
async function errorWithoutAnyList(ok) {
  await withMcp({ prepare: ({ edit }) => atStart(edit, gate('pass')) }, async ({ connect, open, root }) => {
    const none = path.join(root, 'none.js');
    fs.writeFileSync(none, `if (process.env.SPAR_MCP_WORKER !== '1') {
      const Module = require('node:module');
      const load = Module._load;
      Module._load = function (request, ...rest) {
        if (request === './mcp') throw new SyntaxError('made-up half install');
        return load.call(this, request, ...rest);
      };
    }`);
    const session = connect({ preload: [none] });
    await session.hello(9000);
    assert.match((await session.reply(session.send('tools/list'))).error?.message ?? '', /upgrading/);
    open('pass');
    await delay(2000);
    assert.equal(session.changes(), 1, session.stderr);
    await session.close();
  });
  ok('after an error for want of any list, the client hears once that there is one');
}

// The first server cannot be started at all.
async function firstServerNotStarted(ok) {
  await withMcp({}, async ({ connect, root }) => {
    const missing = path.join(root, 'missing.js');
    fs.writeFileSync(missing, `if (process.env.SPAR_MCP_WORKER !== '1') {
      const processes = require('node:child_process');
      const spawn = processes.spawn;
      let started = 0;
      processes.spawn = (file, ...rest) => spawn(started++ ? file : file + '-missing', ...rest);
    }`);
    const session = connect({ preload: [missing] });
    assert.ok((await session.hello(9000)).result, session.stderr);
    await liveWorker(session);
    session.answeredOnce();
    await session.close();
  });
  ok('a server that could not be started is tried again, and the connector stays');
}

// Each way in which a server does not get to run: no pipes, an error at once, or no such process.
async function failedSpawnLeavesNoCopy(ok) {
  await withMcp({}, async ({ connect, root, edit, advance }) => {
    const failing = path.join(root, 'failing.js');
    fs.writeFileSync(failing, `if (process.env.SPAR_MCP_WORKER !== '1') {
      const processes = require('node:child_process');
      const { EventEmitter } = require('node:events');
      const spawn = processes.spawn;
      let started = 0;
      processes.spawn = (file, ...rest) => {
        const number = ++started;
        require('node:fs').appendFileSync(process.env.FIXTURE_GATE + '.spawns', '1');
        if (number === 2) return Object.assign(new EventEmitter(), { kill() {} });
        if (number === 3) throw new Error('made-up spawn failure');
        return spawn(number === 4 ? file + '-missing' : file, ...rest);
      };
    }`);
    const spawns = () => fs.readFileSync(path.join(root, 'gate.spawns'), 'utf8').length;
    const copies = () => fs.readdirSync(path.join(root, '.spar', 'worker-code')).length;
    const session = connect({ preload: [failing] });
    await session.hello();
    const old = await session.pid();
    edit('lib/hub/lines.js', before => before + '// an update\n');
    let ahead = 0;
    for (const number of [2, 3, 4]) {
      for (let i = 0; i < 20 && spawns() < number; i++) {
        if (number > 2) advance(ahead += 31_000);
        assert.equal(await session.pid(), old);
      }
      assert.equal(await session.pid(), old);
      assert.equal(spawns(), number, session.stderr);
      assert.equal(copies(), 1, `try ${number} left its copy`);
    }
    advance(ahead + 600_000);
    await session.until(old);
    assert.equal(copies(), 2);
    session.answeredOnce();
    await session.close();
  });
  ok('a server that could not be started leaves no copy of its files behind');
}

// A worker from older files says that its failure may pass.
async function olderPassingReport(ok) {
  const prepare = ({ edit }) => atStart(edit, `{ const fs = require('node:fs');
    if (!fs.existsSync(process.env.FIXTURE_GATE + '.failed')) {
      fs.writeFileSync(process.env.FIXTURE_GATE + '.failed', '');
      process.send({ type: 'refused', passing: true, reason: 'made-up busy' });
      process.disconnect();
      throw new Error('made-up busy');
    } }`);
  await withMcp({ prepare }, async ({ connect }) => {
    const session = connect();
    assert.ok((await session.hello(9000)).result, session.stderr);
    await liveWorker(session);
    session.answeredOnce();
    await session.close();
  });
  ok('a failure an older server reports as passing is taken as passing');
}

// Before the connection is open, what a server would refuse is refused at once, in every state.
const refusedMessages = [
  { id: 91, method: 'initialize' },
  { jsonrpc: '2.0', id: {}, method: 'initialize', params: hello },
  { jsonrpc: '2.0', id: 92, method: 'initialize' },
  { jsonrpc: '2.0', id: 93, method: 'initialize', params: {} },
  { jsonrpc: '2.0', id: 94, method: 'initialize', params: { protocolVersion: 3 } },
  { jsonrpc: '2.0', id: 95, method: 'initialize', params: [] },
  'not JSON'
];

// Sends each and gives back its answer: the one line that follows it.
async function refusals(session) {
  const answers = [];
  for (const message of refusedMessages) {
    const before = session.received.length;
    session.child.stdin.write((typeof message === 'string' ? message : JSON.stringify(message)) + '\n');
    for (let i = 0; i < 300 && session.received.length === before; i++) await delay(10);
    assert.equal(session.received.length, before + 1, `no answer for ${JSON.stringify(message)}: ${session.stderr}`);
    answers.push(session.received[before]);
  }
  return answers;
}

async function refusedBeforeOpen(ok) {
  let ready;
  await withMcp({ env: { SPAR_MCP_NO_RELOAD: '1' } }, async ({ connect }) => {
    const session = connect();
    ready = await refusals(session);
    await session.close();
  });
  assert.deepEqual(ready.map(answer => answer.error.code), [-32600, -32600, -32602, -32602, -32602, -32602, -32700]);
  const states = {
    starting: { prepare: ({ edit }) => atStart(edit, gate('pass')) },
    upgrading: { prepare: ({ edit }) => nextSchema(edit) },
    broken: { prepare: busyUntilReleased() }
  };
  for (const [state, { prepare }] of Object.entries(states)) {
    await withMcp({ prepare }, async ({ connect, open, read, advance }) => {
      const session = connect();
      if (state === 'broken') {
        for (let i = 0; i < 300 && read('launches') !== '11'; i++) await delay(10);
        await delay(1000);
      }
      assert.deepEqual(await refusals(session), ready, state);
      // What a server takes on passes: a ping with a string or a null id, and a notification.
      for (const message of [{ id: 'early', method: 'ping' }, { id: null, method: 'ping' }, { method: 'notifications/made-up' }]) {
        session.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
      }
      if (state === 'broken') {
        open('release');
        advance(31_000);
      }
      assert.ok((await session.hello(9000)).result, `${state}: ${session.stderr}`);
      const listed = await session.reply(session.send('tools/list'), 9000);
      assert.ok(listed.result?.tools.length, `${state}: ${JSON.stringify(listed)} ${session.stderr}`);
      for (const name of ['pass', 'migrate']) open(name);
      await liveWorker(session);
      // Nothing more came for the refused messages.
      assert.equal(session.received.filter(message => !message.method).length, refusedMessages.length + 2 + session.sent, state);
      for (const id of ['early', null]) {
        const found = session.received.filter(message => message.id === id && !(message.error?.code < -32000 && message.error.code !== -32603));
        assert.equal(found.length, 1, `${state}: ping ${id}: ${JSON.stringify(session.received.filter(message => message.id === id))}`);
        if (state !== 'broken') assert.deepEqual(found[0].result, {}, state);
      }
      await session.close();
    });
  }
  ok('before the connection is open, what a server refuses is refused at once, and changes nothing');
}

// A line that would be refused is refused when it arrives, also behind a request that waits.
async function refusedBehindAWaitingRequest(ok) {
  await withMcp({ prepare: ({ edit }) => nextSchema(edit), env: { SPAR_MCP_ANSWER_MS: '30000' } }, async ({ connect, open }) => {
    const session = connect();
    const started = session.send('initialize', hello);
    const listed = session.send('tools/list');
    const probe = { id: 80, method: 'ping', params: [] };
    session.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...probe }) + '\n');
    const probeDeadline = Date.now() + 60_000;
    while (session.received.length < 1 && Date.now() < probeDeadline) {
      await delay(20);
    }
    assert.deepEqual(session.received.map(message => [message.id, message.error?.code]),
      [[80, -32602]], session.stderr);
    const asked = performance.now();
    const bad = [{ id: 81, method: 'ping', params: [] }, { id: 82, method: 'tools/list', params: [] }, { id: {}, method: 'tools/list' }];
    for (const message of bad) session.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    while (session.received.length < 1 + bad.length && performance.now() - asked < 5000) {
      await delay(20);
    }
    // The first refusal shows that the front runs, the next three must come within 5 seconds while initialize is held for 30.
    assert.deepEqual(session.received.map(message => [message.id, message.error?.code]),
      [[80, -32602], [81, -32602], [82, -32602], [null, -32600]], session.stderr);
    await session.reply(started);
    assert.ok((await session.reply(listed)).result.tools.length);
    session.send('notifications/initialized', {}, null);
    open('migrate');
    await liveWorker(session);
    await delay(500);
    assert.equal(session.changes(), 0);
    assert.equal(session.received.filter(message => !message.method).length, 1 + bad.length + session.sent);
    await session.close();
  });
  ok('a line a server would refuse is refused at once behind a waiting request, which is still answered');
}

// A tools/list a server would refuse, twice: once for its params, once for its id. Each gets its one error.
const badLists = [{ id: 81, method: 'tools/list', params: [] }, { id: {}, method: 'tools/list' }];
async function refusedLists(session, state) {
  for (const message of badLists) {
    const before = session.received.length;
    session.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    for (let i = 0; i < 800 && session.received.length === before; i++) await delay(10);
    const id = typeof message.id === 'number' ? message.id : null;
    assert.deepEqual(session.received.slice(before).map(answer => [answer.id, answer.error?.code]),
      [[id, id === null ? -32600 : -32602]], `${state}: ${session.stderr}`);
  }
}

// The worker started while the gate "fail" is open ends at once; the one serving ends when told to.
const failLater = `{ const fs = require('node:fs');
  if (fs.existsSync(process.env.FIXTURE_GATE + '.fail')) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); process.exit(1);
  }
  process.on('message', message => {
    if (message?.type === 'runs' && fs.existsSync(process.env.FIXTURE_GATE + '.die')) process.exit(1);
  }); }`;

// No worker is ready and alive: what a server would refuse is refused, whatever else the front would say.
async function refusedWithoutALiveWorker(ok) {
  // A worker took over before the client said initialized, then crashed and could not be started again.
  for (const when of ['recovering', 'given up']) {
    await withMcp({ prepare: ({ edit }) => { nextSchema(edit); atStart(edit, failLater); } }, async ({ connect, open }) => {
      const session = connect();
      await first(session);
      open('migrate');
      await liveWorker(session);
      const pid = await session.pid();
      open('fail');
      process.kill(pid, 'SIGKILL');
      await delay(when === 'recovering' ? 300 : 4000);
      await refusedLists(session, when);
      session.send('notifications/initialized', {}, null);
      assert.match((await session.reply(session.send('tools/list'))).error?.message ?? '', /Restart the app/, session.stderr);
      await delay(500);
      assert.equal(session.changes(), 0, when);
      assert.equal(session.received.filter(message => !message.method).length, badLists.length + session.sent, when);
      await session.close();
    });
  }
  // The worker has ended and its output is still held open.
  await withMcp({}, async ({ connect, open }) => {
    const session = connect();
    await session.hello();
    const old = JSON.parse(await session.text(session.tool('spar_fixture_exit'))).pid;
    await delay(600);
    assert.throws(() => process.kill(old, 0), 'the worker did not end');
    await refusedLists(session, 'exited');
    open('release');
    await session.until(old);
    assert.equal(session.changes(), 0);
    assert.equal(session.received.filter(message => !message.method).length, badLists.length + session.sent);
    await session.close();
  });
  // The worker is alive when the line comes up, and ends while the front looks at an update for it.
  await withMcp({ prepare: ({ edit }) => atStart(edit, failLater) }, async ({ connect, open, edit }) => {
    const session = connect();
    await session.hello();
    await session.pid();
    open('die');
    open('fail');
    edit('lib/hub/lines.js', before => before + '// an update\n');
    // The first reading of changed files waits for a second one, which the next request makes.
    await session.pid();
    await refusedLists(session, 'dies during the look');
    await session.close();
  });
  ok('without a worker that is ready and alive, what a server refuses is refused, and nothing else changes');
}

const cases = {
  oldWorkerKeepsItsFiles, noCopyPossible, failedSpawnLeavesNoCopy,
  refusedWithoutALiveWorker, refusedBehindAWaitingRequest, refusedBeforeOpen, badInitializeWhileUpgrading, errorWithoutAnyList, firstServerNotStarted, olderPassingReport, badInitializeAndPassingFailure, halfInstalledAfterStart, toldAcrossFailures, uncertainLook, refusedBeforeTheDeadline,
  unreportedPassingFailure, frontThatDoesNotRead, machineNames, firstStartDuringUpgrade, lookChangesNothing, firstStartWithoutTheExactList, firstStartExactlyOnce, firstStartRefusals,
  fastStartUnchanged, crashKeepsTheOtherHold, firstWorkerEndsWithOutputHeld, crashWording,
  crashesAfterRevivalPause, requestAfterExitBeforeClose, ordinaryBusyAfterUpgrade, repeatedReportsDoNotExtend, readyAfterClose,
  upgradeWhileOldServes, writeAtTheSwitch, runBegunDuringUpgrade, hangIsStoppedAndTriedAgain,
  failureIsBoundedAndSaidOnce, upgradePastTheLimit, oldWorkerGoneAndPastTheLimit,
  restartFailsAsFilesChange, requestsWithInitialize, runInRetiredWorker, cancelDuringLaunch, closeDuringUpgrade
};
module.exports = async function testMcpUpgrade(ok = console.log) {
  for (const run of Object.values(cases)) await run(ok);
};
module.exports.cases = cases;

// Alone: node test/mcp-upgrade.js [case ...]
if (require.main === module) {
  (async () => {
    const names = process.argv.slice(2);
    for (const name of names.length ? names : Object.keys(cases)) await cases[name](console.log);
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
