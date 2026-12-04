'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openHub, addAccount, transaction } = require('./store');

const label = 'app.spar.history-autocapture';
const xml = value => value.replace(/[<>&"']/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]);
const string = value => '<string>' + xml(value) + '</string>';

function autocapture(action) {
  if (!['on', 'off', 'status'].includes(action)) throw new Error('Use spar history autocapture on, off or status.');
  if (process.platform !== 'darwin') throw new Error('History autocapture requires macOS.');
  const dir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  const file = path.join(dir, label + '.plist');
  const domain = 'gui/' + process.getuid();
  const launchctl = (...args) => {
    const result = spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 10_000 });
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
  if (loaded()) return { enabled: true, interval_seconds: 300 };
  const db = openHub();
  let database;
  try {
    database = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
    transaction(db, () => {
      for (const provider of ['claude-code', 'codex']) {
        const account = db.prepare('SELECT provider FROM provider_accounts WHERE label = ?').get('capture-' + provider);
        if (!account) addAccount(db, provider, 'capture-' + provider);
        else if (account.provider !== provider) throw new Error('A capture account label is already in use.');
      }
    });
  } finally { db.close(); }
  const cli = path.resolve(__dirname, '../../bin/spar.js');
  const sqliteFlag = '--experimental-sqlite';
  const sessionFlags = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\s+/)].includes(sqliteFlag) ? [sqliteFlag] : [];
  const program = [process.execPath, ...sessionFlags, cli, 'history', 'autocapture', 'tick'];
  const configuration = { SPAR_HUB_DIR: path.dirname(database) };
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) if (process.env[key]) configuration[key] = path.resolve(process.env[key]);
  const environment = Object.entries(configuration).map(([key, value]) => '<key>' + key + '</key>' + string(value)).join('');
  const plist = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
    '<key>Label</key>' + string(label) +
    '<key>ProgramArguments</key><array>' + program.map(string).join('') + '</array>' +
    '<key>EnvironmentVariables</key><dict>' + environment + '</dict>' +
    '<key>StartInterval</key><integer>300</integer><key>RunAtLoad</key><true/></dict></plist>\n';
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

function captureTick(runHub) {
  let status = 0;
  for (const provider of ['claude-code', 'codex']) {
    try {
      if (runHub(['history', 'capture', provider, '--as', 'capture-' + provider])) status = 1;
    } catch {
      status = 1;
    }
  }
  return status;
}

module.exports = { autocapture, captureTick };
