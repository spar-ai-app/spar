'use strict';
const stopSwitch = require('../stop');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { spawnSync } = require('node:child_process');
const { sqlite, nodeRequired, openHub, openHubReadOnly, addAccount, grant, transaction } = require('./store');

const label = 'app.spar.history-autocapture';
// Gemini capture skips itself (status skipped, exit 0) when agy is missing, signed out or too old.
const CAPTURE_PROVIDERS = ['claude-code', 'codex', 'gemini'];
const xml = value => value.replace(/[<>&"']/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]);
const string = value => '<string>' + xml(value) + '</string>';

function autocapture(action, { platform = process.platform, run = spawnSync, firstTick } = {}) {
  if (!['on', 'off', 'status'].includes(action)) throw new Error('Use spar history autocapture on, off or status.');
  if (platform === 'win32') return windowsAutocapture(action, run, firstTick);
  if (platform !== 'darwin') throw new Error('History autocapture requires macOS or Windows.');
  return macAutocapture(action, run);
}

function macAutocapture(action, run) {
  const dir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  const file = path.join(dir, label + '.plist');
  const domain = 'gui/' + process.getuid();
  const launchctl = (...args) => {
    const result = run('/bin/launchctl', args, { encoding: 'utf8', timeout: 10_000 });
    if (result.error) throw new Error('Could not run launchctl.');
    return result.status;
  };
  const loaded = () => launchctl('print', domain + '/' + label) === 0;
  if (action === 'status') return { installed: fs.existsSync(file), enabled: loaded(), interval_seconds: 300 };
  if (action === 'off') {
    if (loaded() && launchctl('bootout', domain + '/' + label) !== 0) throw new Error('Could not unload the history capture agent.');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return { enabled: false };
  }
  // Accounts (with grants) come first on every `on`, also when the agent is already loaded, so an
  // upgrade that adds a capture provider gets its account.
  const configuration = { SPAR_HUB_DIR: prepareCaptureAccounts() };
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) if (process.env[key]) configuration[key] = path.resolve(process.env[key]);
  const agyPath = agentPath();
  if (agyPath) configuration.PATH = agyPath;
  const program = tickProgram();
  const environment = Object.entries(configuration).map(([key, value]) => '<key>' + key + '</key>' + string(value)).join('');
  const plist = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
    '<key>Label</key>' + string(label) +
    '<key>ProgramArguments</key><array>' + program.map(string).join('') + '</array>' +
    '<key>EnvironmentVariables</key><dict>' + environment + '</dict>' +
    '<key>StartInterval</key><integer>300</integer><key>RunAtLoad</key><true/></dict></plist>\n';
  if (loaded()) {
    let current = null;
    try { current = fs.readFileSync(file, 'utf8'); } catch { /* missing: rewrite it */ }
    if (current === plist) return { enabled: true, interval_seconds: 300 };
    // An agent loaded from an older plist (no agy PATH, another Node) is reloaded from the new one.
    if (launchctl('bootout', domain + '/' + label) !== 0) throw new Error('Could not unload the history capture agent to update it.');
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = file + '.' + process.pid;
  fs.writeFileSync(temp, plist, { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temp, file); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  let started = false;
  let failure;
  try { started = launchctl('bootstrap', domain, file) === 0; }
  catch (error) { failure = error; }
  // A refused or timed-out load can still leave the agent loaded, for example when another spar
  // loaded it a moment earlier. Then it is on, and its plist stays.
  if (!started) {
    try { started = loaded(); } catch { /* not known to be loaded */ }
  }
  if (!started) {
    // A plist left in LaunchAgents would be loaded at the next login, so a failed load removes it.
    // If the file cannot be removed, the load failure is still the error to report.
    try { fs.rmSync(file, { force: true }); } catch { /* reported below */ }
    throw failure ?? new Error('Could not load the history capture agent in this macOS login session.');
  }
  return { enabled: true, interval_seconds: 300 };
}

// launchd starts the tick with only the system folders on PATH. When agy is installed, the agent gets
// agy's folder and Node's folder too, after the system folders so a user-writable folder cannot
// shadow a system tool. agy is found the way capture starts it (cliLaunch).
const SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
function agentPath() {
  let launch;
  try { launch = require('../run').cliLaunch('agy'); } catch { return null; }
  const agy = launch?.command;
  if (!agy || !path.isAbsolute(agy)) return null;
  return [...new Set([...SYSTEM_PATH, path.dirname(agy), path.dirname(process.execPath)])].join(':');
}

// Creates any missing capture-<provider> account. A new one gets the grants the other capture
// accounts already have, so a provider added by an upgrade captures where the others do.
function prepareCaptureAccounts() {
  const db = openHub();
  let database;
  try {
    database = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
    transaction(db, () => {
      const added = [];
      for (const provider of CAPTURE_PROVIDERS) {
        const account = db.prepare('SELECT provider FROM provider_accounts WHERE label = ?').get('capture-' + provider);
        if (!account) added.push(addAccount(db, provider, 'capture-' + provider));
        else if (account.provider !== provider) throw new Error('A capture account label is already in use.');
      }
      const labels = CAPTURE_PROVIDERS.map(provider => 'capture-' + provider);
      const grants = db.prepare(`SELECT DISTINCT g.project_id FROM access_grants g JOIN provider_accounts a
        ON a.id = g.provider_account_id WHERE a.label IN (${labels.map(() => '?').join(', ')})`).all(...labels);
      for (const id of added) for (const { project_id } of grants) grant(db, id, project_id);
    });
  } finally { db.close(); }
  return path.dirname(database);
}

function tickProgram() {
  const cli = path.resolve(__dirname, '../../bin/spar.js');
  const sqliteFlag = '--experimental-sqlite';
  const sessionFlags = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\s+/)].includes(sqliteFlag) ? [sqliteFlag] : [];
  return [process.execPath, ...sessionFlags, cli, 'history', 'autocapture', 'tick'];
}

const tickDirectories = {
  'hub-dir': 'SPAR_HUB_DIR',
  'claude-config': 'CLAUDE_CONFIG_DIR',
  'codex-home': 'CODEX_HOME'
};

function validateTickDirectory(flag, value) {
  if (!path.isAbsolute(value) || (process.platform === 'win32' && path.parse(value).root.length === 1) ||
      !fs.statSync(value, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`--${flag} must point to an existing absolute directory.`);
  }
}

// Encode a Windows argv element for CreateProcess. Task Scheduler passes one
// Arguments string, but neither it nor conhost invokes a command shell.
function windowsArgument(value) {
  const escaped = value.replace(/(\\*)"/g, (_, slashes) => slashes + slashes + '\\"');
  return '"' + escaped.replace(/\\+$/, slashes => slashes + slashes) + '"';
}

function windowsSqliteFlag(version) {
  const [major, minor] = version.split('.').map(Number);
  return (major === 22 && minor >= 5 && minor < 13) || (major === 23 && minor < 4);
}

function taskXml(conhost, args, sid, registration) {
  const start = new Date(Date.now() + 300_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${xml(registration)}</Description></RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition><Interval>PT5M</Interval></Repetition>
      <StartBoundary>${xml(start)}</StartBoundary>
    </TimeTrigger>
  </Triggers>
  <Principals><Principal id="CaptureUser">
    <UserId>${xml(sid)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>
  </Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <ExecutionTimeLimit>PT4M</ExecutionTimeLimit><StartWhenAvailable>true</StartWhenAvailable>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><WakeToRun>false</WakeToRun>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="CaptureUser"><Exec>
    <Command>${xml(conhost)}</Command><Arguments>${xml(args)}</Arguments>
  </Exec></Actions>
</Task>
`;
}

function windowsAutocapture(action, run, firstTick) {
  // A task that already matches is turned on without opening the hub, so ask first.
  if (action === 'on' && !sqlite()) throw new Error(nodeRequired);
  const root = process.env.SystemRoot;
  if (!/^[a-z]:[\\/]/i.test(root || '')) throw new Error('Windows autocapture requires an absolute SystemRoot.');
  const system = file => path.win32.join(root, 'System32', file);
  const call = (file, args) => run(system(file), args, {
    windowsHide: true, shell: false, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe']
  });
  const identity = call('whoami.exe', ['/User', '/FO', 'CSV', '/NH']);
  // Match one headerless CSV record. Ignore the account name, which can contain
  // doubled quotes, commas or characters lost in the console code page.
  const sid = !identity.error && identity.status === 0 &&
    /^"(?:[^"\r\n]|"")*","(S-1-\d+(?:-\d+)+)"\r?\n?$/.exec(String(identity.stdout))?.[1];
  if (!sid) throw new Error('Could not identify the current Windows account.');
  const hub = path.resolve(process.env.SPAR_HUB_DIR || path.join(os.homedir(), '.spar', 'hub'));
  // Windows paths are case-insensitive, so the task name and the action fingerprint
  // both hash a case-folded form. Different casing of the same path then matches.
  const fold = value => value.toLowerCase();
  const hash = createHash('sha256').update(sid + '\0' + fold(hub)).digest('hex').slice(0, 16);
  const name = '\\spar\\history-autocapture-' + hash;
  const schedule = (verb, ...args) => {
    const result = call('schtasks.exe', [verb, '/TN', name, ...args]);
    if (result.error) throw new Error(`Could not run Task Scheduler ${verb} for ${name} (${result.error.code}).`);
    return result;
  };
  const missing = result => [0x80070002, 0x80070003].includes(result.status >>> 0);
  const failed = verb => new Error(`Task Scheduler could not ${verb} ${name}.`);
  const query = () => {
    const result = schedule('/Query', '/XML', '/HRESULT');
    if (missing(result)) return null;
    if (result.status !== 0) throw failed('query');
    const bytes = Buffer.from(result.stdout);
    const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe || bytes[1] === 0;
    return bytes.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
  };
  const remove = () => {
    const result = schedule('/Delete', '/F');
    if (result.status !== 0 && query() !== null) throw failed('remove');
  };
  const definition = query();
  if (action === 'off') {
    if (definition !== null) remove();
    return { enabled: false };
  }
  const settings = definition?.match(/<Settings>\s*([\s\S]*?)<\/Settings>/)?.[1];
  if (definition !== null && settings === undefined) throw new Error('Task Scheduler returned invalid task settings.');
  const enabled = definition !== null && !/<Enabled>\s*(?:false|0)\s*<\/Enabled>/.test(settings);
  const cli = path.resolve(__dirname, '../../bin/spar.js');
  const program = [process.execPath];
  if (windowsSqliteFlag(process.versions.node)) program.push('--experimental-sqlite');
  const directories = ['--hub-dir', hub];
  for (const [flag, key] of Object.entries(tickDirectories).slice(1)) {
    if (process.env[key]) directories.push('--' + flag, path.resolve(process.env[key]));
  }
  program.push(cli, 'history', 'autocapture', 'tick', ...directories);
  const conhost = system('conhost.exe');
  const args = '--headless ' + program.map(windowsArgument).join(' ');
  const fingerprint = createHash('sha256').update(JSON.stringify([fold(conhost), fold(args)])).digest('hex');
  // Status and the failed-create rollback read the Description with the same tolerant parse.
  const describe = text => text?.match(/<Description>\s*(spar history autocapture ([a-f0-9]{64}) [a-f0-9-]+ ([A-Za-z0-9_-]+) ([A-Za-z0-9_-]+))\s*<\/Description>/);
  const description = describe(definition);
  const missingPaths = description ? ['node', 'spar'].flatMap((kind, index) => {
    const file = Buffer.from(description[index + 3], 'base64url').toString('utf8');
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? [] : [{ kind, path: file }];
  }) : [];
  const actionMatches = description?.[2] === fingerprint;
  if (action === 'status') {
    const repetition = definition?.match(/<Repetition>\s*<Interval>\s*PT(?:(\d+)M)?(?:(\d+)S)?\s*<\/Interval>/);
    if (definition !== null && !repetition?.slice(1).some(Boolean)) {
      throw new Error('Task Scheduler returned an invalid history capture interval.');
    }
    const interval_seconds = definition === null ? 300 : Number(repetition[1] || 0) * 60 + Number(repetition[2] || 0);
    return {
      installed: definition !== null, enabled, interval_seconds, task_name: name,
      action_matches: definition === null ? null : actionMatches, missing_paths: missingPaths,
      console_note: 'Check for console flash on a real Windows PC. Windows Terminal as the default terminal may still flash.'
    };
  }
  const success = { enabled: true, interval_seconds: 300, task_name: name };
  const started = () => {
    if (!firstTick) return success;
    let tickStatus = 'failed';
    try { if (firstTick(directories) === 0) tickStatus = 'completed'; }
    catch { /* registration succeeded even if capture could not start */ }
    return { ...success, first_tick: tickStatus };
  };
  if (definition !== null) {
    if (!actionMatches || missingPaths.length) {
      throw new Error('The history capture task is stale. Run spar history autocapture off, then on.');
    }
    if (!enabled && schedule('/Change', '/ENABLE').status !== 0) throw failed('enable');
    return started();
  }

  for (let index = 2; index < directories.length; index += 2) {
    validateTickDirectory(directories[index].slice(2), directories[index + 1]);
  }
  prepareCaptureAccounts();
  // Keep the installed paths in ASCII for status even when schtasks loses Unicode.
  const paths = [process.execPath, cli].map(file => Buffer.from(file).toString('base64url')).join(' ');
  const registration = `spar history autocapture ${fingerprint} ${randomUUID()} ${paths}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-task-'));
  // Antivirus or indexing can briefly lock task.xml. Retry, and never let a leftover
  // temporary folder turn a registered task into a failed `on`.
  const removeTemp = () => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); return true; }
    catch { return false; }
  };
  try {
    // icacls takes one Sid:perm after each /grant:r switch.
    const grants = [sid, 'S-1-5-18', 'S-1-5-32-544'].flatMap(id => ['/grant:r', `*${id}:(OI)(CI)F`]);
    const acl = call('icacls.exe', [dir, '/inheritance:r', ...grants]);
    if (acl.error || acl.status !== 0) throw new Error('Could not make the history capture task XML private.');
    const file = path.join(dir, 'task.xml');
    fs.writeFileSync(file, '\uFEFF' + taskXml(conhost, args, sid, registration),
      { encoding: 'utf16le', flag: 'wx', mode: 0o600 });
    try {
      if (schedule('/Create', '/XML', file, '/F', '/HRESULT').status !== 0) throw failed('create');
    } catch (error) {
      // A timed-out create can register the task before schtasks exits.
      try {
        if (describe(query())?.[1] === registration) remove();
      } catch (cleanup) {
        throw new Error(`${error.message} Cleanup failed: ${cleanup.message}`);
      }
      throw error;
    }
  } catch (error) {
    if (!removeTemp()) error.message += ` The temporary folder ${dir} could not be removed.`;
    throw error;
  }
  const cleaned = removeTemp();
  const result = started();
  return cleaned ? result : { ...result, temp_dir_not_removed: dir };
}

function captureTick(runHub, args = []) {
  stopSwitch.check();
  const options = Object.fromEntries(Object.keys(tickDirectories).map(flag => [flag, { type: 'string' }]));
  const { values } = parseArgs({ args, options });
  const directories = Object.entries(values).map(([flag, value]) => {
    validateTickDirectory(flag, value);
    return [tickDirectories[flag], value];
  });
  const previous = directories.map(([key]) => [key, process.env[key]]);
  try {
    for (const [key, value] of directories) process.env[key] = value;
    return captureProviders(runHub);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function captureProviders(runHub) {
  if (process.platform === 'darwin') {
    for (const provider of ['gemini', 'codex', 'claude']) {
      try { require('../connector-recipes').connectorRefusal(provider); }
      catch { /* An unavailable safety check must not stop history capture. */ }
    }
  }
  let status = 0;
  // A tick after an upgrade that added a provider creates its account before capturing.
  let folder;
  try { folder = prepareCaptureAccounts(); } catch { status = 1; }
  for (const provider of CAPTURE_PROVIDERS) {
    stopSwitch.check();
    try {
      if (runHub(['history', 'capture', provider, '--as', 'capture-' + provider])) status = 1;
    } catch {
      status = 1;
    }
  }
  stopSwitch.check();
  // spar sync notify: a desktop notification for each newly paused chat sync. It never fails a capture.
  try { require('../websync-status').notify(); } catch { /* the notice still shows in spar doctor and connector replies */ }
  if (folder) {
    try {
      const db = openHubReadOnly(folder);
      try { require('./sync').scheduleSync(db, { detached: true }); }
      finally { db.close(); }
    } catch { status = 1; }
  }
  return status;
}

module.exports = { autocapture, captureTick, windowsArgument, windowsSqliteFlag, agentPath, prepareCaptureAccounts };
