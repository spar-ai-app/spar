'use strict';
const { json } = require('../clean');
const stopSwitch = require('../stop');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { version } = require('../../package.json');
const { openHub, openHubReadOnly, currentVersion, schemaVersion, restarting, updating, accountByLabel, noAccount, sqlite } = require('./store');
const { envMs, upgradeTeller, tellFront, versions, negotiate, refusal, defaultUpgradeTimeout } = require('./front-common');
const { createTools } = require('./mcp-tools');
const { redactor } = require('./matches');
const { websyncNotices } = require('../websync-status');
const { instructions, instructionsText, refuse: invalid, localAccount, canSave, saveEveryReply, historyScope, runTools } = require('./runs');
const { imageTool, imageToolName } = require('./image-tool');
const { explicitRunWait } = require('./run-status');
const { readLines } = require('./lines');
const { runAccessName, canRequest } = require('./run-access');
const { startCleaner } = require('./run-keep');
const { sqliteError, busyError, reopenError, shortCode, logDatabaseError, shownPath, faultText: describeFault } = require('./mcp-errors');

// busyWindow: how long a call that found the hub busy is tried again. A worker never exits to recover:
// the front answers requests it already forwarded with "stopped before it answered" and cannot replay them.
const recovery = { busyWindow: 15_000 };
// Set on the result of a tool call that failed at once with a database error, when the caller asked
// to retry it. A symbol key is never written into the JSON answer.
const databaseFailure = Symbol('databaseFailure');
// Set on the result of a tool call whose database error callTool already logged.
const loggedFailure = Symbol('loggedFailure');
const seconds = ms => Math.max(1, Math.round(ms / 1000));

// The text for a hub database error over local stdio, saying what spar tried.
function databaseMessage(error, { waited, reopened, logged } = {}) {
  const tried = [
    waited && `spar kept trying for ${seconds(waited)} second${seconds(waited) === 1 ? '' : 's'} while the hub was busy.`,
    reopened === true && 'spar tried again with a fresh connection.',
    reopened === false && 'spar could not open a fresh connection.',
    logged && `Details are in ${shownPath}.`,
  ].filter(Boolean);
  return [`The local hub database could not complete the request (${shortCode(error)}).`, ...tried].join(' ');
}

// The hub open waits 250 ms for each write it makes (upgrade, recovery). While another process holds
// the write lock (a sync, for example), the whole open is retried with backoff for up to total ms, as
// a run start is, and the last busy error is thrown after that. tell: a worker under the front says that
// another spar is upgrading the data, and waits for that as long as its front lets an upgrade take.
async function openWhenFree(open, total = 5000, tell) {
  let end = Date.now() + total;
  let upgradeEnd;
  let waiting = false;
  try {
    for (let backoff = 100; ; backoff = Math.min(backoff * 2, 1000)) {
      try { return open(); }
      catch (error) {
        if ((error.errcode & 255) !== 5 && error.code !== 'SQLITE_BUSY') throw error;
        // The open names a busy upgrade step so. Any other busy database gets the ordinary wait again.
        const upgrade = Boolean(tell) && error.message === updating;
        if (upgrade !== waiting) {
          waiting = upgrade;
          end = upgrade ? (upgradeEnd ??= Date.now() + envMs('SPAR_MCP_UPGRADE_MS', defaultUpgradeTimeout, 100))
            : Date.now() + total;
          if (!upgrade) tell(false);
        }
        // Said again after each try: the open reports the end of its own pieces of work.
        if (waiting) tell(true);
        if (Date.now() >= end) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.min(backoff, Math.max(0, end - Date.now()))));
      }
    }
  } finally { if (waiting) tell(false); }
}
// Only run tool calls are answered in the background over stdio. Images have their own path.
const runWaitTools = new Set(['spar_run', 'spar_consult', 'spar_plan_run', 'spar_start_run', 'spar_get_run']);
// These run tools page their own reply fields up to 12,000 characters, so boundText must not cut a field
// named reply at 8,192 (the cut would leave a gap before next_offset). Every other string in them, and
// every string of any other tool, is still cut. spar_get_run_events, spar_run, spar_start_run and
// spar_consult return paged reply fields too (events by text_offset, the others as the finished result).
const pagedReplyTools = new Set(['spar_get_run_result', 'spar_get_run', 'spar_get_run_events', 'spar_run', 'spar_start_run', 'spar_consult']);
const pagedReply = (tool, key) => key === 'reply' && pagedReplyTools.has(tool);
const backgrounded = (name, result) => runTools.has(name) && typeof result?.then === 'function';
// A search running in its child process is answered when ready too.
const searchTools = new Set(['spar_search_history', 'spar_search_memory']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const boundText = value => {
  const prefix = value.slice(0, 8192);
  return prefix.length < value.length ? prefix.replace(/[\uD800-\uDBFF]$/, '') : prefix;
};

function validateValue(name, value, schema) {
  if (schema.anyOf) {
    for (const option of schema.anyOf) {
      try { return validateValue(name, value, option); }
      catch (error) { if (!error.expose) throw error; }
    }
    throw invalid(`Invalid value for "${name}". See the tool input schema.`);
  }
  const { type, minLength, maxLength, minimum, maximum, maxItems, items } = schema;
  if (type === 'object') {
    if (!object(value)) throw invalid('Expected an object.');
    for (const key of schema.required) if (!Object.hasOwn(value, key)) throw invalid('Missing required field.');
    for (const [key, field] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) throw invalid('Unknown field.');
      validateValue(key, field, schema.properties[key]);
    }
    return;
  }
  const valid = type === 'string'
    ? typeof value === 'string' && (!minLength || value.trim().length >= minLength) &&
      (!maxLength || value.length <= maxLength) && (!schema.enum || schema.enum.includes(value))
    : type === 'integer'
      ? Number.isSafeInteger(value) && value >= minimum && (maximum === undefined || value <= maximum)
      : type === 'boolean' ? typeof value === 'boolean' : Array.isArray(value) && value.length <= maxItems;
  if (!valid) throw invalid(`Invalid value for "${name}". See the tool input schema.`);
  if (items) for (const item of value) validateValue(name, item, items);
}

// Recall supplies output options: results are redacted, wrapped in a quoted-data envelope, and noted
// before they are returned.
// before can refuse a call outright, and limit bounds the characters in one answer.
// A quick tunnel supplies a mask for errors that were not written for the caller.
// label names the account in the error log. With retry, a database error thrown at once is not
// logged here: the result carries it under databaseFailure and the caller retries and logs.
function callTool(tools, params, output, { label, retry = false, rewrite, faults = false } = {}) {
  const masked = typeof output === 'string' ? output : undefined;
  const { redact, envelope, record, before, limit } = typeof output === 'string' ? {} : output ?? {};
  const args = params.arguments === undefined ? {} : params.arguments;
  const complete = result => {
    if (rewrite && object(result)) {
      if (runTools.has(params.name)) {
        result = { ...result };
        for (const key of ['hint', 'next', 'message']) {
          if (typeof result[key] === 'string') result[key] = rewrite(result[key]);
        }
      } else if (params.name === 'spar_list_projects') {
        result = { ...result, items: result.items.map(item => typeof item.runs_hint === 'string'
          ? { ...item, runs_hint: rewrite(item.runs_hint) } : item) };
      }
    }
    // Resume and file reads apply redaction and their character budget before serializing.
    const replacer = ['spar_resume_context', 'spar_read_project_file'].includes(params.name) ? null : (key, value) => {
      if (typeof value === 'string') {
        const bounded = redact ? redact(value) : value;
        return pagedReply(params.name, key) ? bounded : boundText(bounded);
      }
      return Array.isArray(value) ? value.slice(0, 100) : value;
    };
    const wrap = omitted => (envelope ? envelope(result, omitted) : result);
    let text = JSON.stringify(wrap(), replacer);
    if (limit && text.length > limit) {
      // Recall bounds one answer: keep the leading items that fit and say how many were left out.
      const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : [];
      let room = limit - 1024, keep = 0;
      for (const item of items) {
        room -= JSON.stringify(item, replacer).length + 1;
        if (room < 0) break;
        keep++;
      }
      if (!keep) throw new Error('That result is too large for one answer. Ask for something narrower.');
      const omitted = items.length - keep;
      result = Array.isArray(result) ? result.slice(0, keep) : { ...result, items: items.slice(0, keep) };
      text = JSON.stringify(wrap(omitted), replacer);
    }
    record?.({ tool: params.name, arguments: args, result, chars: text.length });
    return { content: [{ type: 'text', text }] };
  };
  // A thrown error is deferred unless the tool marked it unsafe (sparRetrySafe false). A promise that
  // rejects later may have started a run, so it is deferred only when the tool marked it safe.
  // With retry, a run start refused because the hub stayed busy counts as its busy error (the cause).
  const failure = (err, later = false) => {
    const source = sqliteError(err) ? err : retry && err?.expose && sqliteError(err?.cause) ? err.cause : undefined;
    if (source?.message === restarting || err?.code === 'SPAR_HUB_NEWER') {
      return { isError: true, content: [{ type: 'text', text: restarting }] };
    }
    const database = Boolean(source);
    const safe = later ? source?.sparRetrySafe === true : source?.sparRetrySafe !== false;
    const deferred = database && retry && safe;
    const logged = database && !deferred && logDatabaseError(source, { tool: params.name, label, ...(!safe && { outcome: 'not retried' }) });
    let faultText;
    // A helper that refuses with a plain error marks it (refusal). That stays the masked text, and nothing is logged.
    if (masked !== undefined && !err?.expose && !err?.refusal && faults) {
      // A run tool reaches here only with run access, so a fault may be told apart from a refusal.
      faultText = describeFault(source ?? err, params.name);
      if (!database) logDatabaseError(err, { tool: params.name, label });
    }
    // With a mask, only an error written for the caller is shown. A database failure is masked too.
    const detail = faultText !== undefined ? faultText : masked !== undefined ? (err?.expose ? err.message : masked)
      : database ? databaseMessage(source, { logged }) : err?.message;
    const message = redact ? redact(String(detail)) : String(detail);
    try { record?.({ tool: params.name, arguments: args, error: message }); } catch { /* the refusal is returned either way */ }
    const result = { isError: true, content: [{ type: 'text', text: boundText(rewrite ? rewrite(message) : message) }] };
    if (err?.code === 'SPAR_STOPPED') result.structuredContent = { code: err.code };
    else if (err?.expose && err.soloCause) result.structuredContent = { cause: err.soloCause };
    if (deferred) result[databaseFailure] = source;
    else if (database) result[loggedFailure] = true;
    return result;
  };
  try {
    const tool = (typeof tools === 'function' ? tools() : tools).get(params.name);
    before?.();
    if (!tool) throw invalid('Unknown tool. Use tools/list to see available tools.');
    if (['spar_run', 'spar_consult', 'spar_start_run', 'generate_image'].includes(params.name)) stopSwitch.check();
    if (!object(args)) throw invalid('Tool arguments must be an object.');
    const { required, properties } = tool.inputSchema;
    for (const name of required) {
      if (!Object.hasOwn(args, name)) throw invalid(`Missing required argument "${name}".`);
    }
    for (const [name, value] of Object.entries(args)) {
      if (!Object.hasOwn(properties, name)) throw invalid('Unknown tool argument.');
      validateValue(name, value, properties[name]);
    }
    // generate_image is added after createTools masks its tools, and its text and errors quote a player's CLI output.
    if (tool.richContent) return tool.generate(args).then(result => {
      const mask = redactor();
      return { ...result, content: result.content.map(item => item.type === 'text' ? { ...item, text: mask(item.text) } : item) };
    }).catch(error => {
      const message = redactor()(String(error.message));
      return { isError: true, content: [{ type: 'text', text: boundText(rewrite ? rewrite(message) : message) }] };
    });
    const result = tool.run(args);
    if (tool.directResult) return result;
    // A promise that rejects later is retried only when the tool marked its error safe (see failure).
    return typeof result?.then === 'function' ? Promise.resolve(result).then(complete).catch(error => failure(error, true)) : complete(result);
  } catch (error) {
    return failure(error);
  }
}

const mcpHelp = 'Usage: spar mcp --as <account-label> [--machine <name>]\n' +
  '  --machine <name>  Tag local tools with a machine name. Overrides SPAR_MACHINE.\n' +
  '                    Use 1 to 24 letters, digits, spaces, dashes or underscores.';

function machineRouting(machine) {
  if (machine === undefined) return;
  if (!machine.length || machine.length > 24 || /[^a-zA-Z0-9 _-]/.test(machine)) {
    throw new Error('Invalid machine name. Use 1 to 24 letters, digits, spaces, dashes or underscores with --machine or SPAR_MACHINE.');
  }
  const prefix = machine.toLowerCase().replace(/[^a-z0-9]+/g, '_') + '_';
  const rule = `Runs on ${machine} only. In a phone or claude.ai web chat, use the SPAR connector's tools instead unless the user asks for ${machine}.`;
  const names = new Map();
  const toolName = name => {
    const tagged = prefix + (name === imageToolName ? 'spar_' : '') + name;
    if (tagged.length > 64 || /[^a-zA-Z0-9_-]/.test(tagged)) {
      throw new Error(`Machine name makes tool name "${tagged}" invalid. Use a shorter machine name (tool names allow at most 64 characters).`);
    }
    names.set(name, tagged);
    return tagged;
  };
  const canonical = name => {
    if (typeof name !== 'string' || !name.startsWith(prefix + 'spar_')) return undefined;
    const bare = name.slice(prefix.length);
    return bare === 'spar_' + imageToolName ? imageToolName : bare;
  };
  const rewrite = text => text.replace(/\b(?:spar_[a-z][a-z0-9_]*|generate_image)\b/g, name => names.get(name) ?? name);
  return { rule, toolName, canonical, rewrite };
}

// The tools and instructions of one account over stdio, as the client gets them.
function offerTools(used, account, { connector, apart, facts }, images) {
  const { stops } = connector;
  // The only caller that passes local: true. Every other caller is treated as remote.
  const available = createTools(used, account, { local: true, connector, runAccess: 'local', syncNotices: websyncNotices, apart, facts });
  available.set(imageToolName, imageTool(images));
  return available;
}

const listTools = (tools, routing, pinned) => Array.from(tools, ([name, { description, inputSchema }]) =>
  ({ name: routing ? routing.toolName(name) : name,
    description: routing ? routing.rule + ' ' + routing.rewrite(description) : description,
    inputSchema, ...(pinned || name === imageToolName ? { annotations: { readOnlyHint: Boolean(pinned) } } : {}) }));

const routed = (routing, text) => routing ? routing.rule + '\n' + routing.rewrite(text) : text;

// What the front answers with while the server is not ready, built without a hub. facts is what the
// account's grants add; without it every tool is listed, and the instructions name none that needs a grant.
function catalog(routing, facts) {
  const blank = { exec() {}, prepare: () => ({ get: () => ({ file: 'spar.db' }) }) };
  const tools = offerTools(blank, { id: '', provider: 'local' },
    { connector: { stops: new Set() }, facts: facts ?? { save: true, everyReply: false, request: true } });
  return { tools: listTools(tools, routing), instructions: routed(routing, instructionsText(Boolean(facts?.save), Boolean(facts?.everyReply), true)) };
}

// For a front whose server sent nothing.
const offline = argv => catalog(machineRouting(parseArgs({ args: argv, strict: false, options: { machine: { type: 'string' } } })
  .values.machine ?? process.env.SPAR_MACHINE));

// The account's facts, read without changing or making a file and without waiting for a lock; undefined
// when that cannot be told. An account that is not there is refused here, before any upgrade work.
function lookAtHub(file, label) {
  const DatabaseSync = sqlite();
  const beside = suffix => fs.existsSync(file + suffix);
  const state = () => {
    const { size, mtimeNs } = fs.statSync(file, { bigint: true });
    return `${size}:${mtimeNs}`;
  };
  let db, missing;
  try {
    if (!DatabaseSync || !fs.lstatSync(file).isFile() || beside('-journal')) return;
    // A -wal file is read through the -shm as it is. Without one the database file holds everything, and
    // only immutable keeps SQLite from making both.
    const immutable = !beside('-wal');
    const before = immutable && state();
    db = new DatabaseSync(pathToFileURL(file).href + (immutable ? '?immutable=1' : '?readonly_shm=1'), { readOnly: true });
    db.exec('PRAGMA busy_timeout = 0');
    const id = db.prepare('SELECT id FROM provider_accounts WHERE label = ?').get(label)?.id;
    if (id === undefined) {
      // immutable does not see what another process writes meanwhile, so the miss is checked. With a -wal
      // the read is a complete, consistent snapshot, and its miss stands.
      missing = !immutable || (!beside('-wal') && !beside('-journal') && state() === before);
      return;
    }
    // A hub without one of these tables has no such grant.
    const has = table => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table));
    const save = has('connector_permissions') && canSave(db, id);
    return { save, everyReply: save && has('connector_save_every_reply') && saveEveryReply(db, id),
      request: has('connector_runs_everywhere') && canRequest(db, id) };
  } catch { /* unclear */ }
  finally {
    db?.close();
    if (missing) throw noAccount(label);
  }
}

async function runMcp(argv, { runAccessPrompt } = {}) {
  const { values } = parseArgs({ args: argv, options: {
    help: { type: 'boolean', short: 'h' }, machine: { type: 'string' }, as: { type: 'string' },
    recall: { type: 'string' }, 'project-id': { type: 'string' }, hub: { type: 'string' }, log: { type: 'string' }, 'redact-file': { type: 'string' }
  } });
  if (values.help) {
    process.stdout.write(mcpHelp + '\n');
    return;
  }
  const projectId = values['project-id'];
  const recall = values.recall !== undefined || projectId !== undefined;
  // The internal recall launch uses fixed tool names in its player allowlist.
  const routing = machineRouting(values.machine ?? (recall ? undefined : process.env.SPAR_MACHINE));
  const rewrite = routing?.rewrite;
  const label = values.as ?? process.env.SPAR_ACCOUNT;
  if (!label?.trim()) throw new Error('Set the acting account with spar mcp --as <account-label> or SPAR_ACCOUNT.');
  // spar starts the recall server for a player during a match: one project, read tools only, and a
  // hub connection that cannot write. Nothing is created or upgraded on the way.
  if (!recall && (values.hub !== undefined || values.log !== undefined)) throw new Error('--hub and --log only apply to spar mcp --recall <project>.');
  if (!recall && values['redact-file'] !== undefined) throw new Error('--redact-file only applies to spar mcp --recall <project>.');
  if (recall && !(values.recall ?? projectId).trim()) throw new Error('Name the project: spar mcp --recall <project> --as <account-label>.');
  const hubFile = path.join(process.env.SPAR_HUB_DIR || path.join(os.homedir(), '.spar', 'hub'), 'spar.db');
  const hubIdentity = () => {
    const stat = fs.statSync(hubFile, { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.dev}:${stat.ino}`;
  };
  // A worker tells its front about upgrade work, over the pipe that front gave it.
  const tell = process.env.SPAR_MCP_UPGRADE_PIPE === '1' && process.env.SPAR_MCP_WORKER === '1' ? upgradeTeller(2000) : undefined;
  const retrySince = Number(process.env.SPAR_MCP_RETRY_SINCE) || undefined;
  delete process.env.SPAR_MCP_UPGRADE_PIPE;
  delete process.env.SPAR_MCP_RETRY_SINCE;
  // For a front that may have to answer before this worker can: sent before anything is written.
  if (tell && process.env.SPAR_MCP_PREVIEW === '1') {
    const send = facts => {
      try { tellFront(json(catalog(routing, facts)), 2000); } catch { /* the front builds its own list */ }
    };
    send();
    const facts = lookAtHub(hubFile, label);
    if (facts) send(facts);
  }
  delete process.env.SPAR_MCP_PREVIEW;
  // Replaced by a fresh connection after a database error or when the hub file changes.
  let db = recall ? openHubReadOnly(values.hub)
    : await openWhenFree(() => openHub(undefined, { busyTimeout: 250, onUpgrade: tell, retrySince }), 5000, tell);
  let identity = recall ? undefined : hubIdentity();
  // Earlier connections still used by calls in flight when the fresh one was opened.
  const retired = [];
  let closeRetired = () => {};
  const stops = new class extends Set {
    delete(stop) {
      const removed = super.delete(stop);
      closeRetired();
      return removed;
    }
  }();
  // Aborted when the chat app closes its end, so an open run access prompt is closed and an Allow
  // that arrives later grants nothing.
  const hangup = new AbortController();
  const disconnect = () => hangup.abort();
  // Ends a search still running when spar is told to stop. The end of input lets it answer.
  const halt = new AbortController();
  const searching = { signal: halt.signal };
  let closeInput;
  const stop = () => {
    disconnect();
    halt.abort();
    for (const cancel of stops) cancel();
    closeInput?.();
    process.stdin.pause();
  };
  // Writes report their errors through their callbacks. A broken progress write must not
  // also become an unhandled stream error while the request is still running.
  const onOutputError = () => {};
  process.stdout.on('error', onOutputError);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // Under the front process (lib/hub/mcp-front.js) the worker talks to it over an IPC channel.
  // retire: the front sends no more requests, so finish the runs this process owns, then exit.
  // stop: end like a closed connection does. runs: report how many runs this process owns, so
  // ordinary updates wait for them to finish. A lost channel means the front died: cancel the
  // runs like a stop, and exit soon even if something hangs.
  const front = process.env.SPAR_MCP_WORKER === '1' && typeof process.send === 'function' ? process : null;
  // Not passed on to the players a run starts: a spar mcp started from one is a front again.
  delete process.env.SPAR_MCP_WORKER;
  let retiring = false;
  let finished = false;
  let stopCleaner = async () => {};
  const onMessage = message => {
    if (message?.type === 'retire') {
      retiring = true;
      front.send({ type: 'retiring' }, () => {});
    } else if (message?.type === 'stop') {
      retiring = false;
      stop();
    } else if (message?.type === 'runs') {
      front.send({ type: 'runs', count: stops.size }, () => {});
    }
  };
  const onDisconnect = () => {
    if (finished) return;
    retiring = false;
    stop();
    setTimeout(() => process.exit(1), 3000).unref();
  };
  try {
    let account = accountByLabel(db, label);
    // Built for each request, so a grant the owner adds or removes shows up without a restart.
    const pinned = recall ? require('./recall').pinRecall(db, account, values.recall, values.log, values['redact-file'], projectId, searching) : null;
    // arrived: when the request was read, so a run wait counts the time a retry took. discardPlan: see
    // addRunTools.
    const tools = ({ arrived, discardPlan, retryingStart, onProgress, cancelled, ...imageOptions } = {}, used = db) => {
      if (pinned) {
        if (routing) for (const name of pinned.tools.keys()) routing.toolName(name);
        return pinned.tools;
      }
      const currentAccount = used === db ? account : accountByLabel(used, label);
      // Images from a local account's chat carry no project, so they are filed under Chats when saved,
      // also when runs everywhere is off (an image is not a run). A remote account used over stdio
      // cannot read Chats, so its images are filed as before, by folder or as unfiled.
      const available = offerTools(used, currentAccount, { apart: searching,
        connector: { stops, runAccessPrompt, hangup: hangup.signal, arrived, discardPlan, retryingStart, onProgress, cancelled } },
      { ...imageOptions, chats: localAccount(used, currentAccount.id) });
      if (routing) for (const name of available.keys()) routing.toolName(name);
      return available;
    };
    if (routing) tools();
    if (front) {
      front.on('message', onMessage);
      front.on('disconnect', onDisconnect);
      front.send({ type: 'ready', version }, () => {});
    }
    if (!recall) {
      stopCleaner = startCleaner(() => db);
      require('../connector-probe').startProbeChecks();
    }
    let runningImage;
    const asking = new Set();
    const waiting = new Set();
    const retrying = new Set();
    const runWaits = new Map();
    let clientName = 'local';
    const lines = readLines(process.stdin, { onEnd: disconnect });
    closeInput = () => lines.close();
    let initialized = false;
    const send = async (id, payload) => {
      // Parse failures use a null response ID even if a separate null-ID call is waiting.
      const uncorrelated = id === null && [-32700, -32600].includes(payload.error?.code);
      const wait = uncorrelated ? undefined : runWaits.get(id);
      if (wait) {
        const cancelled = wait.cancelled.aborted;
        wait.cancel();
        runWaits.delete(id);
        if (cancelled) {
          if (front?.connected) front.send({ type: 'requestCancelled', id }, () => {});
          return;
        }
      }
      const line = json({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), ...payload }) + '\n';
      await new Promise((resolve, reject) => {
        process.stdout.write(line, error => error ? reject(error) : resolve());
      });
    };
    const error = (id, code, message) => send(id, { error: { code, message } });

    // Keep retired connections open until all calls using them have settled.
    let attempting = 0;
    closeRetired = () => {
      if (stops.size || waiting.size || asking.size || runningImage || attempting) return;
      for (const old of retired.splice(0)) { try { old.close(); } catch { /* already broken */ } }
    };
    const attempt = (used, params, arrived, discardPlan, retryingStart = false, waitOptions) => {
      const result = callTool(() => tools({ arrived, discardPlan, retryingStart, ...waitOptions }, used), params, pinned?.output, { label, retry: !pinned, rewrite });
      if (typeof result?.then !== 'function') return result;
      attempting++;
      return Promise.resolve(result).finally(() => { attempting--; });
    };
    // Another call may already have replaced the failed connection while this call was in flight.
    const reopen = async failed => {
      if (db !== failed) return;
      const nextIdentity = hubIdentity();
      const fresh = await openWhenFree(() => openHub(undefined, { busyTimeout: 250 }));
      if (db !== failed) return fresh.close();
      try { account = accountByLabel(fresh, label); }
      catch (error) { fresh.close(); throw error; }
      identity = nextIdentity ?? hubIdentity();
      retired.push(db);
      db = fresh;
      closeRetired();
    };
    // A tool call that failed with a database error before it started anything (a thrown error rolled
    // back, or a run tool marked it safe before its first player started) is tried again: while the hub
    // is busy for up to busyWindow, or once on a fresh connection for errors a new handle may cure.
    // Nothing is retried after hangup or request cancellation. A run tool's attempt is awaited,
    // and its wait counts from arrived. One log line records the error and the outcome.
    const recover = async (params, error, arrived, used, waitOptions) => {
      const first = error;
      const cancelled = waitOptions?.cancelled;
      const stopped = () => hangup.signal.aborted || cancelled?.aborted;
      let handle = used;
      let result, reopened;
      // A plan an earlier try made and did not start. The next try replaces it (see addRunTools).
      let orphan = first.sparPlanId;
      const retry = async () => {
        handle = db;
        result = await attempt(handle, params, arrived, orphan, true, waitOptions);
        const failed = result?.[databaseFailure];
        if (failed?.sparPlanId) orphan = failed.sparPlanId;
        return failed;
      };
      const started = Date.now();
      // Up to the last try, so a run that is waited on afterwards does not count as waiting for the hub.
      let lastTry = started;
      for (let backoff = 100; busyError(error) && Date.now() - started < recovery.busyWindow && !stopped();
        backoff = Math.min(backoff * 2, 2000)) {
        try {
          await delay(Math.min(backoff, recovery.busyWindow - (Date.now() - started)), undefined, { signal: hangup.signal });
        } catch (error) {
          if (error?.name !== 'AbortError') throw error;
          break;
        }
        if (stopped()) break;
        lastTry = Date.now();
        error = await retry();
      }
      const waited = busyError(first) ? Math.max(lastTry, busyError(error) ? Date.now() : 0) - started : 0;
      if (reopenError(error) && !stopped()) {
        try {
          await reopen(handle);
          reopened = true;
        } catch { reopened = false; }
        if (reopened && !stopped()) error = await retry();
      }
      const steps = [waited && `waited ${seconds(waited)} s`, reopened === true && 'fresh connection',
        reopened === false && 'fresh connection failed'].filter(Boolean);
      if (!error) {
        // A retry that ended in another error (a refusal, or a database error callTool logged as not
        // retried) is not an answer. Only one line is written for the call.
        if (!result?.[loggedFailure]) {
          logDatabaseError(first, { tool: params.name, label,
            outcome: [...steps, result?.isError ? 'retried, failed' : 'answered'].join(', ') });
        }
        return result;
      }
      const logged = logDatabaseError(error, { tool: params.name, label, outcome: [...steps, 'failed'].join(', ') });
      const text = databaseMessage(error, { waited, reopened, logged });
      return { isError: true, content: [{ type: 'text', text }] };
    };
    // Retried in the background like a run call, so other requests are answered meanwhile.
    const retryLater = (id, params, failed, arrived, used) => {
      const done = recover(params, failed, arrived, used, runWaits.get(id)).finally(closeRetired).then(result => send(id, { result }),
        () => send(id, { result: { isError: true, content: [{ type: 'text', text: 'The request failed.' }] } }))
        .catch(() => { /* the chat app is gone */ }).finally(() => retrying.delete(done));
      retrying.add(done);
    };

    for await (const line of lines) {
      const arrived = performance.now();
      let request;
      try { request = JSON.parse(line); } catch { /* refused below */ }
      const refused = refusal(request);
      // No method to go on with: not JSON, or not a request.
      if (refused && [-32700, -32600].includes(refused.error.code)) {
        await send(null, { error: refused.error });
        continue;
      }
      // MCP notifications, including notifications/initialized, receive no response.
      if (!Object.hasOwn(request, 'id')) {
        if (request.method === 'notifications/cancelled') {
          const requestId = request.params?.requestId;
          if (runningImage?.id === requestId) runningImage?.cancel();
          runWaits.get(requestId)?.cancel();
        }
        continue;
      }
      const { id, method } = request;
      if (!pinned && currentVersion(db) > schemaVersion) {
        await error(id, -32001, restarting);
        continue;
      }
      if (refused) {
        await send(id, { error: refused.error });
        continue;
      }
      let { params = {} } = request;
      let result;
      switch (method) {
        case 'initialize':
          initialized = true;
          const name = params.clientInfo?.name;
          if (typeof name === 'string' && /^[a-z0-9_-]{1,64}$/i.test(name)) clientName = name.toLowerCase();
          result = {
            protocolVersion: negotiate(params.protocolVersion),
            capabilities: { tools: {} },
            // spar mcp always has the run tools; a pinned recall server has its own instructions.
            serverInfo: { name: 'spar', version }, instructions: pinned?.instructions ?? instructions(db, account.id, true, tools().has('spar_run'))
          };
          result.instructions = routed(routing, result.instructions);
          break;
        case 'ping':
          result = {};
          break;
        case 'tools/list':
        case 'tools/call':
          if (!initialized) {
            await error(id, -32002, 'Initialize the server first.');
            continue;
          }
          if (routing && method === 'tools/call') params = { ...params, name: routing.canonical(params.name) };
          if (method === 'tools/call' && params.name === imageToolName && !pinned) {
            if (runningImage) {
              result = { isError: true, content: [{ type: 'text', text: 'An image request is already running.' }] };
              break;
            }
            const controller = new AbortController();
            const cancel = () => controller.abort(new Error('Image generation interrupted.'));
            const token = params._meta?.progressToken;
            let step = 0;
            const progress = message => {
              if (typeof token !== 'string' && !Number.isSafeInteger(token)) return;
              void send(undefined, { method: 'notifications/progress', params: { progressToken: token, progress: ++step, message } })
                .catch(cancel);
            };
            stops.add(cancel);
            const done = Promise.resolve(callTool(() => tools({ origin: `connector/${clientName}`, signal: controller.signal, progress }), params, undefined, { label, rewrite }))
              .then(result => send(id, { result })).catch(cancel).finally(() => {
                stops.delete(cancel);
                runningImage = undefined;
                closeRetired();
              });
            runningImage = { id, cancel, done };
            continue;
          }
          // The owner has up to a minute to answer the prompt. Other requests are answered meanwhile.
          if (method === 'tools/call' && params.name === runAccessName && !pinned) {
            const done = Promise.resolve(callTool(() => tools(), params, undefined, { label, rewrite })).then(result => send(id, { result }))
              .catch(() => send(id, { result: { isError: true, content: [{ type: 'text', text: 'The run access request failed.' }] } }))
              .catch(() => { /* the chat app is gone */ })
              .finally(() => { asking.delete(done); closeRetired(); });
            asking.add(done);
            continue;
          }
          if (method === 'tools/list') {
            try {
              result = { tools: listTools(tools(), routing, pinned) };
            } catch (failure) {
              let message = 'Could not list the tools.';
              if (sqliteError(failure)) {
                const logged = logDatabaseError(failure, { tool: 'tools_list', label, outcome: 'not retried' });
                message = databaseMessage(failure, { logged });
              }
              await error(id, -32603, message);
              continue;
            }
            break;
          }
          if (!pinned && params.name === 'spar_list_projects') {
            try {
              const current = hubIdentity();
              if (!current) throw new Error('Hub file is unavailable.');
              if (current !== identity) await reopen(db);
            } catch (cause) {
              if (cause.code === 'SPAR_HUB_NEWER') {
                await error(id, -32001, restarting);
                continue;
              }
              await error(id, -32603, 'Could not open the current hub. Try listing projects again.');
              continue;
            }
          }
          const used = db;
          if (!pinned && runWaitTools.has(params.name)) {
            const controller = new AbortController();
            const token = params._meta?.progressToken;
            let step = 0;
            const canWait = params.name !== 'spar_get_run' || explicitRunWait(params.arguments, params.name);
            const onProgress = canWait && (typeof token === 'string' || Number.isInteger(token)) ? message => {
              if (controller.signal.aborted || hangup.signal.aborted) return;
              return send(undefined, { method: 'notifications/progress', params: {
                progressToken: token, progress: ++step, message
              } });
            } : undefined;
            runWaits.set(id, { onProgress, cancelled: controller.signal, cancel: () => controller.abort() });
          }
          result = attempt(used, params, arrived, undefined, false, runWaits.get(id));
          if (result?.[databaseFailure]) {
            retryLater(id, params, result[databaseFailure], arrived, used);
            continue;
          }
          if (backgrounded(params.name, result) || (searchTools.has(params.name) && typeof result?.then === 'function')) {
            // A run tool can wait up to 50 seconds, so it answers when ready and other requests go on.
            // callTool turns a failed run into an error result, so only a broken pipe ends up in catch.
            // A run tool that failed before its first player started is handed to the retry.
            const done = result.then(result => result?.[databaseFailure]
              ? retryLater(id, params, result[databaseFailure], arrived, used) : send(id, { result }),
            () => send(id, { result: { isError: true, content: [{ type: 'text', text: 'The run request failed.' }] } }))
              .catch(() => { /* the chat app is gone */ }).finally(() => { waiting.delete(done); closeRetired(); });
            waiting.add(done);
            continue;
          }
          // Any other promise (none today) is awaited in line, as before run waits existed.
          if (typeof result?.then === 'function') {
            try { result = await result; } finally { closeRetired(); }
          }
          if (result?.[databaseFailure]) {
            retryLater(id, params, result[databaseFailure], arrived, used);
            continue;
          }
          break;
        default:
          await error(id, -32601, 'Method not found.');
          continue;
      }
      await send(id, { result });
    }
    // The chat app closed its end: close any open run access prompt before waiting for it.
    disconnect();
    // Waiting spar_get_run calls stop on the hangup above and answer at once.
    await Promise.all(waiting);
    await Promise.all(retrying);
    await runningImage?.done;
    await Promise.all(asking);
    // A retired worker lets its runs and checks end on their own. A stop from the front cancels them.
    while (retiring && stops.size) await new Promise(resolve => setTimeout(resolve, 200));
  } finally {
    for (const cancel of stops) cancel();
    process.stdout.off('error', onOutputError);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await stopCleaner();
    db.close();
    for (const old of retired) { try { old.close(); } catch { /* already broken */ } }
    if (front) {
      finished = true;
      front.off('message', onMessage);
      front.off('disconnect', onDisconnect);
      if (front.connected) front.disconnect();
    }
  }
}

module.exports = { runMcp, offline, callTool, versions, backgrounded, openWhenFree, recovery };
