'use strict';

// spar_request_run_access: a local account whose owner turned runs everywhere off asks, with a
// native prompt on this computer, to turn it back on. Allow does exactly what
// `spar runs everywhere <account> on` does. Nothing else can be granted here.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { now, transaction, matchGrantedProject } = require('./store');
const { refuse, grantCommand, everywhereCommand, runsEverywhere, setRunsEverywhere, localAccount } = require('./runs');
const { redactor } = require('./matches');

const name = 'spar_request_run_access';
const promptSeconds = 60;
const hourlyLimit = 3;
// A prompt slot older than this belongs to a process that ended without clearing it.
const staleSlot = (promptSeconds + 30) * 1000;
const description = 'Ask the owner of this computer to turn spar runs back on for this connection, in every project and in chats with no project. ' +
  'The owner answers in a prompt on this computer. Give a short reason; it is shown to the owner as quoted text.';
const reasonField = { type: 'string', minLength: 1, maxLength: 500, description: 'Why this chat needs runs, in one or two sentences.' };
const inputSchema = { type: 'object', additionalProperties: false, required: ['reason'], properties: { reason: reasonField } };
const remoteSchema = {
  type: 'object', additionalProperties: false, required: ['reason'],
  properties: { project: { type: 'string', minLength: 1, maxLength: 4096, description: 'Project name or canonical ID.' }, reason: reasonField }
};

function initialize(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS connector_access_requests (account_id TEXT NOT NULL, asked_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS connector_access_prompt (slot INTEGER PRIMARY KEY CHECK(slot = 1), started TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS connector_access_log (account_id TEXT NOT NULL, account TEXT NOT NULL, at TEXT NOT NULL, event TEXT NOT NULL);
  `);
}

// For spar runs audit: every time the owner chose Allow in a prompt, oldest first.
function accessLog(db) {
  initialize(db);
  return db.prepare('SELECT account_id, account, at, event FROM connector_access_log ORDER BY at, rowid').all();
}

// Projects whose history this account can read.
const historyProjects = db => db.prepare(`SELECT p.id, p.name FROM projects p
  JOIN access_grants g ON g.project_id = p.id WHERE g.provider_account_id = ?`);

// Listed only for a local account whose owner turned runs everywhere off. Never for remote accounts.
const canRequest = (db, accountId) => localAccount(db, accountId) && !runsEverywhere(db, accountId);

// One line of plain text: no control, format (including bidi) or separator characters, no double
// quotes, bounded.
function plain(value, max) {
  const flat = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/"/g, '\'').replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '...' : flat;
}

function promptText(label, reason, windows) {
  return [
    `"${plain(label, 120)}" asks to turn spar runs back on in every project and in chats with no project.`,
    '',
    'Reason given by the chat (untrusted text written by the AI model, not by spar):',
    `"${plain(reason, 300)}"`,
    '',
    'Allow lets this account start spar runs in every project, the same as spar runs everywhere on. It grants nothing else.',
    ...(windows ? ['', 'Choose Yes to allow or No to refuse.'] : [])
  ].join('\n');
}

// The text is passed as an argument, never as script, so nothing in it can run.
const appleScript = [
  'on run argv',
  `display dialog (item 1 of argv) with title "spar" buttons {"Don't Allow", "Allow"} default button "Don't Allow" ` +
    `cancel button "Don't Allow" with icon caution giving up after ${promptSeconds}`,
  'end run'
];
const osascriptArgs = text => [...appleScript.flatMap(line => ['-e', line]), text];

// Resolves to 'allow', 'decline', 'timeout' or 'unavailable'.
function ask(command, args, options, read, stops) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], ...options }); }
    catch { resolve('unavailable'); return; }
    let out = '';
    let err = '';
    let interrupted;
    const kill = () => { try { child.kill(); } catch { /* already gone */ } };
    const cancel = () => { interrupted = 'decline'; kill(); };
    const guard = setTimeout(() => { interrupted = 'timeout'; kill(); }, (promptSeconds + 10) * 1000);
    stops?.add(cancel);
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', () => {});
    child.on('close', code => {
      clearTimeout(guard);
      stops?.delete(cancel);
      resolve(interrupted ?? read(code, out, err));
    });
  });
}

function readAppleScript(code, out, err) {
  if (code === 0) {
    if (/gave up:true/.test(out)) return 'timeout';
    return /^button returned:Allow,/m.test(out) ? 'allow' : 'decline';
  }
  // The cancel button (Don't Allow) ends the script with error -128.
  return code === 1 && /\(-128\)/.test(err) ? 'decline' : 'unavailable';
}

function readPopup(code, out) {
  if (code !== 0) return 'unavailable';
  const answer = out.trim();
  return answer === '6' ? 'allow' : answer === '7' ? 'decline' : answer === '-1' ? 'timeout' : 'unavailable';
}

function applePrompt(text, stops, command = '/usr/bin/osascript', args = []) {
  return ask(command, [...args, ...osascriptArgs(text)], {}, readAppleScript, stops);
}

// Returns a function that shows the prompt, or null when this computer has no prompt spar can show.
function promptFor(label, reason, stops) {
  if (process.platform === 'darwin') {
    return () => applePrompt(promptText(label, reason), stops);
  }
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot;
    if (!root || !/^[a-z]:[\\/]/i.test(root)) return null;
    const shell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // 4 Yes and No, 48 warning icon, 256 No is the default, 4096 on top of other windows. Popup
    // returns 6 for Yes, 7 for No and -1 when the time runs out. The text comes from an environment
    // variable, so nothing in it is read as script.
    const script = "$ProgressPreference='SilentlyContinue'; " +
      'if (-not [Environment]::UserInteractive) { exit 1 }; ' +
      '$shell = New-Object -ComObject WScript.Shell; ' +
      `Write-Output $shell.Popup($env:SPAR_RUN_ACCESS_TEXT, ${promptSeconds}, 'spar', 4 + 48 + 256 + 4096)`;
    const env = { SPAR_RUN_ACCESS_TEXT: promptText(label, reason, true) };
    for (const key of ['SystemRoot', 'windir', 'TEMP', 'TMP', 'USERPROFILE']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    return () => ask(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env }, readPopup, stops);
  }
  return null;
}

const textResult = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

// The local tool, for spar mcp on this computer.
// hangup is aborted when the chat app closes its end. The prompt is then closed and Allow grants nothing.
function localRunAccessTool(db, account, { stops, hangup, runAccessPrompt = promptFor } = {}) {
  initialize(db);
  return {
    description, inputSchema, richContent: true,
    async generate({ reason }) {
      if (!localAccount(db, account.id)) throw refuse('Remote connector accounts cannot request run access. Ask the owner to run: ' +
        grantCommand(account.label, '<project-id>'));
      if (runsEverywhere(db, account.id)) {
        return textResult({ runs_everywhere: true, message: 'Runs are already on in every project for this connection.' });
      }
      const command = everywhereCommand(account.label);
      // The prompt registers its cancel here, so both a server stop and a hangup can close it.
      const promptStops = new Set();
      const both = { add: cancel => { stops?.add(cancel); promptStops.add(cancel); },
        delete: cancel => { stops?.delete(cancel); promptStops.delete(cancel); } };
      const show = runAccessPrompt(account.label, reason, both);
      if (!show) throw refuse(`spar cannot show a prompt on this computer. Ask the owner to run: ${command}`);
      const started = now();
      transaction(db, () => {
        const slot = db.prepare('SELECT started FROM connector_access_prompt WHERE slot = 1').get();
        if (slot && Date.now() - Date.parse(slot.started) < staleSlot) {
          throw refuse('The owner is already answering a run access prompt. Wait for that answer, then try again.');
        }
        db.prepare('DELETE FROM connector_access_requests WHERE asked_at < ?').run(new Date(Date.now() - 60 * 60 * 1000).toISOString());
        const asked = db.prepare('SELECT count(*) AS total FROM connector_access_requests WHERE account_id = ?').get(account.id).total;
        if (asked >= hourlyLimit) {
          throw refuse(`This connection already asked ${hourlyLimit} times in the last hour. Try again later, or ask the owner to run: ${command}`);
        }
        db.prepare('INSERT INTO connector_access_requests VALUES (?, ?)').run(account.id, started);
        db.prepare('INSERT OR REPLACE INTO connector_access_prompt VALUES (1, ?)').run(started);
      });
      let answer;
      const close = () => { for (const cancel of promptStops) cancel(); };
      hangup?.addEventListener('abort', close);
      try {
        // The chat app may have closed while the slot was taken.
        answer = hangup?.aborted ? 'decline' : await show();
        if (hangup?.aborted) answer = 'decline';
      } finally {
        hangup?.removeEventListener('abort', close);
        db.prepare('DELETE FROM connector_access_prompt WHERE slot = 1 AND started = ?').run(started);
      }
      if (answer === 'unavailable') throw refuse(`spar could not show a prompt on this computer. Ask the owner to run: ${command}`);
      if (answer !== 'allow') {
        return textResult({ runs_everywhere: false, message: answer === 'timeout'
          ? `The owner did not answer within ${promptSeconds} seconds, so the request was declined. Runs stay off.`
          : 'The owner declined. Runs stay off.' });
      }
      transaction(db, () => {
        // Checked again: the owner may have removed the account while the prompt was open.
        if (!localAccount(db, account.id)) throw refuse('This connection no longer exists.');
        setRunsEverywhere(db, account.id, true);
        db.prepare("INSERT INTO connector_access_log VALUES (?, ?, ?, 'allowed by prompt')").run(account.id, account.label, now());
      });
      return textResult({ runs_everywhere: true,
        message: `The owner allowed it. Runs are on in every project and in chats with no project on this connection (${account.label}).` });
    }
  };
}

// Only suggest a command for a project this connection can see.
// The whole refusal is masked, and the mask can hide the rest of a line: the command comes first and the
// project's name last.
function remoteRunAccessTool(db, account) {
  return {
    description, inputSchema: remoteSchema, unlisted: true,
    run({ project }) {
      let row;
      try { row = matchGrantedProject(historyProjects(db), project, account.id); } catch { row = undefined; }
      if (!row) throw refuse('Remote connections cannot request run access. Ask the owner to grant access using the project ID.');
      throw refuse('Remote connections cannot request run access. Runs for them are turned on per project by the owner. ' +
        `Ask the owner to run: ${grantCommand(account.label, row.id)}\nProject: "${redactor()(row.name)}"`);
    }
  };
}

module.exports = { runAccessName: name, accessLog, localRunAccessTool, remoteRunAccessTool, canRequest, promptText, osascriptArgs, applePrompt };
