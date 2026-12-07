'use strict';

// spar mcp picks up its own updates: a front process forwards stdio to a worker and starts a new
// worker when the installed code changes. These checks run a stand-in install copied to a temp
// folder (with a space in its name), so the test can change "the installed code" mid-session.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { workerCommand, installStamp } = require('../lib/hub/mcp-front');
const { openHub, addAccount } = require('../lib/hub/store');

// Tools the stand-in install adds to the real server. "wait" blocks the worker until a gate file
// exists, so a call is still in flight while the code changes.
const fixtureTools = extra => `'use strict';
${extra.broken ? "throw new Error('broken fixture');" : ''}
const fs = require('node:fs');
${extra.gated ? `
fs.appendFileSync(process.env.FIXTURE_GATE + '.launches', '1');
const sleeper = new Int32Array(new SharedArrayBuffer(4));
while (!fs.existsSync(process.env.FIXTURE_GATE + '.reload')) Atomics.wait(sleeper, 0, 0, 20);
` : ''}
const schema = { type: 'object', properties: {}, required: [], additionalProperties: false };
module.exports = (tools, stops) => {
  tools.set('spar_fixture_pid', { description: 'Worker pid.', inputSchema: schema, run: () => ({ pid: process.pid }) });
  tools.set('spar_fixture_wait', { description: 'Wait for the gate.', inputSchema: schema, run: () => {
    fs.writeFileSync(process.env.FIXTURE_GATE + '.started', '');
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(process.env.FIXTURE_GATE)) Atomics.wait(sleeper, 0, 0, 20);
    return { pid: process.pid };
  } });
  tools.set('spar_fixture_crash', { description: 'Crash.', inputSchema: schema, run: () => process.exit(7) });
  tools.set('spar_fixture_text', { description: 'Line separators.', inputSchema: schema, run: () => ({ text: 'one\\u2028two\\u2029three' }) });
  tools.set('spar_fixture_env', { description: 'Worker flag.', inputSchema: schema, run: () => ({ worker: process.env.SPAR_MCP_WORKER ?? null }) });
  // Stands in for a run: it holds a place in the worker's stops until a release file exists.
  tools.set('spar_fixture_hold', { description: 'Hold a run.', inputSchema: schema, run: () => {
    const stop = () => { clearInterval(timer); stops.delete(stop); };
    const timer = setInterval(() => { if (fs.existsSync(process.env.FIXTURE_GATE + '.release')) stop(); }, 20);
    stops.add(stop);
    return { pid: process.pid };
  } });
  ${extra.newTool ? "tools.set('spar_fixture_new', { description: 'Added by an update.', inputSchema: schema, run: () => ({}) });" : ''}
};
`;

module.exports = async function testMcpReload(ok) {
  // The worker is started with no shell, so POSIX and Windows install paths pass through intact.
  const posix = workerCommand('/opt/spar install', ['--as', 'Claude A'],
    { execPath: '/usr/bin/node', execArgv: ['--experimental-sqlite', '--inspect=9229'], pathApi: path.posix });
  assert.deepEqual(posix, { file: '/usr/bin/node',
    args: ['--experimental-sqlite', '/opt/spar install/bin/spar.js', 'mcp', '--as', 'Claude A'] });
  const windows = workerCommand('C:\\Program Files\\spar', ['--as', 'Claude A'],
    { execPath: 'C:\\Program Files\\nodejs\\node.exe', execArgv: [], pathApi: path.win32 });
  assert.deepEqual(windows, { file: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['C:\\Program Files\\spar\\bin\\spar.js', 'mcp', '--as', 'Claude A'] });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-reload-'));
  const install = path.join(root, 'spar install');
  fs.mkdirSync(install);
  const source = path.join(__dirname, '..');
  for (const name of ['package.json', 'bin', 'lib']) fs.cpSync(path.join(source, name), path.join(install, name), { recursive: true });
  const serverFile = path.join(install, 'lib', 'hub', 'mcp.js');
  const server = fs.readFileSync(serverFile, 'utf8');
  // The line that registers the image tool is where the fixture tools are added.
  const hook = server.split('\n').find(line => line.includes('available.set(imageToolName, imageTool('))?.trim();
  assert.ok(hook);
  fs.writeFileSync(serverFile, "const fixtureTools = require('./fixture-tools');\n" +
    server.replace(hook, hook + ' fixtureTools(available, stops);'));
  const fixtureFile = path.join(install, 'lib', 'hub', 'fixture-tools.js');
  const pkgFile = path.join(install, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  // Every update bumps the version and the file time, so the stamp changes on any file system.
  let bump = 0;
  const update = (extra, version) => {
    fs.writeFileSync(fixtureFile, fixtureTools(extra));
    fs.writeFileSync(pkgFile, JSON.stringify({ ...pkg, version }));
    const future = new Date(Date.now() + 60_000 * ++bump);
    fs.utimesSync(fixtureFile, future, future);
  };
  fs.writeFileSync(fixtureFile, fixtureTools({}));
  const stamp = installStamp(install);
  assert.equal(installStamp(install), stamp);
  // Finder and editor files are not code, so they do not count as an update.
  fs.writeFileSync(path.join(install, 'lib', '.DS_Store'), 'x');
  fs.writeFileSync(path.join(install, 'lib', 'hub', '.mcp.js.swp'), 'x');
  assert.equal(installStamp(install), stamp);
  ok('the install stamp counts only .js and .json files');

  const hub = path.join(root, 'hub');
  const db = openHub(hub);
  addAccount(db, 'test', 'Caller');
  db.close();
  const gate = path.join(root, 'gate');
  // A start timeout that is not a number falls back to the default instead of failing every reload.
  const env = { ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: hub, FIXTURE_GATE: gate, SPAR_MCP_CHECK_MS: '0',
    SPAR_MCP_START_MS: 'soon' };
  delete env.SPAR_MCP_NO_RELOAD;
  delete env.SPAR_MCP_WORKER;
  const sqliteArgs = process.execArgv.filter(arg => arg === '--experimental-sqlite');
  const child = spawn(process.execPath, [...sqliteArgs, path.join(install, 'bin', 'spar.js'), 'mcp', '--as', 'Caller'], { env });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const exited = new Promise(resolve => child.once('close', resolve));
  const received = [];
  const waiters = [];
  // Lines end at "\n" only, as the MCP stdio transport says. U+2028 inside a line stays in it.
  let partial = '';
  child.stdout.setEncoding('utf8').on('data', text => {
    const lines = (partial + text).split('\n');
    partial = lines.pop();
    for (const line of lines) received.push(JSON.parse(line));
    for (const waiter of [...waiters]) waiter();
  });
  const next = (test, what) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for ' + what + '. stderr: ' + stderr)), 20000);
    const check = () => {
      const found = received.find(test);
      if (!found) return;
      waiters.splice(waiters.indexOf(check), 1);
      clearTimeout(timer);
      resolve(found);
    };
    waiters.push(check);
    check();
  });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const reply = id => next(message => message.id === id && !message.method, 'reply ' + id);
  let id = 0;
  const request = async (method, params) => {
    const mine = ++id;
    send({ id: mine, method, params });
    return reply(mine);
  };
  const call = async name => {
    const answer = await request('tools/call', { name, arguments: {} });
    return answer.error ? answer : JSON.parse(answer.result.content[0].text);
  };
  const names = async () => (await request('tools/list', {})).result.tools.map(tool => tool.name);
  const changes = () => received.filter(message => message.method === 'notifications/tools/list_changed').length;
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const gone = async pid => {
    for (let tries = 0; tries < 250 && alive(pid); tries++) await delay(20);
    assert.equal(alive(pid), false, `worker ${pid} is still running`);
  };
  try {
    const hello = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'reload-test', version: '1' } });
    assert.equal(hello.result.serverInfo.version, pkg.version);
    assert.equal(hello.result.capabilities.tools.listChanged, true);
    send({ method: 'notifications/initialized' });
    assert.ok(!(await names()).includes('spar_fixture_new'));
    const { pid: first } = await call('spar_fixture_pid');

    // U+2028 and U+2029 are written raw by JSON.stringify. They are not line breaks in either direction.
    assert.equal((await call('spar_fixture_text')).text, 'one\u2028two\u2029three');
    const separated = await request('tools/call', { name: 'spar_\u2028fixture\u2029', arguments: {} });
    assert.equal(separated.result.isError, true);
    assert.match(separated.result.content[0].text, /Unknown tool/);
    ok('a tool result or request with U+2028 or U+2029 passes through the front as one line');
    assert.equal((await call('spar_fixture_env')).worker, null);
    ok('the worker flag is not passed on to processes the worker starts');

    // A call in flight when the code changes is answered by the worker that took it, and requests
    // sent meanwhile stay with that worker.
    const waiting = ++id;
    send({ id: waiting, method: 'tools/call', params: { name: 'spar_fixture_wait', arguments: {} } });
    for (let tries = 0; tries < 500 && !fs.existsSync(gate + '.started'); tries++) await delay(20);
    assert.ok(fs.existsSync(gate + '.started'), 'the wait call never started');
    update({ newTool: true }, '9.9.1');
    const during = ++id;
    send({ id: during, method: 'tools/list', params: {} });
    await delay(300);
    assert.equal(received.some(message => message.id === waiting), false, 'the wait call finished before the gate opened');
    fs.writeFileSync(gate, '');
    assert.equal(JSON.parse((await reply(waiting)).result.content[0].text).pid, first);
    assert.ok(!(await reply(during)).result.tools.some(tool => tool.name === 'spar_fixture_new'));
    assert.equal(changes(), 0);

    // The change must read the same on two checks, so a half-written update is not loaded. The
    // first request after it still goes to the old worker.
    assert.ok(!(await names()).includes('spar_fixture_new'));
    assert.equal(changes(), 0);
    // The next request starts the new worker: list_changed comes first, then the new tool list.
    assert.ok((await names()).includes('spar_fixture_new'));
    assert.equal(changes(), 1);
    const listChanged = received.findIndex(message => message.method === 'notifications/tools/list_changed');
    assert.ok(listChanged < received.findIndex(message => message.id === id));
    const { pid: second } = await call('spar_fixture_pid');
    assert.notEqual(second, first);
    await gone(first);
    ok('spar mcp starts a new worker when the install changes, sends list_changed and lets an in-flight call finish on the old one');

    // A same-version edit can have an older mtime than another installed file.
    fs.appendFileSync(serverFile, '\n// Same-version update.\n');
    assert.equal((await call('spar_fixture_pid')).pid, second);
    assert.notEqual((await call('spar_fixture_pid')).pid, second);
    assert.equal(changes(), 2);
    const { pid: sameVersion } = await call('spar_fixture_pid');

    // A new version that cannot start leaves the running worker in place. stderr says so once,
    // with the last lines the failed worker wrote.
    update({ broken: true, newTool: true }, '9.9.2');
    assert.ok((await names()).includes('spar_fixture_new'));
    assert.equal((await call('spar_fixture_pid')).pid, sameVersion);
    assert.equal((await call('spar_fixture_pid')).pid, sameVersion);
    assert.equal((await call('spar_fixture_pid')).pid, sameVersion);
    assert.equal(changes(), 2);
    assert.equal(stderr.match(/did not start, so the running one stays in use/g)?.length, 1, stderr);
    assert.equal(stderr.match(/broken fixture/g)?.length, 1, stderr);
    ok('a broken new worker keeps the old one and says why once on stderr');

    // If the active worker dies during a handoff, the candidate can complete the handoff alone.
    update({ newTool: true, gated: true }, '9.9.3');
    assert.equal((await call('spar_fixture_pid')).pid, sameVersion);
    const switching = call('spar_fixture_pid');
    for (let tries = 0; tries < 250 && !fs.existsSync(gate + '.launches'); tries++) await delay(20);
    assert.ok(fs.existsSync(gate + '.launches'), 'the candidate never started');
    process.kill(sameVersion, 'SIGKILL');
    await gone(sameVersion);
    fs.writeFileSync(gate + '.reload', '');
    assert.notEqual((await switching).pid, sameVersion);
    assert.equal(changes(), 3);
    assert.equal(fs.readFileSync(gate + '.launches', 'utf8'), '1');
    assert.doesNotMatch(stderr, /starting it again/);

    // A worker that owns a run is not swapped, however many requests come. Once the run ends the
    // next request reloads.
    const { pid: holder } = await call('spar_fixture_hold');
    update({ newTool: true }, '9.9.4');
    for (let i = 0; i < 3; i++) assert.equal((await call('spar_fixture_pid')).pid, holder);
    assert.equal(changes(), 3);
    fs.writeFileSync(gate + '.release', '');
    let after = holder;
    for (let i = 0; i < 100 && after === holder; i++) { await delay(100); after = (await call('spar_fixture_pid')).pid; }
    assert.notEqual(after, holder);
    assert.equal(changes(), 4);
    await gone(holder);
    ok('no reload while the worker owns an active run, and a reload once the run ends');

    // A crash mid-call answers that call with an error, and the worker is started again once.
    // After a second crash requests get an error.
    const crashed = await call('spar_fixture_crash');
    assert.match(crashed.error.message, /stopped before it answered/);
    const { pid: restarted } = await call('spar_fixture_pid');
    assert.ok(Number.isInteger(restarted));
    assert.match(stderr, /starting it again/);
    assert.match((await call('spar_fixture_crash')).error.message, /stopped before it answered/);
    assert.match((await request('tools/list', {})).error.message, /Restart the app/);
    assert.match((await request('tools/list', {})).error.message, /Restart the app/);
    ok('a crash mid-call is answered with an error and restarted once, then requests are answered with an error');

    // A later fixed install gets one try, once it reads the same on two checks.
    update({ newTool: true }, '9.9.5');
    assert.match((await request('tools/list', {})).error.message, /Restart the app/);
    assert.ok((await names()).includes('spar_fixture_new'));
    assert.equal(changes(), 5);
    assert.ok(Number.isInteger((await call('spar_fixture_pid')).pid));
    assert.match(stderr, /updated spar server started/);
    ok('after the front gave up, a changed install is started and serves requests again');

    // Every request got exactly one answer, under its own id.
    const answered = received.filter(message => !message.method).map(message => message.id);
    assert.deepEqual(answered.toSorted((a, b) => a - b), Array.from({ length: id }, (_, i) => i + 1));
    child.stdin.end();
    assert.equal(await exited, 0, stderr);
    ok('the front keeps every request id exactly once and exits cleanly when the client closes');
  } finally {
    fs.writeFileSync(gate, '');
    fs.writeFileSync(gate + '.reload', '');
    child.kill();
    await exited;
    fs.rmSync(root, { recursive: true, force: true });
  }

  // A start the server refuses exits 2 with its message, through the front and with
  // SPAR_MCP_NO_RELOAD=1 (which serves directly, with no worker).
  for (const noReload of ['', '1']) {
    const refusedStart = spawn(process.execPath, [...sqliteArgs, path.join(source, 'bin', 'spar.js'), 'mcp', '--as', 'Nobody'],
      { env: { ...env, SPAR_MCP_NO_RELOAD: noReload, SPAR_HUB_DIR: path.join(os.tmpdir(), 'spar-reload-none-' + process.pid) } });
    let refused = '';
    refusedStart.stderr.setEncoding('utf8').on('data', text => { refused += text; });
    refusedStart.stdin.end();
    assert.equal(await new Promise(resolve => refusedStart.once('close', resolve)), 2, refused);
    assert.match(refused, /No account called/i);
    assert.equal(refused.trim().split('\n').length, 1, refused);
  }
  ok('a refused start exits 2 with one message, with or without SPAR_MCP_NO_RELOAD=1');
};
