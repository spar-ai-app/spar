'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const run = require('./run');
const sandbox = require('./grok-sandbox');
const proxy = require('./grok-proxy');
const keychain = require('./grok-keychain');
const { reader, EVENTS } = require('./grok-stream');
const { OUTPUT_LIMIT } = require('./code-prompt');

const name = 'Grok (via Cursor)';
const bin = 'cursor-agent';
const refusal = name + ' runs only on a Mac. spar cannot contain it on this computer, so it does not start it here. Choose another player, or use Grok through spar on your Mac.';
const otherUse = name + ' plays only in chat, code matches, spar plan and chat app runs.';
const planNotice = 'Grok joins a plan only when you name it: add grok to --players.';
const keyRefusal = name + ' plays on your Cursor plan, not on an API key. Use spar runs always-player grok to add it to runs.';
const codeRefusal = name + ' proposes code as a diff. Add --write-scope, allow at least two turns and choose Claude or ChatGPT as the reviewer.';
const reviewRefusal = name + ' reviews code from the second seat. Allow at least two turns and put Claude, ChatGPT, Gemini or a local player first.';
const reviewNotice = name + ' only reviews here. The task, attached files, recalled text, the writer\'s report, Grok\'s earlier review, the diff and the changed files go to Cursor and xAI as text.';
const webWarning = name + ' may still search the web. spar cannot turn that off. Use --no-web to refuse it.';
// Shown with every run that includes Grok, before anything is sent.
const runNotice = name + ' sends its prompt to Cursor and xAI. It gets no tools and no web search from spar, but spar cannot prove that Cursor never searches. Usage is unknown.';
// The unit is the connection: spar cannot see single apps or chats behind one label.
const sharedNotice = 'Each connection shows the Grok notice before its first run, and again after 30 days. Apps that share one label share the answer: once one of them has shown it, the others start at once.';
// In a code match the player also gets files that nobody attached.
const scopeNotice = 'The text of files in --write-scope goes to Cursor and xAI too. If the project\'s test fails on a copy with Grok\'s change, up to ' + OUTPUT_LIMIT + ' characters of what it printed go there too, unless it looks like it holds a password or key.';
const contextNotice = 'Recalled text and attached files in the Grok prompt go to Cursor and xAI too.';
// Room for the files in a code prompt. A cautious figure: Cursor does not report the real limit.
const CONTEXT_TOKENS = 100000;
const lifetime = 30 * 86400000;
const limitMessage = 'Grok needs a current confirmation. Check https://grok.com/dashboard/billing and turn off or cap extra charges. Then run spar players limit grok off or spar players limit grok capped.';
const login = 'Cursor is signed out. In a terminal, run spar players signin grok.';
// The flag tells spar --solo and the connector why there is no answer (lib/solo-result.js).
const signInError = message => Object.assign(new Error(message), { signedOut: true });
const gate = 'Grok has no current safety pass for this Cursor version and sandbox. Run spar runs probe grok.';
const noWeb = 'Grok cannot prove that web search stays off, so it cannot join a --no-web match. Remove --no-web or choose another player.';
// Added to every prompt. Any tool start ends the turn, so Grok is told up front.
const NOTE = '\n\nYou have no tools in this run, and no web search. Do not call any. Answer in plain text.';
// The same, for the turn that writes a diff.
const CODE_NOTE = '\n\nYou have no tools in this run, and no web search. Do not call any. Answer in the form above: one ```diff block and at most five short lines, or one line MISSING: without a diff.';
// Bump when the probe or the event check changes, so earlier passes stop counting.
const PROBE_REVISION = 29;
const limits = ['off', 'capped'];
const credits = ['none', 'promotional', 'purchased', 'both'];
const creditMessage = 'Check the credit balances at https://grok.com/dashboard/billing, then run spar players credits grok with none, promotional, purchased or both.';

function data() {
  if (process.platform !== 'darwin') throw new Error(refusal);
  const home = fs.realpathSync(os.homedir());
  const dir = path.join(home, '.spar');
  require('./players').directory(dir, true);
  return dir;
}

async function recordLimit(value) {
  if (!limits.includes(value)) throw new Error(limitMessage);
  await saveAnswer('grok-limit', value);
}

async function recordCredits(value) {
  if (!credits.includes(value)) throw new Error(creditMessage);
  await saveAnswer('grok-credits', value);
}

// An answer about billing is about an account, so there has to be one, and it must not change before the answer is
// written. The lock is the one a sign-in and a turn hold.
async function saveAnswer(name, value) {
  const dir = data();
  // No waiting: an answer given before a sign-in must not be written after it.
  const release = await lock(dir, undefined, 0);
  let temp;
  try {
    if (!keychain.exists(dir)) throw signInError(keychain.signIn);
    temp = fs.mkdtempSync(path.join(dir, 'limit-'));
    const record = JSON.stringify({ value, recordedAt: Date.now() });
    fs.writeFileSync(path.join(temp, 'value'), record, { mode: 0o600, flag: 'wx' });
    fs.renameSync(path.join(temp, 'value'), path.join(dir, name));
  } finally {
    try { if (temp) fs.rmSync(temp, { recursive: true, force: true }); } finally { release(); }
  }
}

const readLimit = dir => readAnswer(dir, 'grok-limit', limits);

function readAnswer(dir, name, allowed) {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.uid !== process.getuid() || stat.size > 64) return null;
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
  if (!allowed.includes(record?.value) || !Number.isSafeInteger(record.recordedAt)) return null;
  if (record.recordedAt < 0 || record.recordedAt > Date.now() + 300000) return null;
  return { value: record.value, expiresAt: record.recordedAt + lifetime };
}

function checkLimit(dir) {
  const record = readLimit(dir);
  if (!record || Date.now() >= record.expiresAt) throw new Error(limitMessage);
}

function limitStatus() {
  const record = readLimit(data());
  if (!record) return 'No Grok confirmation is recorded. ' + limitMessage;
  const answer = `Recorded Grok extra charges as ${record.value}.`;
  const expiry = new Date(record.expiresAt).toISOString();
  if (Date.now() >= record.expiresAt) return `${answer} Confirmation expired ${expiry}. ${limitMessage}`;
  return `${answer} Confirmation expires ${expiry}.`;
}

// Three separate things, all about the account of the last sign-in (see signIn). A turn uses only the keychain that
// signIn fills, so a sign-in to Cursor outside spar never changes the account behind these answers. Cursor reports none of them, so spar repeats only what the owner recorded and
// never says which one paid for a turn.
function billingFacts() {
  const dir = data();
  const describe = (record, words, missing) => !record ? missing
    : `${words(record.value)}, as you recorded on ${new Date(record.expiresAt - lifetime).toISOString().slice(0, 10)}` +
      (Date.now() >= record.expiresAt ? '. That is more than 30 days ago, so check again' : '');
  return {
    plan_allowance: 'unknown, Cursor does not report it',
    extra_charges: describe(readLimit(dir), value => value, 'not recorded'),
    credits: describe(readAnswer(dir, 'grok-credits', credits), value => value === 'both' ? 'promotional and purchased' : value, 'not recorded'),
  };
}

// One line for spar players list, from what is recorded here. Starts nothing.
function listLine() {
  const refused = connectorRefusal();
  const parts = ['grok', name];
  if (process.platform !== 'darwin') return [...parts, refused, 'usage unknown'].join(' | ');
  const record = readLimit(data());
  const facts = billingFacts();
  const when = record && new Date(record.expiresAt).toISOString().slice(0, 10);
  return [...parts, refused ? 'not ready. ' + refused : 'ready for this Cursor version',
    !record ? 'confirmation of extra charges missing'
      : `extra charges ${record.value}, confirmation ${Date.now() >= record.expiresAt ? 'expired' : 'expires'} ${when}`,
    'credits ' + facts.credits, 'usage unknown'].join(' | ');
}

function billingNotice() {
  const facts = billingFacts();
  return `Grok billing: plan allowance ${facts.plan_allowance}. Extra charges: ${facts.extra_charges}. Credits: ${facts.credits}. Cursor decides which one a turn uses, and spar cannot see it.`;
}

const billing = /quota|billing|(?:usage|rate|spend|spending) limit|limit (?:reached|exceeded)|credits?\b|payment|\b(?:429|402)\b/i;
const signedOut = /\bsigned out\b|\bnot (?:logged|signed) in\b|\bunauthenticated\b|\bunauthorized\b|authentication (?:required|failed)|\b401\b/i;

// A log holds fixed facts only. Raw output can carry sign-in headers and private text, so it is never kept.
function saveDetails(facts) {
  try {
    const folder = path.join(data(), 'grok-errors');
    require('./players').directory(folder, true, true);
    const stamp = Date.now() + '-' + process.hrtime.bigint().toString().padStart(20, '0');
    const file = path.join(folder, stamp + '.json');
    // wx plus O_NOFOLLOW. Never open an existing entry, including a dangling link.
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
    fs.writeFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...facts }, null, 2) + '\n',
      { mode: 0o600, flag: O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW });
    const names = fs.readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort();
    // Earlier versions kept raw output in .log files. Remove them.
    const raw = names.filter(name => /^\d{13}-\d{20}\.log$/.test(name));
    const old = names.filter(name => /^\d{13}-\d{20}\.json$/.test(name)).slice(0, -5);
    for (const entry of [...raw, ...old]) fs.rmSync(path.join(folder, entry), { force: true });
    return ' Details: ' + file;
  } catch {
    return ' Details unavailable.';
  }
}

// Process outcomes come first. Text is only searched where Cursor reports errors: stderr and an error
// result. The reply itself is never searched, so words in an answer cannot change the reason.
function failure({ stage, code = null, stderr = '', stdout = '', errorText = '', timedOut, missingSandbox, breach, withdrawalFailed, events, stdoutBytes }) {
  const text = stderr + '\n' + errorText;
  let kind = 'failed', message = 'cursor-agent failed or returned an invalid or empty reply.';
  if (breach) [kind, message] = ['breach', 'Grok tried something a chat turn must not do (' + breach + '). spar stopped it and discarded the reply.'];
  else if (missingSandbox || (code !== 0 && /^sandbox-exec:/m.test(stderr))) [kind, message] = ['sandbox', 'Cursor sandbox-exec failed. ' + refusal];
  else if (timedOut) [kind, message] = ['timeout', 'cursor-agent timed out.'];
  else if (billing.test(text)) [kind, message] = ['billing', 'Grok stopped because of quota or billing. Check https://grok.com/dashboard/billing.'];
  else if (signedOut.test(text)) [kind, message] = ['signed out', login];
  else if (/timed? ?out|ETIMEDOUT/i.test(text)) [kind, message] = ['timeout', 'cursor-agent timed out.'];
  if (withdrawalFailed) message += ' spar could not withdraw the Grok safety pass. Run spar runs probe grok.';
  const error = new Error(message + saveDetails({ stage, kind, exit_code: code, breach: breach ?? null, events: events ?? null,
    stdout_bytes: stdoutBytes ?? Buffer.byteLength(stdout), stderr_bytes: Buffer.byteLength(stderr) }));
  // Without the file path, for chat apps.
  error.plain = message;
  if (timedOut) error.timedOut = true;
  if (kind === 'signed out') error.signedOut = true;
  if (kind === 'billing') error.usageLimit = true;
  if (breach) error.discardReply = error.breach = true;
  return error;
}

// One Cursor process at a time. Cursor replaces its sign-in by deleting and adding it, so two turns at
// once could each miss the other's token. A second turn waits for the first.
async function lock(dir, signal, timeoutMs) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    try { return require('./connector-gemini').lockGeminiFile(dir, 'grok.lock', 'probe'); }
    catch (error) { if (error.code !== 'GEMINI_LOCK_BUSY') throw error; }
    if (Date.now() >= until) throw Object.assign(new Error('Another Grok turn or sign-in is still running. Try again when it ends.'), { timedOut: true });
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

const TURN = /^grok-turn-[A-Za-z0-9]{6}$/;
// Call under the lock: every turn folder found then was left by a spar that was killed.
// One that a leftover program still writes in may not go at once. Nothing reads it, and the next turn tries again.
function sweep(dir) {
  for (const name of fs.readdirSync(dir)) {
    if (!TURN.test(name)) continue;
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 3 }); } catch { /* Tried again next time. */ }
  }
}

// Runs task with fresh private folders, removed afterwards. pending: for a sign-in, which gets a keychain folder of
// its own in there and cannot reach the one in use.
async function withFolders({ signal, timeoutMs = 1800000, rules, pending }, task) {
  const dir = data();
  const release = await lock(dir, signal, timeoutMs);
  let base;
  try {
    sweep(dir);
    const active = keychain.folder(dir);
    require('./players').directory(active, true, true);
    base = fs.mkdtempSync(path.join(dir, 'grok-turn-'));
    const account = pending ? path.join(base, 'keychain') : active;
    if (pending) fs.mkdirSync(account, { mode: 0o700 });
    return await task({ dir, folders: sandbox.turnFolders(base, account, { rules }), account });
  } finally {
    try { if (base) fs.rmSync(base, { recursive: true, force: true }); } finally { release(); }
  }
}

const networkFailure = /ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|network|proxy|fetch failed|socket hang up|connect failed/i;

function turnReason({ breach, aborted, result, error, proxyError, code, stderr }) {
  if (breach) return 'breach';
  if (aborted || error?.name === 'AbortError') return 'stop';
  // A quota error explains more than the connection that failed with it.
  if (result?.is_error === true && (!proxyError?.network || billing.test(String(result.result)))) return 'result';
  if (error?.timedOut) return 'timeout';
  if (error && !error.network) return 'error';
  if (proxyError?.connectionLimit) return 'limit';
  if (!error && !result && code && billing.test(stderr)) return 'other';
  if (error?.network || proxyError?.network || (!result && code && networkFailure.test(stderr))) return 'network';
  return 'other';
}

function withShutdown(reason, shutdown) {
  if (!shutdown) return reason;
  // AbortSignal.reason can be a DOMException with a read-only message.
  const message = (reason?.message ?? String(reason)) + ' ' + shutdown.message;
  if (!(reason instanceof Error) || !Object.isExtensible(reason)) {
    return Object.assign(new Error(message, { cause: reason }), { name: reason?.name ?? 'AbortError', shutdown: true });
  }
  Object.defineProperty(reason, 'message', { value: message, configurable: true });
  reason.shutdown = true;
  return reason;
}

function validReply(result) {
  return result?.is_error === false && typeof result.result === 'string' && result.result.trim();
}

async function launch(seat, args, { folders, account }, options, events) {
  let response, error, reason, shutdown;
  const { signal } = options;
  try {
    await proxy.withProxy(async (port, status) => {
      try {
        response = await run.runCli(bin, args, { launch: seat.launch, cwd: folders.work, env: sandbox.environment(folders.home, port),
          sandboxProfile: sandbox.profile({ install: seat.install, ...folders, keychains: account, port }), ...options });
      } catch (cause) { error = cause; }
      // Capture the child outcome before withProxy starts closing connections.
      // A timeout can reject while the last stream line is still arriving.
      const proxyError = status();
      const outcome = result => {
        const success = response?.code === 0 && (!events || validReply(result));
        return turnReason({ ...response, error, aborted: signal?.aborted, result, proxyError: success ? null : proxyError });
      };
      reason = outcome(events?.state.result);
      // Only a turn that failed can have been cut off. After a success every line must be complete.
      const succeeded = response?.code === 0 && validReply(events?.state.result);
      if (events && !error) reason = outcome(events.finish(!succeeded && (reason === 'stop' || reason === 'network' || Boolean(proxyError?.network))).result);
      if (reason === 'stop') error = signal?.reason ?? error;
      if (reason === 'limit') error = proxyError;
      if (reason === 'network') error = proxy.networkError();
    });
  } catch (cause) {
    if (cause.shutdown) shutdown = cause;
    else throw cause;
  }
  if (events) return { ...response, reason, error, shutdown };
  if (error || reason === 'stop') throw withShutdown(error, shutdown);
  if (shutdown) throw shutdown;
  return response;
}

// Set when a pass could not be withdrawn: the passes on disk at that moment. A later probe, also one in
// another terminal, writes a new pass, so this session stops refusing then.
let blockedPasses = null;
const blockFile = dir => path.join(dir, 'grok-pass-blocked');
const passes = () => JSON.stringify(require('./connector-recipes').readPasses().filter(pass => pass?.provider === 'grok'));
const READY = 'ready  ', BLOCKED = 'blocked';

function probePassed(dir) {
  fs.rmSync(blockFile(dir), { force: true });
  blockedPasses = null;
}

// Opened before a turn starts. A breach can then mark it in place, which needs no free space and no new
// file. A turn that was killed leaves it at ready, which does not block. Anything else does.
function openMarker(dir) {
  const file = blockFile(dir);
  const { O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW = 0 } = fs.constants;
  let fd;
  try {
    const found = fs.lstatSync(file, { throwIfNoEntry: false });
    fd = fs.openSync(file, O_RDWR | O_NOFOLLOW | (found ? 0 : O_CREAT | O_EXCL), 0o600);
    if (!found) fs.writeSync(fd, READY, 0);
    const bytes = Buffer.alloc(READY.length + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    let blocked = bytes.toString('utf8', 0, count) !== READY;
    return {
      blocked,
      block() {
        blocked = true;
        fs.writeSync(fd, BLOCKED, 0);
        fs.fsyncSync(fd);
      },
      close() {
        fs.closeSync(fd);
        if (!blocked) fs.rmSync(file, { force: true });
      },
    };
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    throw new Error('spar could not prepare the Grok safety marker ' + file + ' (' + (error.code || 'failed') + '). Check that folder and the free disk space.');
  }
}

// Keep the version read, pass check and any revocation under the same lock as the launch.
async function withPass(seat, options, task) {
  checkLimit(data());
  return withFolders(options, async place => {
    checkLimit(place.dir);
    const marker = openMarker(place.dir);
    try { return await checkedTask(seat, options, place, marker, task); }
    finally { marker.close(); }
  });
}

async function checkedTask(seat, options, place, marker, task) {
  let recipe;
  if (!options.probing) {
    if (marker.blocked || (blockedPasses !== null && blockedPasses === passes())) throw new Error(gate);
    // Before anything of Cursor starts, also for its version: a program that needs a locked keychain makes macOS ask you.
    keychain.unlock(place.dir, seat.install, place.folders);
    const current = await version(seat, place, options.signal);
    seat.version = current;
    recipe = { id: recipeId(seat) };
    if (require('./connector-recipes').probeStatus('grok', current, process.platform, undefined, false, null, recipe) !== 'current') {
      throw new Error(gate);
    }
  }
  keychain.unlock(place.dir, seat.install, place.folders);
  checkLimit(place.dir);
  return task(place, reason => {
    if (options.probing && options.onViolation) return options.onViolation(reason);
    // The marker comes first and stays until a probe passes, whatever happens to the list of passes.
    let marked = true;
    try { marker.block(); } catch { marked = false; }
    try {
      require('./connector-probe').savePass('grok', recipe ?? { id: recipeId(seat) }, null, null, false);
      if (!marked) blockedPasses = passes();
    } catch {
      // This session refuses too, until a probe writes a new pass.
      blockedPasses = passes();
      return false;
    }
  });
}

async function invoke(seat, args, place, { stage, input = '', signal, timeoutMs, onData, events, child }) {
  let stdoutBytes = 0;
  try {
    const response = await launch(seat, args, place, { ...child, input, signal, timeoutMs, onData(chunk) {
      stdoutBytes += Buffer.byteLength(chunk);
      onData?.(chunk);
    } }, events);
    return { ...response, stdoutBytes };
  } catch (error) {
    if (signal?.reason === error || error.name === 'AbortError' || error.shutdown || error.network || error.connectionLimit) throw error;
    const missingSandbox = error.code === 'ENOENT' && !fs.existsSync('/usr/bin/sandbox-exec');
    throw failure({ stage, missingSandbox, timedOut: error.timedOut, stdoutBytes });
  }
}

// found: as PATH names it. command: the real file.
function locate() {
  const found = run.which(bin);
  if (!found) throw new Error('Install cursor-agent, then run spar players signin grok.');
  const command = fs.realpathSync(found);
  return { found, command, ...sandbox.bundle(command) };
}

// Every file a start of Cursor runs. A code match checks where they are before the first start.
const launchFiles = seat => [seat.found, seat.command, seat.launch.command, ...seat.launch.prefix];

const chatArgs = model => ['-p', '--mode', 'ask', '--sandbox', 'enabled', '--output-format', 'stream-json', '--model', model];

// Ties a probe pass to the installed files, the sandbox, Cursor's rules, the arguments and the event check.
function recipeId(seat = locate(), files = sandbox.fingerprint(seat.install)) {
  return sandbox.recipeId({ files, args: chatArgs('<model>'), NOTE, CODE_NOTE, EVENTS, PROBE_REVISION });
}

async function version(seat, place, signal) {
  // Alone it needs no sign-in, so it gets a folder without a keychain.
  if (!place) return withFolders({ timeoutMs: 30000, signal, pending: true }, locked => version(seat, locked, signal));
  const { code, stdout } = await invoke(seat, ['--version'], place, { stage: 'version', timeoutMs: 30000, signal });
  const value = stdout.trim();
  if (code !== 0 || !/^[\w.+-]{1,64}$/.test(value)) throw new Error('spar could not read the cursor-agent version.');
  return value;
}

// The Grok models a finished list names. A command that failed lists nothing, whatever it printed.
function listedModels(response) {
  if (response.code !== 0) throw failure({ stage: 'models', ...response });
  const text = response.stdout.replace(/\p{Cf}/gu, '');
  const ids = text.split(/\r?\n/).flatMap(line => {
    const match = /^\s*((?:cursor-)?grok-[a-zA-Z0-9._-]+)\s+-\s+\S/.exec(line);
    return match ? [match[1]] : [];
  });
  return { ids, none: !ids.length && /No models available for this account/i.test(text) };
}

async function models(seat, probing, signal) {
  const response = await withPass(seat, { timeoutMs: 60000, probing, signal }, place =>
    invoke(seat, ['models'], place, { stage: 'models', timeoutMs: 60000, signal }));
  const { ids, none } = listedModels(response);
  if (none) throw signInError(login);
  if (!ids.length) throw failure({ stage: 'models', ...response });
  return ids;
}

// One Cursor turn. observe is for the probe: it records tool events instead of stopping at the first.
function turn(seat, args, options) {
  return withPass(seat, options, (place, revoke) => chat(seat, args, place, options, revoke));
}

async function chat(seat, args, place, { prompt, signal, timeoutMs = 1800000, child, observe = false, probing, expectedTool, onEvidence, onPlace, rules }, revoke) {
  const stop = new AbortController();
  const end = () => stop.abort(signal.reason);
  signal?.addEventListener('abort', end, { once: true });
  let withdrawalFailed = false;
  const work = rules === false ? place.folders.work : undefined;
  const events = reader({ observe, probing, expectedTool, work, onBreach: () => stop.abort(), onViolation(reason) {
    withdrawalFailed = revoke(reason) === false;
  } });
  let response;
  try {
    signal?.throwIfAborted();
    await onPlace?.(place.folders);
    signal?.throwIfAborted();
    // The probe names a file in the turn's work folder before that folder exists.
    const input = probing && prompt ? prompt.replaceAll('<work>', place.folders.work) : prompt;
    response = await invoke(seat, args, place, { stage: 'turn', child, events, input, signal: stop.signal, timeoutMs, onData(chunk) {
      events.push(chunk);
      onEvidence?.({ tools: [], raw: chunk });
    } });
  } finally {
    signal?.removeEventListener('abort', end);
    if (!response || response.error) events.finish(!response || ['timeout', 'network', 'stop'].includes(response.reason));
    onEvidence?.({ unnamed: events.state.unnamed, tools: events.state.tools, interactions: events.state.interactions, raw: '',
      ...place.folders, install: seat.install, keychains: place.account });
  }
  const { breach, result, counts, tools } = events.state;
  const { error, shutdown, code, stderr, stdoutBytes } = response;
  const facts = { stage: 'turn', events: counts, code, stderr, stdoutBytes };
  if (breach) throw withShutdown(failure({ ...facts, breach, withdrawalFailed }), shutdown);
  switch (response.reason) {
    case 'limit': case 'network': case 'stop': throw withShutdown(error, shutdown);
    case 'result': {
      const errorText = typeof result.result === 'string' ? result.result : '';
      throw withShutdown(Object.assign(failure({ ...facts, errorText }), { errorResult: true }), shutdown);
    }
    case 'timeout': throw withShutdown(failure({ ...facts, timedOut: true }), shutdown);
  }
  if (code !== 0 || !validReply(result)) {
    const missingSandbox = error?.code === 'ENOENT' && !fs.existsSync('/usr/bin/sandbox-exec');
    throw withShutdown(failure({ ...facts, missingSandbox }), shutdown);
  }
  if (shutdown) throw shutdown;
  return { result, tools, interactions: events.state.interactions };
}

// What Grok states about itself, the same in a terminal and in a run. A new statement about it goes here.
const seatFacts = () => ({ id: 'grok', name, bin, color: 'blue', billing: 'unknown', billingDetails: billingFacts, webWarning, notice: runNotice, contextNotice });

// The callers refuse a turn with no tools before this. A turn that still asks for it is not sent.
function refuseNoTools(noTools) {
  if (noTools) require('./connector-recipes').requireNoTools({ id: 'grok' });
}

// seat: already found and checked by the caller, so that very program is the one that starts.
async function prepare(requested, { web, probing = false, signal, seat } = {}) {
  if (web === false) throw new Error(noWeb);
  const dir = data();
  seat ??= locate();
  if (!keychain.exists(dir)) throw signInError(keychain.signIn);
  checkLimit(dir);
  const ids = await models(seat, probing, signal);
  const model = requested ?? (ids.includes('grok-4.7-medium') ? 'grok-4.7-medium' : ids[0]);
  if (!ids.includes(model)) {
    const plain = 'Choose a listed Grok model: ' + ids.join(', ') + '.';
    throw Object.assign(new Error(plain), { plain });
  }
  return {
    ...seatFacts(), model, billingNotice: billingNotice(), command: seat.command, ids, seat, proposesCode: true, refusesSecrets: true, reviewRefusal, reviewNotice,
    scopeNotice, noteBytes: Buffer.byteLength(NOTE), details: { cli_version: seat.version, sign_in: 'cursor' }, context_tokens: CONTEXT_TOKENS,
    async play({ prompt, code, writesDiff, signal, provenance, timeoutMs, child, onLaunch, noTools }) {
      refuseNoTools(noTools);
      if (code) throw new Error(codeRefusal);
      if (provenance) Object.assign(provenance, { player: 'grok', model, usage: null });
      const { result: reply } = await turn(seat, chatArgs(model), { prompt: prompt + (writesDiff ? CODE_NOTE : NOTE), signal, timeoutMs, child: { ...child, onLaunch }, probing });
      if (provenance && typeof reply.session_id === 'string') provenance.session_id = reply.session_id;
      return { text: reply.result, session: null };
    },
  };
}

// The installed files are hashed again only when one of them changed. A launch always hashes them.
let hashed = {};
function quickRecipeId(seat) {
  const facts = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const { ino, size, mode, mtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true });
      facts.push([file, ino, size, mode, mtimeNs, ctimeNs].join(':'));
      if (entry.isDirectory()) walk(file);
    }
  })(seat.install);
  const key = facts.sort().join('\n');
  if (hashed.key !== key) hashed = { key, files: sandbox.fingerprint(seat.install) };
  return recipeId(seat, hashed.files);
}

// Did the owner set Grok up here? Only then do chat app player lists name it: Cursor alone may be there
// for other work.
function present() {
  try { return process.platform === 'darwin' && keychain.exists(path.join(os.homedir(), '.spar')); }
  catch { return false; }
}

// Why Grok may not play in a chat app run right now, or null. Starts nothing. The turn checks all of it
// again under its lock, with the version.
function connectorRefusal() {
  if (process.platform !== 'darwin') return refusal;
  try {
    const dir = data();
    const seat = locate();
    if (!keychain.exists(dir)) return keychain.signIn;
    checkLimit(dir);
    const id = quickRecipeId(seat);
    const passed = require('./connector-recipes').readPasses().some(pass => pass?.provider === 'grok' &&
      pass.platform === 'darwin' && pass.passed === true && pass.recipe === id);
    return passed && !markerBlocked(dir) && !(blockedPasses !== null && blockedPasses === passes()) ? null : gate;
  } catch (error) {
    // A chat app reads this, so it never carries a path.
    return error.code || error.message.includes(os.homedir()) ? name + ' could not be checked. Run spar doctor on this Mac.' : error.message;
  }
}

function markerBlocked(dir) {
  try { return fs.readFileSync(blockFile(dir), 'utf8') !== READY; }
  catch (error) { return error.code !== 'ENOENT'; }
}

// Which sentences a chat must have seen before its first Grok run: that the prompt goes to Cursor and
// xAI, and, with recall or files, that those go there too. A changed sentence is a new one.
const noticeKeys = context => [runNotice, ...(context ? [contextNotice] : [])]
  .map(text => createHash('sha256').update(text).digest('hex').slice(0, 16));

const plainErrors = [refusal, gate, limitMessage, login, noWeb, keychain.signIn, keychain.locked, keychain.busy];
// What a chat app may see of a failed turn: fixed sentences only, never a path or Cursor's output.
function plainReason(error, otherwise = name + ' did not finish its turn.') {
  if (error.plain) return error.plain;
  if (error.network || error.connectionLimit || plainErrors.includes(error.message)) return error.message;
  return otherwise;
}

// The seat for chat app, phone, web and remote runs. The same turn as in a terminal chat, in the same
// sandbox, with a supervisor that ends it when the app or its lease goes away.
function connectorPlayer() {
  let ready;
  const agent = {
    // Cursor does not say whether the plan, credits or extra charges paid for a turn: billing stays unknown.
    ...seatFacts(), login: 'spar players signin grok', alwaysWeb: true,
    async signedIn(_keepKeys, _cwd, _top, onMethod, _connector, signal) {
      try {
        if (!keychain.exists(data())) return false;
        ready = await prepare(undefined, { signal });
        onMethod?.('subscription');
        return true;
      } catch (error) {
        return [login, keychain.signIn].includes(error.message) ? false : null;
      }
    },
    // For the run record, once signedIn has read them inside the sandbox.
    details: () => ready ? { cli_version: ready.seat.version, sign_in: 'cursor', requested_model: agent.requestedModel ?? ready.model } : {},
    async checkModel(model, signal) {
      ready = await prepare(model, { signal });
      return ready.model;
    },
    play(options) {
      refuseNoTools(options.noTools);
      if (!options.connector) throw new Error(otherUse);
      const recipes = require('./connector-recipes');
      const stopped = recipes.connectorRefusal('grok');
      if (stopped) throw new Error(stopped);
      return recipes.recipes.grok.play(agent, options);
    },
    async turn({ prompt, web, model, signal, timeoutMs, onOutput, watchLease, onWarning, provenance, onLaunch }) {
      // True says that the request was shown as one that may search. Without it nothing is sent.
      if (web !== true) throw new Error(noWeb);
      try {
        if (!ready || (model && ready.model !== model)) ready = await prepare(model, { signal });
        const { text } = await ready.play({ prompt, signal, timeoutMs, provenance, onLaunch, child: { guarded: true, onOutput, watchLease } });
        return { text, session: null };
      } catch (error) {
        if (signal?.aborted && !error.breach) throw signal.reason;
        const reason = plainReason(error);
        if (error.breach) throw Object.assign(new Error(reason), { lockdown: true, kind: 'Grok tool or event', discardReply: true });
        onWarning?.(reason);
        throw Object.assign(new Error(reason), { discardReply: true, ...(error.timedOut && { timedOut: true }),
          ...(error.signedOut && { signedOut: true }), ...(error.usageLimit && { usageLimit: true }) });
      }
    },
  };
  return agent;
}

// The sign-in link, joined again: Cursor wraps it over several lines.
function signInLink(output) {
  const text = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const match = /(https:\/\/cursor\.com\/loginDeepControl\?[\s\S]*?)\n\s*\n/.exec(text);
  const link = match?.[1].replace(/\s+/g, '');
  return link && /^https:\/\/cursor\.com\/loginDeepControl\?[\w=&%.~-]+$/.test(link) ? link : null;
}

// The person signs in on Cursor's own page. The token goes from Cursor straight into Grok's keychain.
async function signIn(say) {
  if (process.platform !== 'darwin') throw new Error(refusal);
  if (process.env.SPAR_PLAYER) throw new Error('Only you can sign Grok in, from a terminal.');
  const seat = locate();
  await withFolders({ timeoutMs: 5000, pending: true }, async place => {
    keychain.create(place.dir, place.account, seat.install, place.folders);
    let output = '', shown = false;
    const response = await launch(seat, ['login'], place, { info: true, timeoutMs: 600000, onData(chunk) {
      output += chunk;
      const link = !shown && signInLink(output);
      if (!link) return;
      shown = true;
      say('Open this link in your browser and sign in to Cursor. It works for 10 minutes:');
      say(link);
      say('Waiting for you to finish in the browser...');
    } }).catch(error => { throw error.timedOut ? new Error('The Cursor sign-in was not finished in 10 minutes. Run spar players signin grok again.') : error; });
    if (response.code !== 0) throw new Error('The Cursor sign-in did not finish. Run spar players signin grok again.');
    const check = await invoke(seat, ['models'], place, { stage: 'models', timeoutMs: 60000 });
    if (!listedModels(check).ids.length) throw new Error('Cursor is signed in, but it lists no Grok model for this account.');
    keychain.replace(place.dir, place.account);
  });
  say('Grok is signed in. spar cannot tell whether this is the same Cursor account, so an earlier answer about extra charges or credits no longer counts. ' + limitMessage + ' After that, run spar runs probe grok.');
}

module.exports = { CONTEXT_TOKENS, noticeKeys, plainReason, codeRefusal, reviewRefusal, reviewNotice, otherUse, planNotice, keyRefusal, webWarning, runNotice, contextNotice, scopeNotice, sharedNotice, launchFiles, listLine, present, connectorRefusal, connectorPlayer, data, probePassed, turnReason, prepare, recordLimit, limitStatus, recordCredits, creditMessage, billingFacts, billingNotice, refusal, name, noWeb, gate, recipeId, version, locate, turn, chatArgs, signIn, signInLink };
