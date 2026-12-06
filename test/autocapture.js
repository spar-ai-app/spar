'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { autocapture, captureTick, windowsArgument, windowsSqliteFlag, agentPath } = require('../lib/hub/autocapture');
const { openHub, accountByLabel, grant } = require('../lib/hub/store');

module.exports = function testAutocapture(ok) {
  assert.equal(windowsArgument(''), '""');
  assert.equal(windowsArgument('hüb 100% config'), '"hüb 100% config"');
  assert.equal(windowsArgument('a"b'), '"a\\"b"');
  assert.equal(windowsArgument('a' + '\\'.repeat(2) + '"b'), '"a' + '\\'.repeat(5) + '"b"');
  assert.equal(windowsArgument('C:\\hüb 100%\\'), '"C:\\hüb 100%' + '\\'.repeat(2) + '"');
  for (const version of ['22.5.0', '22.12.1', '23.0.0', '23.3.0']) assert.equal(windowsSqliteFlag(version), true);
  for (const version of ['18.20.0', '22.4.1', '22.13.0', '23.4.0', '24.0.0']) assert.equal(windowsSqliteFlag(version), false);
  ok('Windows arguments preserve quotes, backslashes, spaces, percent and Unicode, with the SQLite flag on early Node releases');

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-autocapture-')));
  const hub = path.join(root, "hub & 'history'");
  const claude = path.join(root, process.platform === 'win32' ? "hüb 100% & 'config'" : `hüb 100% & 'config' "quoted"`);
  const codex = path.join(root, 'codex config');
  // Read each key through process.env: on Windows a spread copy names PATH as Path, so a lookup by
  // PATH would miss it and the cleanup below would delete the test runner's PATH.
  const restored = ['SystemRoot', 'SPAR_HUB_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PATH'];
  const previous = Object.fromEntries(restored.map(key => [key, process.env[key]]));
  // No agy on PATH here, so the Gemini step of every tick skips instead of starting a real agy.
  process.env.PATH = path.dirname(process.execPath);
  const sid = 'S-1-5-21-100-200-300-1001';
  const systemRoot = process.platform === 'win32' ? process.env.SystemRoot : 'C:\\Windows';
  const system = path.win32.join(systemRoot, 'System32') + '\\';
  const tasks = new Map();
  const calls = [];
  let xmlFile;
  let createFailure;
  let queryStatus;
  let removeStatus;
  let denyAcl;
  let preserveConcurrentTask;
  let padDescription;
  // Windows file names are case-insensitive, so SystemRoot may arrive in any casing.
  const isSystem = (file, exe) => file.toLowerCase() === (system + exe).toLowerCase();
  function run(file, args, options) {
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    if (isSystem(file, 'whoami.exe')) {
      assert.deepEqual(args, ['/User', '/FO', 'CSV', '/NH']);
      return { status: 0, stdout: `"dömain\\user, with ""quotes""","${sid}"\r\n` };
    }
    if (isSystem(file, 'icacls.exe')) {
      // icacls accepts one Sid:perm per /grant:r, so each principal needs its own switch.
      assert.equal(path.dirname(args[0]), os.tmpdir());
      assert.match(path.basename(args[0]), /^spar-task-/);
      assert.deepEqual(args.slice(1), [
        '/inheritance:r',
        '/grant:r', `*${sid}:(OI)(CI)F`,
        '/grant:r', '*S-1-5-18:(OI)(CI)F',
        '/grant:r', '*S-1-5-32-544:(OI)(CI)F'
      ]);
      return { status: denyAcl ? 1 : 0 };
    }
    assert.ok(isSystem(file, 'schtasks.exe'), file);
    const [verb, tn, name, ...flags] = args;
    assert.equal(tn, '/TN');
    assert.match(name, /^\\spar\\history-autocapture-[a-f0-9]{16}$/);
    if (verb === '/Query' || verb === '/Create') assert.equal(flags.pop(), '/HRESULT');
    calls.push({ verb, name });
    if (verb === '/Query') {
      assert.deepEqual(flags, ['/XML']);
      if (queryStatus) return { status: queryStatus };
      return tasks.has(name) ? { status: 0, stdout: Buffer.from('\uFEFF' + tasks.get(name), 'utf16le') } :
        { status: -2147024894 };
    }
    if (verb === '/Create') {
      assert.equal(flags[0], '/XML');
      assert.equal(flags[2], '/F');
      xmlFile = flags[1];
      const bytes = fs.readFileSync(xmlFile);
      assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
      let definition = bytes.subarray(2).toString('utf16le');
      if (preserveConcurrentTask) definition = definition.replace(/<Description>.*?<\/Description>/, '<Description>another registration</Description>');
      if (padDescription) definition = definition.replace(/<Description>(.*?)<\/Description>/, '<Description>\r\n    $1\r\n  </Description>');
      tasks.set(name, definition);
      return createFailure || { status: 0 };
    }
    if (verb === '/Change') {
      assert.deepEqual(flags, ['/ENABLE']);
      tasks.set(name, tasks.get(name).replace('<Enabled>0</Enabled>', '<Enabled>true</Enabled>'));
      return { status: 0 };
    }
    assert.equal(verb, '/Delete');
    assert.deepEqual(flags, ['/F']);
    if (removeStatus) return { status: removeStatus };
    tasks.delete(name);
    return { status: 0 };
  }
  const firstTicks = [];
  const command = (action, tickStatus = 0) => autocapture(action, {
    platform: 'win32', run,
    firstTick(args) {
      assert.ok(['/Create', '/Change', '/Query'].includes(calls.at(-1).verb));
      assert.ok(tasks.has(calls.at(-1).name));
      firstTicks.push(args);
      return tickStatus;
    }
  });

  try {
    fs.mkdirSync(claude, { mode: 0o700 });
    fs.mkdirSync(codex, { mode: 0o700 });
    Object.assign(process.env, {
      SystemRoot: systemRoot, SPAR_HUB_DIR: hub, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex
    });
    assert.equal(command('status').installed, false);
    assert.deepEqual(command('off'), { enabled: false });
    const { first_tick, ...installed } = command('on');
    assert.equal(first_tick, 'completed');
    assert.deepEqual(firstTicks, [['--hub-dir', hub, '--claude-config', claude, '--codex-home', codex]]);
    assert.deepEqual(installed, { enabled: true, interval_seconds: 300, task_name: calls.at(-1).name });
    const name = installed.task_name;
    const definition = tasks.get(name);
    assert.doesNotMatch(definition, /<LogonTrigger>/);
    assert.equal(fs.existsSync(path.dirname(xmlFile)), false);
    for (const element of [
      '<Interval>PT5M</Interval>', '<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
      '<LogonType>InteractiveToken</LogonType>', '<RunLevel>LeastPrivilege</RunLevel>',
      '<ExecutionTimeLimit>PT4M</ExecutionTimeLimit>', '<StartWhenAvailable>true</StartWhenAvailable>',
      '<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
      '<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>', '<WakeToRun>false</WakeToRun>',
      `<UserId>${sid}</UserId>`, '<RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
      '<RunOnlyIfIdle>false</RunOnlyIfIdle>',
      `<Command>${system}conhost.exe</Command>`, '<Arguments>--headless &quot;',
      '&quot;history&quot; &quot;autocapture&quot; &quot;tick&quot;',
      '&quot;--hub-dir&quot;', '&quot;--claude-config&quot;', '&quot;--codex-home&quot;',
      'hüb 100% &amp; &apos;config&apos;'
    ]) assert.ok(definition.includes(element), element);
    assert.ok(definition.includes(process.execPath.replaceAll('&', '&amp;').replaceAll("'", '&apos;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')));
    assert.ok(definition.includes(path.join('bin', 'spar.js')));
    if (process.platform !== 'win32') assert.ok(definition.includes('\\&quot;quoted\\&quot;'));
    assert.doesNotMatch(definition, /<(?:Duration|EndBoundary|Password|Hidden)>/);
    assert.match(definition, /<StartBoundary>\d{4}-.*Z<\/StartBoundary>/);
    const db = openHub();
    try {
      assert.deepEqual(db.prepare('SELECT label FROM provider_accounts ORDER BY label').all().map(row => row.label),
        ['capture-claude-code', 'capture-codex', 'capture-gemini']);
    } finally { db.close(); }
    ok('Windows task XML uses a headless Node action, private UTF-16 XML, and one repeating trigger');

    assert.deepEqual(command('on'), { ...installed, first_tick: 'completed' });
    assert.equal(calls.at(-1).verb, '/Query');
    const healthy = command('status');
    assert.equal(healthy.action_matches, true);
    assert.deepEqual(healthy.missing_paths, []);
    assert.match(healthy.console_note, /real Windows PC.*Windows Terminal/);
    Object.assign(process.env, {
      SystemRoot: systemRoot.toUpperCase(), SPAR_HUB_DIR: hub.toUpperCase(), CLAUDE_CONFIG_DIR: claude.toUpperCase()
    });
    const recased = command('status');
    assert.equal(recased.task_name, name);
    assert.equal(recased.action_matches, true);
    Object.assign(process.env, { SystemRoot: systemRoot, SPAR_HUB_DIR: hub, CLAUDE_CONFIG_DIR: claude });
    tasks.set(name, definition.replaceAll('hüb', 'h?b'));
    assert.equal(command('status').action_matches, true);
    process.env.CODEX_HOME = root;
    assert.equal(command('status').action_matches, false);
    assert.throws(() => command('on'), /task is stale/);
    process.env.CODEX_HOME = codex;

    const missing = [path.join(root, 'nöde.exe'), path.join(root, 'spär.js')];
    tasks.set(name, definition.replace(/ [A-Za-z0-9_-]+ [A-Za-z0-9_-]+<\/Description>/,
      ' ' + missing.map(file => Buffer.from(file).toString('base64url')).join(' ') + '</Description>'));
    assert.deepEqual(command('status').missing_paths, [
      { kind: 'node', path: missing[0] }, { kind: 'spar', path: missing[1] }
    ]);
    assert.throws(() => command('on'), /task is stale/);
    ok('Windows status reports changed configuration and missing installed paths despite XML code-page loss');

    tasks.set(name, definition.replace('<Enabled>true</Enabled>', '<Enabled>0</Enabled>').replace('PT5M', 'PT6M'));
    const disabled = command('status');
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.interval_seconds, 360);
    assert.deepEqual(command('on', 1), { ...installed, first_tick: 'failed' });
    assert.equal(firstTicks.length, 3);
    assert.equal(calls.at(-1).verb, '/Change');
    process.env.SPAR_HUB_DIR = path.join(root, 'another hub');
    assert.equal(command('status').installed, false);
    assert.notEqual(calls.at(-1).name, name);
    process.env.SPAR_HUB_DIR = hub;
    removeStatus = 0x80070005;
    assert.throws(() => command('off'), /could not remove/);
    removeStatus = undefined;
    assert.deepEqual(command('off'), { enabled: false });
    assert.equal(tasks.size, 0);
    assert.deepEqual(command('off'), { enabled: false });
    assert.equal(calls.at(-1).verb, '/Query');
    ok('Windows autocapture on, status and off use the same hub-specific task');

    queryStatus = 0x80070005;
    assert.throws(() => command('status'), /could not query/);
    queryStatus = undefined;
    denyAcl = true;
    assert.throws(() => command('on'), /make the history capture task XML private/);
    assert.equal(calls.at(-1).verb, '/Query');
    denyAcl = false;
    createFailure = { error: { code: 'ETIMEDOUT' } };
    padDescription = true;
    assert.throws(() => command('on'), /ETIMEDOUT/);
    padDescription = false;
    assert.deepEqual(calls.slice(-3).map(call => call.verb), ['/Create', '/Query', '/Delete']);
    assert.equal(tasks.size, 0);
    assert.equal(fs.existsSync(path.dirname(xmlFile)), false);
    createFailure = { status: 0x80070005 };
    preserveConcurrentTask = true;
    assert.throws(() => command('on'), /could not create/);
    assert.equal(tasks.size, 1);
    assert.equal(fs.existsSync(path.dirname(xmlFile)), false);
    command('off');
    assert.equal(firstTicks.length, 3);
    ok('Windows autocapture distinguishes scheduler errors and cleans up only its failed registration');

    createFailure = undefined;
    preserveConcurrentTask = false;
    const rmSync = fs.rmSync;
    let leftover;
    fs.rmSync = (target, options) => {
      if (path.basename(target).startsWith('spar-task-')) {
        assert.equal(options.maxRetries, 3);
        leftover = target;
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      return rmSync(target, options);
    };
    let locked;
    try { locked = command('on'); }
    finally { fs.rmSync = rmSync; }
    assert.equal(calls.at(-1).verb, '/Create');
    assert.equal(leftover, path.dirname(xmlFile));
    assert.deepEqual(locked, { ...installed, first_tick: 'completed', temp_dir_not_removed: leftover });
    assert.equal(tasks.size, 1);
    fs.rmSync(leftover, { recursive: true, force: true });
    command('off');
    ok('Windows on keeps a registered task and reports a temporary folder it could not remove');

    process.env.SPAR_HUB_DIR = path.join(root, 'unused');
    const flags = ['--hub-dir', hub, '--claude-config', claude, '--codex-home', codex];
    const commands = [];
    assert.equal(captureTick(args => {
      assert.equal(process.env.SPAR_HUB_DIR, hub);
      assert.equal(process.env.CLAUDE_CONFIG_DIR, claude);
      assert.equal(process.env.CODEX_HOME, codex);
      commands.push(args);
      return args[2] === 'claude-code' ? 1 : 0;
    }, flags), 1);
    assert.deepEqual(commands.map(args => args[2]), ['claude-code', 'codex', 'gemini']);
    assert.equal(process.env.SPAR_HUB_DIR, path.join(root, 'unused'));
    assert.throws(() => captureTick(assert.fail, ['--hub-dir', 'relative']), /existing absolute directory/);
    assert.throws(() => captureTick(assert.fail, ['--codex-home', path.join(root, 'missing')]), /existing absolute directory/);
    assert.throws(() => captureTick(assert.fail, ['--unknown']), /Unknown option/);
    const group = path.join(claude, 'projects', 'example');
    fs.mkdirSync(group, { recursive: true });
    fs.writeFileSync(path.join(group, 'chat.jsonl'), JSON.stringify({
      sessionId: 'scheduled-session', uuid: 'scheduled-message', type: 'user',
      cwd: root, timestamp: '2026-12-04T12:00:00Z',
      message: { role: 'user', content: 'scheduled capture test' }
    }) + '\n');
    const captureDb = openHub(hub);
    try { grant(captureDb, accountByLabel(captureDb, 'capture-claude-code').id, null); }
    finally { captureDb.close(); }
    const autocaptureModule = require('../lib/hub/autocapture');
    const { runHub } = require('../lib/hub/cli');
    const output = [];
    // Drive the real hub CLI and substitute only its Windows scheduler.
    autocaptureModule.autocapture = (action, options) => autocapture(action, { ...options, platform: 'win32', run });
    createFailure = undefined;
    preserveConcurrentTask = false;
    process.env.SPAR_HUB_DIR = hub;
    try {
      assert.equal(runHub(['history', 'autocapture', 'on'], line => output.push(JSON.parse(line))), 0);
      assert.equal(calls.at(-1).verb, '/Create');
      assert.deepEqual(output, [{ ...installed, first_tick: 'completed' }]);
      const firstCapture = openHub(hub);
      try { assert.equal(firstCapture.prepare('SELECT count(*) AS total FROM messages').get().total, 1); }
      finally { firstCapture.close(); }
      command('off');
    } finally {
      autocaptureModule.autocapture = autocapture;
      process.env.SPAR_HUB_DIR = path.join(root, 'unused');
    }
    ok('Windows on captures a fixture message in-process before returning');
    const session = path.join(group, 'chat.jsonl');
    fs.appendFileSync(session, fs.readFileSync(session, 'utf8').replace('scheduled-message', 'next-message'));
    const sqlite = process.execArgv.includes('--experimental-sqlite') ? ['--experimental-sqlite'] : [];
    const tick = spawnSync(process.execPath, [...sqlite, path.resolve(__dirname, '../bin/spar.js'),
      'history', 'autocapture', 'tick', ...flags], { encoding: 'utf8' });
    assert.equal(tick.status, 0, tick.stderr);
    const reports = tick.stdout.trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(reports.length, 3);
    assert.equal(reports[2].status, 'skipped');
    assert.match(tick.stderr, /Gemini capture skipped: agy is not installed/);
    const captured = openHub(hub);
    try { assert.equal(captured.prepare('SELECT count(*) AS total FROM messages').get().total, 2); }
    finally { captured.close(); }
    assert.equal(fs.existsSync(process.env.SPAR_HUB_DIR), false);
    assert.throws(() => autocapture('on', { platform: 'linux', run: assert.fail }), /requires macOS or Windows/);
    ok('hidden tick validates and applies directory flags before capture opens the hub');

    // An upgrade that adds Gemini: the next tick creates capture-gemini with the grants the other
    // capture accounts have.
    const dropGemini = () => {
      const db = openHub(hub);
      try {
        const id = accountByLabel(db, 'capture-gemini').id;
        for (const table of ['access_grants', 'capture_state', 'capture_mappings']) {
          db.prepare(`DELETE FROM ${table} WHERE ${table === 'access_grants' ? 'provider_account_id' : 'account_id'} = ?`).run(id);
        }
        db.prepare('DELETE FROM provider_accounts WHERE id = ?').run(id);
      } finally { db.close(); }
    };
    const geminiGrants = () => {
      const db = openHub(hub);
      try {
        const account = db.prepare("SELECT id FROM provider_accounts WHERE label = 'capture-gemini'").get();
        return account ? db.prepare('SELECT project_id FROM access_grants WHERE provider_account_id = ?').all(account.id).map(row => row.project_id) : null;
      } finally { db.close(); }
    };
    dropGemini();
    assert.equal(captureTick(() => 0, flags), 0);
    assert.deepEqual(geminiGrants(), [null]);
    ok('an autocapture tick after an upgrade creates the capture-gemini account with the existing capture grants');

    const fakeBin = path.join(__dirname, 'fakes', 'bin');
    assert.equal(agentPath(), null);
    process.env.PATH = [fakeBin, path.dirname(process.execPath)].join(path.delimiter);
    if (process.platform !== 'win32') {
      assert.equal(agentPath(), [...new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin', fakeBin, path.dirname(process.execPath)])].join(':'));
      // macOS: an agent already loaded from an older plist is reloaded from the new one, and its
      // accounts are prepared even when nothing else changes.
      process.env.SPAR_HUB_DIR = hub;
      let agentLoaded = true;
      const launchd = [];
      const mac = (file, args) => {
        assert.equal(file, '/bin/launchctl');
        launchd.push(args[0]);
        if (args[0] === 'print') return { status: agentLoaded ? 0 : 113 };
        agentLoaded = args[0] === 'bootstrap';
        return { status: 0 };
      };
      dropGemini();
      assert.deepEqual(autocapture('on', { platform: 'darwin', run: mac }), { enabled: true, interval_seconds: 300 });
      assert.deepEqual(launchd, ['print', 'bootout', 'bootstrap']);
      const plist = fs.readFileSync(path.join(os.homedir(), 'Library', 'LaunchAgents', 'app.spar.history-autocapture.plist'), 'utf8');
      assert.ok(plist.includes('<key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin:'), plist);
      assert.deepEqual(geminiGrants(), [null]);
      launchd.length = 0;
      dropGemini();
      autocapture('on', { platform: 'darwin', run: mac });
      assert.deepEqual(launchd, ['print'], 'an unchanged loaded agent was reloaded');
      assert.deepEqual(geminiGrants(), [null]);
      autocapture('off', { platform: 'darwin', run: mac });
      process.env.SPAR_HUB_DIR = path.join(root, 'unused');
    }
    process.env.PATH = path.dirname(process.execPath);
    ok('macOS autocapture refreshes a stale loaded agent, prepares accounts when loaded, and keeps system folders first on PATH');
  } finally {
    for (const key of restored) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
};
