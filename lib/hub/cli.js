'use strict';
const stopSwitch = require('../stop');
const { clean, json } = require('../clean');

const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { sqlite, nodeRequired, openHub, openHubReadOnly, whenUnlocked, transaction, addAccount, addProject, accountByLabel, typedProject, grant } = require('./store');
const { importCanonical } = require('./import');
const { saveAlias, changeAlias } = require('./aliases');
const { apart: searchApart } = require('./search-process');
const { createCheckpoint, resumeContext, setCrossAccountResume } = require('./continuity');

// The commands of a chat sync sign-in and the match reads. They wait for a locked hub before they look
// anything up, so an account or project is found only once, and then for each write.
const patient = new Set(['account add', 'account list', 'account attachments-missing', 'grant', 'grant revoke',
  'history matches', 'history match', 'history show']);

const search = { args: ['query'], required: ['as'], optional: ['project', 'project-id', 'provider', 'account', 'since', 'until', 'limit'] };

const commands = {
  'hub sync init': { args: ['shared-folder'], optional: ['key-file'], flags: ['recovery'] },
  'hub sync join': { args: ['shared-folder'], optional: ['key-file'], flags: ['replace'] },
  'hub sync pair': { args: ['request-id'] },
  'hub sync restore': { args: ['shared-folder'], optional: ['key-file'] },
  'hub sync rotate': { args: ['new-shared-folder'], optional: ['key-file'], flags: ['recovery', 'keep-old-key'] },
  'hub sync leave': { args: [], flags: ['yes'] },
  'hub sync compact': { args: [] },
  'hub sync now': { args: [] },
  'hub sync status': { args: [] },
  'hub sync off': { args: [] },
  'hub sync on': { args: [] },
  'hub init': { args: [] },
  'hub status': { args: [] },
  'hub rebuild-index': { args: [] },
  'hub compact': { args: [] },
  'hub redact': { args: [], flags: ['dry-run'] },
  'hub export': { args: ['file'] },
  'account add': { args: ['provider', 'label'] },
  'account remove': { args: ['label'] },
  'account list': { args: [] },
  'account attachments-missing': { args: ['label'], optional: ['limit', 'after'], flags: ['json'] },
  'project folder add': { args: ['project', 'path'], optional: ['project-id'] },
  'project folder list': { args: ['project'], optional: ['project-id'] },
  'project folder remove': { args: ['project', 'path'], optional: ['project-id'] },
  'project files scan': { args: ['project'], optional: ['project-id'] },
  'project add': { args: ['name'] },
  grant: { args: ['account-label', 'project-name|global'], optional: ['project-id'] },
  'history capture': {
    args: ['claude-code|codex|gemini'], required: ['as'], optional: ['config-dir', 'project-id'], lists: ['map', 'exclude']
  },
  'history import': { args: ['file.jsonl'], optional: ['as'] },
  'history status': { args: [] },
  'history standing': { args: ['on|off', 'source'] },
  'history release': { args: ['id'], optional: ['source', 'checkpoint', 'account'], flags: ['yes', 'messages-only'] },
  'history show': { args: ['id'], optional: ['checkpoint'] },
  'history matches': { args: [] },
  'history match': { args: ['id'], optional: ['outcome'], flags: ['delete', 'confirm'] },
  'history delete': { args: [], required: ['conversation'] },
  'grant revoke': { args: ['account-label', 'project-name|global'], optional: ['project-id'] },
  'memory delete': { args: ['id'] },
  'memory correct': { args: ['id', 'new-text'] },
  'memory verify': { args: ['id'] },
  'memory reject': { args: ['id'] },
  'history search': search,
  'history resume': { args: ['chat-name'], optional: ['conversation', 'project', 'project-id', 'budget-chars', 'view'] },
  'history cross-account-resume': { args: ['account-label', 'on|off'] },
  'memory search': search,
  'alias add': { args: ['name', 'other-name'] },
  'alias list': { args: [] },
  'alias verify': { args: ['id'] },
  'alias remove': { args: ['id'] },
  'checkpoint save': {
    args: [], required: ['as', 'project', 'objective'], optional: ['project-id', 'conversation'],
    lists: ['completed', 'decisions', 'facts', 'open-issues', 'next-actions', 'files', 'source-refs']
  },
  resume: { args: [], required: ['as', 'project'], optional: ['project-id', 'conversation', 'budget-chars', 'view'] }
};

async function interactiveSync(command, first, values, print) {
  const pairing = require('./sync-pair');
  const db = whenUnlocked(openHub);
  try {
    if (command === 'hub sync join') {
      print(await pairing.join(db, first, { keyFile: values['key-file'], replace: values.replace }));
    } else if (command === 'hub sync pair') {
      await pairing.pair(db, first);
    } else {
      const io = pairing.terminal();
      try {
        const code = await io.secret('Enter the paper recovery code: ');
        print(require('./sync').restore(db, first, code, { keyFile: values['key-file'] }));
      } finally { io.close(); }
    }
    return 0;
  } finally { db.close(); }
}

function messageNotice(before, target) {
  const count = before.files.size;
  process.stderr.write(`For ${target}, release ${before.messages.size} message${before.messages.size === 1 ? '' : 's'}?\n` +
    `${count} attachment${count === 1 ? ' stays' : 's stay'} held.\n` +
    'The message count includes any file entries. Text from held files stays hidden.\n' +
    'Every player and app with access to these chats can read the shared text.\n' +
    'The owner must approve synced messages on each computer.\n' +
    'There is no undo command.\n');
}

async function confirmRelease(conversation, source, output, checkpointOnly, messagesOnly) {
  if (process.env.SPAR_PLAYER) throw new Error('Only the owner can release history.');
  if (!process.stdin.isTTY) throw new Error('Release history in an interactive terminal.');
  const db = openHub();
  const q = require('./quarantine');
  try {
    const before = q.preview(db, conversation, source, checkpointOnly, null, messagesOnly);
    if (!before.exists) throw new Error(checkpointOnly ? 'No held checkpoint with that ID.' : 'Unknown conversation or history source.');
    if (messagesOnly && !before.messages.size) {
      output('No held messages to release.');
      return 0;
    }
    const io = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stderr });
    // A checkpoint can share a chat's ID. Only the selector, or the lack of a chat, makes it the target.
    const kind = q.checkpointTarget(db, conversation, before, checkpointOnly) ? 'checkpoint ' : 'conversation ';
    const target = source ? 'source ' + JSON.stringify(source) : kind + JSON.stringify(conversation);
    try {
      if (messagesOnly) messageNotice(before, target);
      else for (const file of before.files.values()) process.stderr.write('Attachment ' + JSON.stringify(file.name) + '\n');
      const summary = checkpointOnly ? `${before.checkpoints.size} checkpoint` :
        `${before.messages.size} messages and ${before.files.size} attachments` +
        (before.checkpoints.size ? ' and ' + before.checkpoints.size + ' checkpoints' : '');
      const answer = await io.question(messagesOnly ? 'Type release to confirm: ' : `Allow player recall for ${target}?\n${summary}. Type release to confirm: `);
      if (answer !== 'release') throw new Error('History release cancelled.');
    } finally { io.close(); }
    const result = q.release(db, conversation, source, before, checkpointOnly);
    output(JSON.stringify(result));
    if (result.changed) output(`${result.changed} arrived or changed meanwhile and stay held`);
  } finally { db.close(); }
  return 0;
}

async function confirmStanding(state, source, output) {
  if (state !== 'on' && state !== 'off') throw new Error('Use spar history standing on <source> or spar history standing off <source>.');
  if (process.env.SPAR_PLAYER) throw new Error('Only the owner can change release on arrival.');
  if (require('./sync-pair').inAiSession()) throw new Error('Run this in your own terminal, not inside an AI session.');
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('Change release on arrival in an interactive terminal.');
  const standing = require('./standing');
  if (!standing.sources.includes(source)) throw new Error('Unknown history source. Choose one of: ' + standing.sources.join(', '));
  if (state === 'on') {
    const io = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = await io.question(`From now on every new or edited message from ${source} can be read by every player and app that has access to its chat, without asking you again. Older held messages and all files stay held. Type enable ${source} to confirm: `);
      if (answer !== 'enable ' + source) throw new Error('Nothing changed.');
    } finally { io.close(); }
  }
  const db = openHub();
  try {
    standing.set(db, source, state === 'on');
    output(state === 'on' ? `New messages from ${source} are now released when they arrive.` : `New messages from ${source} are held again. Already released messages stay released.`);
  } finally { db.close(); }
  return 0;
}

// Releases every app chat an account holds that has no record of who saved it. --yes is for the owner's scripts.
async function releaseAccount(label, yes, output, messagesOnly) {
  if (process.env.SPAR_PLAYER) throw new Error('Only the owner can release history.');
  if (require('./sync-pair').inAiSession()) throw new Error('Run this release in your own terminal, not inside an AI session.');
  if (!yes && !process.stdin.isTTY) throw new Error('Release history in an interactive terminal or pass --yes.');
  const db = openHub();
  const q = require('./quarantine');
  try {
    const account = accountByLabel(db, label);
    // The release covers exactly this list, so the question counts from it too.
    const before = transaction(db, () => q.preview(db, null, null, false, account.id, messagesOnly), true);
    if (!before.chats.size) {
      output(messagesOnly ? 'No held messages to release.' : `No hidden app chats for ${JSON.stringify(account.label)}.`);
      return 0;
    }
    const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
    const target = `${plural(before.chats.size, 'saved app chat')} of ${JSON.stringify(account.label)}`;
    if (messagesOnly) {
      messageNotice(before, target);
    } else {
      const waiting = [[before.messages.size, 'message'], [before.files.size, 'attachment']]
        .filter(([count]) => count).map(([count, noun]) => plural(count, noun)).join(', ');
      for (const file of before.files.values()) process.stderr.write('Attachment ' + JSON.stringify(file.name) + '\n');
      process.stderr.write(`${target} (${waiting}). `);
    }
    process.stderr.write('spar cannot be sure this account saved all of it.\n');
    if (!yes) {
      const io = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await io.question(messagesOnly ? 'Type release to confirm: ' : 'Allow recall by players and every app with access to these chats? Type release to confirm: ');
        if (answer !== 'release') throw new Error('History release cancelled.');
      } finally { io.close(); }
    }
    const result = q.release(db, null, null, before, false, account.id);
    output(JSON.stringify(result));
    if (result.changed) output(`${result.changed} arrived or changed meanwhile and stay held`);
  } finally { db.close(); }
  return 0;
}

async function confirmLeave(output) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Run spar hub sync leave in a terminal or pass --yes.');
  }
  const io = require('./sync-pair').terminal();
  try {
    const answer = await io.ask('Remove this device from sync and delete its stored sync keys? [y/N] ');
    if (!/^y(?:es)?$/i.test(answer.trim())) {
      output('Sync leave cancelled.');
      return 0;
    }
  } finally { io.close(); }
  return runHub(['hub', 'sync', 'leave', '--yes'], output);
}

function removeAccount(db, label) {
  if (process.env.SPAR_PLAYER) throw new Error('Account removal refused. Nothing was removed.');
  return transaction(db, () => {
    const { id, provider, label: stored } = accountByLabel(db, label);
    if (provider === 'remote') {
      throw new Error('This account belongs to a remote chat app. Use spar remote revoke <client> instead.');
    }

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name);
    const references = db.prepare('SELECT "from" AS col FROM pragma_foreign_key_list(?) WHERE "table" = ? COLLATE NOCASE');
    const quote = name => '"' + name.replaceAll('"', '""') + '"';
    const data = [];
    for (const table of tables) {
      if (table === 'access_grants') continue;
      const columns = new Set(references.all(table, 'provider_accounts').map(row => row.col));
      // These connector records store account IDs without foreign key constraints.
      if (['connector_runs', 'connector_access_requests', 'connector_access_log',
          'mailbox_roles'].includes(table)) columns.add('account_id');
      if (!columns.size) continue;
      const where = [...columns].map(column => quote(column) + ' = ?').join(' OR ');
      const { n } = db.prepare(`SELECT count(*) AS n FROM ${quote(table)} WHERE ${where}`).get(...Array(columns.size).fill(id));
      if (n) data.push(`${table}: ${n}`);
    }
    if (data.length) throw new Error(`Account "${label}" still has data (${data.join(', ')}). Nothing was removed.`);

    const grants = db.prepare('DELETE FROM access_grants WHERE provider_account_id = ?').run(id);
    // The cross-account resume switch is a permission kept as a setting key, so it goes with the grants.
    if (tables.includes('connector_run_settings')) {
      db.prepare('DELETE FROM connector_run_settings WHERE key = ?').run('cross-account-resume:' + id);
    }
    // Rows of pieces that another account holds now. Without them those pieces stay hidden.
    db.prepare('DELETE FROM saved_by WHERE account_id = ?').run(id);
    db.prepare('DELETE FROM provider_accounts WHERE id = ?').run(id);
    const clear = table => tables.includes(table) &&
      db.prepare(`DELETE FROM ${table} WHERE entity = 'provider_accounts' AND id = ?`).run(id).changes > 0;
    const synced = clear('sync_versions');
    clear('sync_outbox');
    return { removed: true, id, label: stored, grants_removed: grants.changes, synced };
  });
}

// Opens the hub when no other spar holds it, and says which lock it waits for. A lock taken later is waited
// for inside SQLite, without a notice.
function openPatient(open, probe) {
  return whenUnlocked(() => {
    const db = open();
    try {
      db.exec(probe);
      db.exec('PRAGMA busy_timeout = 120000');
      return db;
    } catch (error) { db.close(); throw error; }
  });
}

function runHub(argv, output = console.log) {
  if (argv[0] === 'history' && (argv[1] === 'capture' ||
      (argv[1] === 'autocapture' && ['tick', 'on'].includes(argv[2])))) stopSwitch.check();
  if (argv[0] === 'history' && argv[1] === 'autocapture') {
    const { autocapture, captureTick } = require('./autocapture');
    if (argv[2] === 'tick') return captureTick(runHub, argv.slice(3));
    if (argv.length !== 3) throw new Error('Use spar history autocapture on, off or status.');
    const firstTick = args => captureTick(command => runHub(command, () => {}), args);
    output(JSON.stringify(autocapture(argv[2], { firstTick })));
    return 0;
  }
  const projectFiles = argv[0] === 'project' && ['folder', 'files'].includes(argv[1]);
  // An account can be called revoke: "grant revoke Garden" and "grant revoke --project-id <id>" are grants to it.
  const revokes = argv[1] === 'revoke' && argv.length !== 3 && !(argv.length === 4 && argv[2] === '--project-id');
  const commandLength = (projectFiles || (argv[0] === 'hub' && argv[1] === 'sync')) ? 3 : (argv[0] === 'resume' || (argv[0] === 'grant' && !revokes)) ? 1 : 2;
  const command = argv.slice(0, commandLength).join(' ');
  const spec = commands[command];
  if (!Object.hasOwn(commands, command)) throw new Error('Unknown hub command. See docs/HUB.md.');
  const { args, required = [], optional = [], lists = [], flags = [] } = spec;
  const usage = () => `Usage: spar ${command} ${[...args.map(key => `<${key}>`),
    ...required.map(key => `--${key} <value>`)].join(' ')}`.trim() + (command === 'checkpoint save' ?
    '\n  --source-refs  Players see only readable chat or message IDs in this project.' +
    '\n  --files        Put paths and URLs here. Put sentences in the checkpoint text.' : '');
  if (command === 'checkpoint save' && argv.length === 3 && ['--help', '-h'].includes(argv[2])) {
    output(usage());
    return 0;
  }
  const options = Object.fromEntries([...required, ...optional, ...lists].map(key =>
    [key, { type: 'string', multiple: lists.includes(key) }]));
  for (const flag of flags) options[flag] = { type: 'boolean' };
  const selectHistory = command === 'history release' || command === 'history show';
  const selectionUsage = `Usage: spar ${command} <id> | --checkpoint=<id>` + (command === 'history release' ? ' | --source <source> | --account=<account> [--yes] [--messages-only] (except with --checkpoint)' : '');
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(commandLength), options, allowPositionals: true, tokens: selectHistory });
  } catch (error) {
    if (selectHistory) throw new Error(selectionUsage);
    throw error;
  }
  const { values, positionals } = parsed;
  if (selectHistory) {
    const messagesOnly = values['messages-only'];
    if (messagesOnly && values.checkpoint !== undefined) throw new Error(selectionUsage);
    const selectors = parsed.tokens.filter(token => token.kind !== 'option-terminator' && !flags.includes(token.name));
    if (selectors.length !== 1 || !selectors[0].value?.trim() || (values.yes && values.account === undefined)) throw new Error(selectionUsage);
    if (values.account !== undefined) return releaseAccount(values.account, values.yes, output, messagesOnly);
    if (values.checkpoint !== undefined) positionals.push(values.checkpoint);
    if (command === 'history release') return confirmRelease(positionals[0], values.source, output, values.checkpoint !== undefined, messagesOnly);
  }
  const byConversation = command === 'history resume' && values.conversation !== undefined;
  const byProjectId = values['project-id'] !== undefined;
  // --project-id stands in for a project argument, or for --project.
  const inPlace = byProjectId && args.some(key => key.startsWith('project'));
  if (positionals.length !== (byConversation ? 0 : args.length - Number(inPlace)) || (byConversation && !values.conversation.trim()) || positionals.some(value => !value.trim()) ||
      required.some(key => !values[key]?.trim() && !(key === 'project' && byProjectId))) {
    if (command === 'history resume') throw new Error('Use spar history resume <chat-name> or spar history resume --conversation <id>.');
    throw new Error(usage());
  }
  if (command === 'history standing') return confirmStanding(positionals[0], positionals[1], output);
  const print = value => output(json(value));
  const runtime = command === 'hub status' ? { node_version: process.version, sqlite_available: Boolean(sqlite()) } : {};
  if (runtime.sqlite_available === false) {
    print({ ...runtime, problem: nodeRequired });
    return 0;
  }
  if (values.as !== undefined && !values.as.trim()) throw new Error('Enter an acting account label.');
  if (command === 'hub sync leave' && !values.yes) return confirmLeave(output);
  const interactive = ['hub sync pair', 'hub sync join', 'hub sync restore'].includes(command);
  if (interactive || values.recovery) {
    require('./sync-pair').requireTerminal();
  }
  if (interactive) return interactiveSync(command, positionals[0], values, print);
  const db = ['account list', 'account attachments-missing'].includes(command) ? openPatient(openHubReadOnly, 'SELECT 1 FROM sqlite_schema LIMIT 1')
    : patient.has(command) ? openPatient(openHub, 'BEGIN IMMEDIATE; ROLLBACK') : whenUnlocked(openHub);
  try {
    const [first, second] = inPlace && args[0] === 'project' ? [undefined, ...positionals] : positionals;
    const account = values.as && accountByLabel(db, values.as);
    if (options.project && (byProjectId || values.project !== undefined)) {
      // The command checks the grant. It also answers for a value that finds no single project. Search
      // filters by the exact name.
      const byName = command.endsWith(' search');
      const project = typedProject(db, values.project, values['project-id'], { anyCase: !byName, optional: true });
      if (project) values.project = byName ? project.name : project;
    }
    switch (command) {
      case 'hub sync init':
      case 'hub sync rotate': {
        const sync = require('./sync');
        const rotate = command.endsWith('rotate');
        const result = sync.init(db, first, { keyFile: values['key-file'], recovery: values.recovery,
          rotate, replace: rotate, keepOldKey: values['keep-old-key'] });
        const { recovery_code: recovery, ...state } = result;
        if (recovery) console.log('Write this recovery code on paper and keep it somewhere private: ' + recovery);
        const published = rotate ? sync.syncIfEnabled(db) : state;
        print(published);
        if (published.key_removal_errors?.length) return 2;
        break;
      }
      case 'hub sync leave': {
        const state = require('./sync').leave(db);
        print(state);
        return state.key_removal_errors?.length ? 2 : 0;
      }
      case 'hub sync compact': {
        const sync = require('./sync');
        sync.syncIfEnabled(db);
        sync.compact(db);
        const state = sync.syncIfEnabled(db);
        print(state);
        return state.key_removal_errors?.length ? 2 : 0;
      }
      case 'hub sync now': {
        const state = require('./sync').syncIfEnabled(db);
        print(state);
        return state.key_removal_errors?.length ? 2 : 0;
      }
      case 'hub sync status': {
        const sync = require('./sync');
        const state = { ...sync.status(db), ...sync.onlineOnlyJournals(db), files: require('./sync-files').status(db) };
        if (state.device_id) state.storage_warning = require('./sync-keystore').storageWarning(sync.dbFolder(db));
        print(state);
        break;
      }
      case 'hub sync off':
      case 'hub sync on':
        print(require('./sync').setEnabled(db, command.endsWith('on')));
        break;
      case 'hub init':
      case 'hub status': {
        const database = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
        print({
          ...runtime,
          schema_version: db.prepare('SELECT max(version) AS version FROM migrations').get().version,
          database,
          ...(command === 'hub status' && { size_bytes: ['', '-wal', '-shm'].reduce((total, suffix) =>
            total + (fs.statSync(database + suffix, { throwIfNoEntry: false })?.size ?? 0), 0) })
        });
        break;
      }
      case 'account add':
        print({ id: addAccount(db, first, second) });
        break;
      case 'account remove': {
        const result = removeAccount(db, first);
        print(result);
        if (result.synced) console.error('This account was already sent to your other paired devices. Hub sync does not remove accounts, so run the same command there too.');
        break;
      }
      case 'account attachments-missing': {
        if (process.env.SPAR_PLAYER) throw new Error('Only the owner can inspect missing attachments.');
        const limit = Number(values.limit ?? 50);
        if (!/^\d+$/.test(values.limit ?? '50') || limit < 1 || limit > 500) {
          throw new Error('Use a limit from 1 to 500.');
        }
        const owner = db.prepare('SELECT id FROM provider_accounts WHERE label = ?').get(first);
        if (!owner) throw new Error('Unknown account label.');
        const conversations = db.prepare(`
          SELECT s.native_id, c.updated_at, count(*) AS missing
          FROM conversation_segments s JOIN conversations c ON c.id = s.conversation_id
          JOIN messages m ON m.segment_id = s.id JOIN attachments a ON a.message_id = m.id
          WHERE s.provider_account_id = ? AND s.native_id > ? AND a.status = 'missing'
          GROUP BY s.native_id ORDER BY s.native_id LIMIT ?
        `).all(owner.id, values.after ?? '', limit + 1);
        const more = conversations.length > limit;
        if (more) conversations.pop();
        print({ conversations, next_after: more ? conversations.at(-1).native_id : null });
        break;
      }
      case 'account list':
        print({ accounts: db.prepare(`
          SELECT a.id, a.label, a.provider, a.created_at,
            (SELECT MAX(${process.env.SPAR_PLAYER ? require('./quarantine').latestDate() : 'c.updated_at'})
             FROM conversation_segments s JOIN conversations c ON c.id = s.conversation_id
             WHERE s.provider_account_id = a.id) AS latest_conversation_updated_at
          FROM provider_accounts a ORDER BY a.label
        `).all() });
        break;
      case 'project add':
        if (first === 'global') throw new Error('Choose a project name other than global.');
        print({ id: addProject(db, first) });
        break;
      case 'project folder add':
      case 'project folder list':
      case 'project folder remove':
      case 'project files scan': {
        const files = require('./files');
        const project = typedProject(db, first, values['project-id']).id;
        const action = {
          'project folder add': files.addFolder,
          'project folder list': files.listFolders,
          'project folder remove': files.removeFolder,
          'project files scan': files.scanFiles
        }[command];
        print(action(db, project, second));
        break;
      }
      case 'grant':
      case 'grant revoke': {
        const recipient = accountByLabel(db, first);
        const projectId = second === 'global' ? null : typedProject(db, second, values['project-id']).id;
        if (command === 'grant revoke') {
          const result = db.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id IS ?')
            .run(recipient.id, projectId);
          print({ revoked: result.changes > 0 });
        } else {
          grant(db, recipient.id, projectId);
          print({ granted: true });
        }
        break;
      }
      case 'hub rebuild-index':
        require('./owner').rebuildIndex(db);
        print({ rebuilt: true });
        break;
      case 'hub compact':
        print(require('./owner').compact(db));
        break;
      case 'hub redact': {
        const { compact_error: busy, existing_backups: existing, ...report } = require('./owner').redactHub(db, { dryRun: Boolean(values['dry-run']) });
        print(report);
        if (report.backup) {
          console.error(`Backup saved to ${clean(report.backup)}. It still holds the original text, including every password and key that was replaced. Check the result, then delete it.`);
        }
        for (const name of existing) {
          console.error(`Existing backup file ${json(name)} may hold the original text. Check it and delete it if you no longer need it and no hub sessions are running.`);
        }
        // The redaction is committed either way. Old copies stay in the files until compaction runs.
        if (busy) throw new Error(`Redaction is saved, but compaction did not run. ${busy} Then run: spar hub compact`);
        break;
      }
      case 'hub export':
        if (process.env.SPAR_PLAYER) throw new Error('Only the owner can export history.');
        print(require('./owner').exportCanonical(db, first));
        break;
      case 'history status':
        if (!process.env.SPAR_PLAYER) require('./quarantine').status(db, output);
        break;
      case 'history show':
        print(transaction(db, () => require('./continuity').showHistory(db, first, Boolean(process.env.SPAR_PLAYER), values.checkpoint !== undefined), true));
        break;
      case 'history matches':
        print(transaction(db, () => require('./matches').listMatches(db), true));
        break;
      case 'history match': {
        const { findMatch, matchDetails, changeOutcome } = require('./matches');
        const find = () => findMatch(db, first);
        if (process.env.SPAR_PLAYER && (values.delete || values.confirm || values.outcome !== undefined) && !find()) throw new Error('Unknown match.');
        if (values.delete) {
          if (values.outcome !== undefined) throw new Error('Choose one match action.');
          if (!values.confirm) throw new Error('Confirm deletion by adding --confirm.');
          const match = find();
          if (!match) throw new Error('Unknown match.');
          print(require('./owner').deleteConversation(db, match.id));
        } else if (values.confirm) throw new Error('Use --confirm with --delete.');
        else if (values.outcome === undefined) print(transaction(db, () => matchDetails(db, find(), -1, 0, Boolean(process.env.SPAR_PLAYER)), true));
        else print(transaction(db, () => changeOutcome(db, find(), values.outcome)));
        break;
      }
      case 'history delete':
        if (process.env.SPAR_PLAYER && !require('./quarantine').titleVisible(db, values.conversation)) throw new Error('Unknown conversation.');
        if (db.prepare('SELECT 1 FROM matches WHERE id = ?').get(values.conversation)) {
          throw new Error('Delete matches with spar history match <id> --delete --confirm.');
        }
        print(require('./owner').deleteConversation(db, values.conversation));
        break;
      case 'alias add':
        print(saveAlias(db, first, second));
        break;
      case 'alias list':
        print(db.prepare('SELECT id, name, other_name, status, proposed_by FROM aliases ORDER BY name_key, other_key').all());
        break;
      case 'alias verify':
      case 'alias remove':
        print(changeAlias(db, first, argv[1]));
        break;
      case 'memory delete':
      case 'memory correct':
      case 'memory verify':
      case 'memory reject':
        print(require('./owner').changeMemory(db, first, argv[1], second));
        break;
      case 'history capture': {
        if (first !== 'claude-code' && first !== 'codex' && first !== 'gemini') {
          throw new Error('History capture supports claude-code, codex and gemini.');
        }
        const { captureClaudeCode, captureCodex, captureGemini } = require('./capture');
        const result = ({ codex: captureCodex, gemini: captureGemini }[first] ?? captureClaudeCode)(db, account, values);
        print(result);
        if (result.status === 'skipped') console.error(clean(`Gemini capture skipped: ${result.reason}`));
        break;
      }
      case 'history import': {
        const result = importCanonical(db, first, account?.id ?? null, !account);
        print(result);
        return result.status === 'failed' ? 1 : 0;
      }
      case 'history search':
      case 'memory search':
        // Run apart under the search limit. What the child needs is read before db is closed below.
        return searchApart(db, { kind: 'hits', name: command === 'history search' ? 'searchMessages' : 'searchMemory',
          accountId: account.id, query: first, options: {
            ...values, releasedOnly: Boolean(process.env.SPAR_PLAYER), limit: values.limit === undefined ? undefined : Number(values.limit)
          } }).then(({ rows, more }) => {
          print(rows);
          if (more) console.error('More results match. Raise --limit or narrow the search.');
          return 0;
        });
      case 'checkpoint save': {
        const input = { ...values };
        for (const key of lists) input[key.replaceAll('-', '_')] = values[key];
        print({ id: createCheckpoint(db, account.id, input) });
        break;
      }
      case 'history cross-account-resume': {
        if (!['on', 'off'].includes(second)) throw new Error('Choose on or off.');
        const receiver = accountByLabel(db, first);
        setCrossAccountResume(db, receiver.id, second === 'on');
        print({ cross_account_resume: second === 'on', account: receiver.label });
        break;
      }
      case 'history resume':
      case 'resume':
        print(transaction(db, () => resumeContext(db, account?.id ?? null, {
          ...(command === 'history resume' && { chat: first, owner: true }),
          ownerCommands: !process.env.SPAR_PLAYER,
          ownerNotice: line => console.error(line),
          project: values.project, conversation: values.conversation, view: values.view,
          budgetChars: values['budget-chars'] === undefined ? undefined : Number(values['budget-chars'])
        }), true));
        break;
    }
    return 0;
  } finally {
    db.close();
  }
}

module.exports = { runHub };
