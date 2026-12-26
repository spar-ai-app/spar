'use strict';
const { clean, json } = require('../clean');

const { parseArgs } = require('node:util');
const { openHub, accountByLabel, transaction, typedProject } = require('./store');
const { initialize, runScope, historyScope, localAccount, runsEverywhere, setRunsEverywhere, saveEveryReply, setSaveEveryReply } = require('./runs');
const { alwaysPlayerPrefix, isBudgetPlayer } = require('./run-players');
const { legacyLive } = require('./run-leases');
const { matchDetails } = require('./matches');

// name is what a person typed. A caller that holds an ID passes it as options.projectId instead.
function changeRunGrant(db, command, accountId, name, scope, options = {}) {
  const project = typedProject(db, name, options.projectId);
  if (!options.allProjects && (!options.selectedProject || project.id !== options.selectedProject)) {
    throw new Error('Project is not selected in the private setup.');
  }
  const sql = command === 'grant' ? 'INSERT OR IGNORE INTO connector_permissions VALUES (?, ?, ?)' :
    'DELETE FROM connector_permissions WHERE account_id = ? AND project_id = ? AND scope = ?';
  db.prepare(sql).run(accountId, project.id, scope);
}

// --project-id stands in for the project, so its place in the list is left empty.
function takeProjectId(args) {
  if (!args.some(arg => /^--project-id(?:=|$)/.test(arg))) return { args };
  const { positionals: [account, ...rest], values } = parseArgs({ args, allowPositionals: true, options: { 'project-id': { type: 'string' } } });
  return { args: [account, undefined, ...rest], projectId: values['project-id'] };
}

function runOwner([command, ...typed]) {
  const { args, projectId } = ['grant', 'ungrant'].includes(command) ? takeProjectId(typed) : { args: typed };
  if (process.env.SPAR_PLAYER && !(['status', 'audit'].includes(command) || (command === 'guards' && !args.length) || (['everywhere', 'save-every-reply'].includes(command) && args.length === 1))) throw new Error('Only the owner can change run settings.');
  if (command === 'always-player' && /^(?:grok|xai)$/i.test(args[0]) && require('./run-players').ownsName(args[0].toLowerCase())) {
    const own = args[0].toLowerCase();
    throw new Error(`${own} is the name of your local player here. Use local:${own} for it. For Grok via Cursor, first rename yours: spar keys rename local ${own} <new-alias>.`);
  }
  if (['always-player', 'enable-api'].includes(command) && require('../players').subscriptionChoice(args[0]).id === 'grok') {
    const grok = require('../grok');
    const refusal = process.platform !== 'darwin' ? grok.refusal : command === 'enable-api' ? grok.keyRefusal : grok.connectorRefusal();
    if (refusal) throw new Error(refusal);
  }
  const lengths = { status: 0, guards: args.length, keep: args.length, probe: 1, pause: 0, resume: 0, approval: 1, grant: 3, ungrant: 3, everywhere: 2, 'save-every-reply': 2, approve: 1, audit: 1, 'enable-api': 3, 'disable-api': 1, 'always-player': 1 };
  if (!Object.hasOwn(lengths, command) || (args.length !== lengths[command] && !(command === 'audit' && args.length === 0) &&
      !(['everywhere', 'save-every-reply'].includes(command) && args.length === 1))) {
    throw new Error('Use spar runs guards, keep <days>|forever, probe <provider>, pause, resume, approval on|off, grant|ungrant <account> <project>|--project-id <id> <scope>, everywhere <account> [on|off], save-every-reply <account> [on|off], approve <plan-id>, audit <run-id>, enable-api <player> <provider> <cap-usd>, disable-api <player>, or always-player <id>|off.');
  }
  if (command === 'probe') return require('../connector-probe').runProbe(args[0]);
  if (command === 'keep') return require('./run-keep').keepCommand(args);
  if (command === 'guards' && args.length) require('./sync-pair').requireTerminal('spar runs guards', { rejectAiSession: true });
  const db = openHub();
  try {
    initialize(db);
    const [first, second, scope] = args;
    switch (command) {
      case 'status':
        require('./run-guards').status(db);
        console.log(require('./run-keep').describe(db));
        return 0;
      case 'guards':
        console.log(require('./run-guards').configure(db, args));
        return 0;
      case 'grant':
      case 'ungrant': {
        if (![runScope, historyScope].includes(scope)) throw new Error('Choose continuity:run or continuity:history:write.');
        changeRunGrant(db, command, accountByLabel(db, first).id, second, scope, { allProjects: true, projectId });
        break;
      }
      case 'everywhere': {
        if (second !== undefined && !['on', 'off'].includes(second)) throw new Error('Choose spar runs everywhere <account> on or off.');
        const account = accountByLabel(db, first);
        if (second === undefined) {
          // With no value, print the current setting. Remote accounts are always off.
          console.log(`Runs everywhere is ${runsEverywhere(db, account.id) ? 'on' : 'off'} for ${clean(account.label)}.`);
          return 0;
        }
        if (!localAccount(db, account.id)) {
          throw new Error('Remote connector accounts keep per-project grants. Use spar runs grant <account> <project> continuity:run.');
        }
        setRunsEverywhere(db, account.id, second === 'on');
        break;
      }
      case 'save-every-reply': {
        if (second !== undefined && !['on', 'off'].includes(second)) throw new Error('Choose spar runs save-every-reply <account> on or off.');
        const account = accountByLabel(db, first);
        if (second === undefined) {
          console.log(`Save after every reply is ${saveEveryReply(db, account.id) ? 'on' : 'off'} for ${clean(account.label)}.`);
          return 0;
        }
        setSaveEveryReply(db, account.id, second === 'on');
        break;
      }
      case 'pause':
        transaction(db, () => {
          db.prepare("INSERT OR IGNORE INTO connector_run_settings VALUES ('paused')").run();
          db.exec("UPDATE connector_runs SET cancel = 1 WHERE id IN (SELECT run_id FROM connector_run_leases WHERE resource = 'run')");
          const old = legacyLive(db);
          if (old) db.prepare('UPDATE connector_runs SET cancel = 1 WHERE id = ?').run(old.id);
        });
        break;
      case 'resume':
        db.prepare("DELETE FROM connector_run_settings WHERE key = 'paused'").run();
        break;
      case 'approval':
        if (!['on', 'off'].includes(first)) throw new Error('Choose approval on or off.');
        transaction(db, () => {
          db.exec("DELETE FROM connector_run_settings WHERE key = 'approval'; UPDATE connector_runs SET approved = 0 WHERE started IS NULL;");
          if (first === 'on') db.exec("INSERT INTO connector_run_settings VALUES ('approval')");
        });
        break;
      case 'approve':
        if (!db.prepare("UPDATE connector_runs SET approved = 1 WHERE id = ? AND started IS NULL").run(first).changes) {
          throw new Error('Unknown or started plan.');
        }
        break;
      case 'always-player': {
        // The plain name means the subscription everywhere, so it never sets the paid player here.
        if (require('./subscription-fable').isName(first)) {
          throw new Error('The always-player takes no plain name for Fable. Name the paid player in full: ' +
            `spar runs always-player ${require('./player-fit').fable} (billed to your Claude API budget).`);
        }
        const id = first;
        if (id !== 'off' && (!require('../players').validPlayer(id) ||
            (require('../api-keys').selectorProvider(id) && !isBudgetPlayer(id)))) {
          throw new Error('Choose a valid player ID or off.');
        }
        transaction(db, () => {
          db.prepare('DELETE FROM connector_run_settings WHERE key GLOB ?').run(alwaysPlayerPrefix + '*');
          db.prepare('INSERT INTO connector_run_settings VALUES (?)').run(alwaysPlayerPrefix + id);
        });
        if (id === 'grok') console.log(require('../grok').runNotice + ' ' + require('../grok').sharedNotice);
        break;
      }
      case 'enable-api': {
        const cap = Number(scope);
        if (!first.startsWith('openrouter:') || first === 'openrouter:openrouter/auto' ||
            !require('../players').validPlayer(first) || !/^[a-z0-9-]{1,80}$/.test(second) ||
            !/^\d+(?:\.\d{1,2})?$/.test(scope) || !Number.isFinite(cap) || cap <= 0) {
          throw new Error('Choose an OpenRouter model, a hosting provider slug and a positive USD key cap.');
        }
        db.prepare('INSERT OR REPLACE INTO connector_api_players VALUES (?, ?, ?)').run(first, second, cap);
        break;
      }
      case 'disable-api':
        db.prepare('DELETE FROM connector_api_players WHERE player = ?').run(first);
        break;
      case 'audit': {
        const visible = process.env.SPAR_PLAYER ? require('./quarantine').visibleRun() : '1';
        if (!first) {
          const rows = db.prepare(`SELECT r.id, r.project_id, r.account_id, r.started, m.raw_json FROM connector_runs r
            LEFT JOIN matches m ON m.id = r.id WHERE started IS NOT NULL AND ${visible} ORDER BY started DESC, r.id`).all();
          for (const { raw_json, ...row } of rows) {
            console.log(json({ ...row, ...(raw_json && { match: matchDetails(db, { id: row.id, raw_json }, -1, 0, Boolean(process.env.SPAR_PLAYER)) }) }));
          }
          if (process.env.SPAR_PLAYER) return 0;
          for (const { files, checkpoints, kind, checkpoint_id, account_id, ...entry } of db.prepare(`SELECT l.*, c.files, c.checkpoints,
              t.kind, t.checkpoint_id, a.account_id FROM history_release_log l
            LEFT JOIN history_release_counts c ON c.log_id = l.rowid
            LEFT JOIN history_release_targets t ON t.log_id = l.rowid
            LEFT JOIN history_release_accounts a ON a.log_id = l.rowid ORDER BY l.rowid`).all()) {
            if (files != null) Object.assign(entry, { files, checkpoints });
            if (kind != null) Object.assign(entry, { kind, ...(checkpoint_id != null && { checkpoint_id }), ...(account_id != null && { account_id }) });
            console.log(json({ history_release: entry }));
          }
          // Then every Allow given in a run access prompt, one line each.
          for (const entry of require('./run-access').accessLog(db)) console.log(json({ run_access: entry }));
          return 0;
        }
        const row = db.prepare(`SELECT * FROM connector_runs r WHERE r.id = ? AND ${visible}`).get(first);
        if (!row) throw new Error('Unknown connector run or plan.');
        const match = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(row.id);
        console.log(json({ ...row, plan: JSON.parse(row.plan), ...(match && { match: matchDetails(db, { id: row.id, ...match }, -1, 0, Boolean(process.env.SPAR_PLAYER)) }) }));
        return 0;
      }
    }
    console.log('Connector run settings updated.');
  } finally {
    db.close();
  }
  return 0;
}

module.exports = { runOwner, changeRunGrant };
