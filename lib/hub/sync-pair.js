'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline/promises');
const { setTimeout: delay } = require('node:timers/promises');
const sync = require('./sync');

const terminalOnly = command => new Error('Run ' + command + ' in a terminal, not inside an AI session.');

function inAiSession() {
  const { CLAUDECODE, CODEX_THREAD_ID, CODEX_SESSION_ID, GEMINI_CLI } = process.env;
  return Boolean(CLAUDECODE || CODEX_THREAD_ID || CODEX_SESSION_ID || GEMINI_CLI);
}

function requireTerminal(command = 'this sync command', { rejectAiSession = false } = {}) {
  // An agent can allocate a pseudo-terminal for a command.
  if (!process.stdin.isTTY || !process.stdout.isTTY || (rejectAiSession && inAiSession())) throw terminalOnly(command);
}

// For a command the owner's own scripts may run without a terminal, but a chat app or a player may not.
function refuseAiSession(command) {
  if (inAiSession() || process.env.SPAR_PLAYER) throw terminalOnly(command);
}

// Waits and pauses in milliseconds; tests shorten them.
const times = { wait: 30 * 60 * 1000, progress: 30 * 1000, poll: 500, settle: 600 };

function terminal({ input = process.stdin, output: screen = process.stdout } = {}) {
  requireTerminal();
  let muted = false;
  const output = new (require('node:stream').Writable)({
    write(chunk, encoding, done) {
      if (muted) done();
      else screen.write(chunk, encoding, done);
    }
  });
  const rl = readline.createInterface({ input, output, terminal: true });
  const cancelled = new AbortController();
  rl.on('SIGINT', () => { cancelled.abort(); rl.close(); });
  rl.once('close', () => cancelled.abort());
  // Keys pressed before the question must not answer it. The quiet time is longer than
  // readline's 500 ms wait after a lone Esc.
  async function settle() {
    let last = Date.now();
    const seen = () => { last = Date.now(); };
    input.on('data', seen);
    muted = true;
    try {
      while (Date.now() - last < times.settle) await delay(50, undefined, { signal: cancelled.signal });
      // Ctrl+E then Ctrl+U clears the whole line even if the cursor was moved.
      rl.write(null, { ctrl: true, name: 'e' });
      rl.write(null, { ctrl: true, name: 'u' });
    } finally { muted = false; input.off('data', seen); }
  }
  const ask = async (prompt, { fresh = false } = {}) => {
    if (fresh) await settle();
    return rl.question(prompt, { signal: cancelled.signal });
  };
  return {
    print: text => console.log(text),
    ask,
    async secret(prompt) {
      screen.write(prompt);
      muted = true;
      try { return await ask(''); }
      finally { muted = false; screen.write('\n'); }
    },
    signal: cancelled.signal,
    close: () => rl.close()
  };
}

const keyPair = () => crypto.generateKeyPairSync('x25519');
const exported = key => key.export({ type: 'spki', format: 'der' }).toString('base64url');
function publicKey(text) {
  if (!/^[A-Za-z0-9_-]{59}$/.test(text)) throw new Error('Invalid pairing public key.');
  const key = crypto.createPublicKey({ key: Buffer.from(text, 'base64url'), type: 'spki', format: 'der' });
  if (key.asymmetricKeyType !== 'x25519' || exported(key) !== text) throw new Error('Invalid pairing public key.');
  return key;
}

const version = 'spar-pair-v3';
// Request IDs start with this. An older spar makes fully random IDs, and answers this one with an offer
// that has no version. So a current device sees an older one at once and does not wait for files it never writes.
const requestPrefix = '73703033';
const incompatible = () => new Error('The other device runs a spar version that cannot pair with this one. ' +
  'Update spar on both devices, then start a new join request.');
const transcript = (request, joiner, owner) => Buffer.from(JSON.stringify([version, request, joiner, owner]));
const fingerprint = aad => crypto.createHash('sha256').update(aad).digest('hex').slice(0, 16).match(/.{4}/g).join('-');
async function confirm(io, aad, cancelled) {
  const expected = fingerprint(aad);
  io.print(`Compare this fingerprint on both devices: ${expected}`);
  io.print('Wait for the prompt before you type. Earlier keys are ignored.');
  // A peer can cancel while this terminal is waiting for input.
  let timer, answer;
  try {
    const cancellation = new Promise((resolve, reject) => {
      timer = setInterval(() => {
        if (fs.existsSync(cancelled)) reject(stoppedElsewhere(cancelled));
      }, 500);
    });
    while (true) {
      answer = (await Promise.race([
        io.ask('Enter the fingerprint shown on the other device: ', { fresh: true }), cancellation
      ])).trim().toLowerCase();
      if (answer) break;
      io.print('No fingerprint was entered. Try again, or press Ctrl C to cancel.');
    }
  } finally { clearInterval(timer); }
  if (answer !== expected) {
    throw new Error(`Pairing fingerprint mismatch: you entered ${answer.length} characters, expected ${expected.length}. ` +
      'Pairing cancelled.');
  }
}

function wrappingKey(privateKey, peer, aad) {
  return crypto.hkdfSync('sha256', crypto.diffieHellman({ privateKey, publicKey: publicKey(peer) }),
    Buffer.alloc(0), aad, 32);
}

function grant(wrap, aad, group, key) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', wrap, nonce);
  cipher.setAAD(aad);
  const payload = Buffer.concat([Buffer.from(group, 'hex'), key]);
  return Buffer.concat([nonce, cipher.update(payload), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

function unwrap(wrap, aad, text) {
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== 76) throw new Error('Invalid wrapped sync key.');
  const cipher = crypto.createDecipheriv('aes-256-gcm', wrap, bytes.subarray(0, 12));
  cipher.setAAD(aad);
  cipher.setAuthTag(bytes.subarray(60));
  const payload = Buffer.concat([cipher.update(bytes.subarray(12, 60)), cipher.final()]);
  return { group: payload.subarray(0, 16).toString('hex'), key: payload.subarray(16) };
}

function files(root, request) {
  if (!/^[a-f0-9]{32}$/.test(request)) throw new Error('Invalid pairing request ID.');
  return Object.fromEntries(['request', 'offer', 'ready', 'grant', 'cancel']
    .map(kind => [kind, path.join(root, `${request}.${kind}`)]));
}

const cancelledElsewhere = () => new Error('Pairing was cancelled on the other device. Start a new join request.');
const expired = () => new Error('This join request has expired: a device stopped waiting for Dropbox. ' +
  'Start a new join request.');
function stoppedElsewhere(file) {
  try {
    if (JSON.parse(sync.readBatch(file, 1024).toString('utf8')) === 'expired') return expired();
  } catch { /* an unreadable marker still means cancelled */ }
  return cancelledElsewhere();
}
// Tells the other device to stop waiting. If this cannot be written, that device still times out.
// Older devices check only that the marker exists, so its value can say why.
function cancel(file, reason = true) {
  try { write(file.cancel, reason); } catch { /* already written, or the folder is unavailable */ }
}
// Only the joining device can make this for an offer, since it needs the joiner's private key.
const proof = (wrap, aad) => crypto.createHmac('sha256', wrap).update('joined').update(aad).digest('base64url');

const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
async function wait(file, io, cancelled) {
  const deadline = Date.now() + times.wait;
  let next = Date.now() + times.progress;
  // The deadline is checked after the look: a file may have arrived while the computer slept.
  while (true) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 1024) throw new Error('Invalid pairing file.');
      const line = sync.readBatch(file, 1024).toString('utf8');
      if (line.endsWith('\n')) return JSON.parse(line);
    } catch (error) {
      if (!sync.unavailable(error)) throw error;
    }
    if (fs.existsSync(cancelled)) throw stoppedElsewhere(cancelled);
    if (Date.now() >= deadline) break;
    // One line even after the computer slept through several intervals.
    if (Date.now() >= next) {
      io.print(`waiting for ${path.basename(file)} via Dropbox`);
      next = Date.now() + times.progress;
    }
    await delay(times.poll, undefined, { signal: io.signal });
  }
  throw Object.assign(new Error('Pairing timed out waiting for Dropbox. Start a new join request.'), { code: 'PAIR_EXPIRED' });
}

async function join(db, folder, options = {}, io = terminal()) {
  let requested;
  try {
    const existing = sync.config(db);
    if (existing && !options.replace) throw new Error('This hub already has a sync identity. Use --replace to create a fresh paired identity.');
    const root = sync.journal(sync.sharedFolder(db, folder), false);
    const request = requestPrefix + crypto.randomBytes(12).toString('hex');
    const file = files(root, request);
    const keys = keyPair();
    const joiner = exported(keys.publicKey);
    write(file.request, joiner);
    requested = file;
    io.print(`Run spar hub sync pair ${request} on the paired device.`);
    const offer = await wait(file.offer, io, file.cancel);
    if (offer?.version !== version) throw incompatible();
    const owner = offer.key;
    const aad = transcript(request, joiner, owner);
    const wrap = wrappingKey(keys.privateKey, owner, aad);
    await confirm(io, aad, file.cancel);
    write(file.ready, proof(wrap, aad));
    const credentials = unwrap(wrap, aad, await wait(file.grant, io, file.cancel));
    return sync.configure(db, folder, { ...options, ...credentials });
  } catch (error) {
    if (requested) cancel(requested, error.code === 'PAIR_EXPIRED' ? 'expired' : true);
    throw error;
  } finally { io.close(); }
}

async function pair(db, request, options = {}, io = terminal()) {
  let file, offered = false;
  try {
    const settings = sync.config(db);
    if (!settings?.enabled) throw new Error('Sync is off.');
    const root = sync.journal(sync.sharedFolder(db, settings.folder), false);
    file = files(root, request);
    if (!request.startsWith(requestPrefix)) {
      cancel(file);
      throw incompatible();
    }
    const joiner = await wait(file.request, io, file.cancel);
    if (fs.existsSync(file.cancel)) throw stoppedElsewhere(file.cancel);
    if (Date.now() - fs.lstatSync(file.request).mtimeMs >= times.wait) {
      throw new Error('This join request has expired: it is more than 30 minutes old. Start a new join request ' +
        'on the other device. If you just started it, check the clock on both devices.');
    }
    const preflight = sync.syncIfEnabled(db, options.keystore);
    if (preflight.waiting) throw new Error(`Pairing needs a published owner journal (${preflight.waiting}). Retry when the shared folder is available.`);
    const keys = keyPair();
    const owner = exported(keys.publicKey);
    const aad = transcript(request, joiner, owner);
    const wrap = wrappingKey(keys.privateKey, joiner, aad);
    write(file.offer, { version, key: owner });
    offered = true;
    await confirm(io, aad, file.cancel);
    if (await wait(file.ready, io, file.cancel) !== proof(wrap, aad)) {
      throw new Error('The joining device did not confirm this offer. Pairing cancelled.');
    }
    sync.compact(db);
    const published = sync.syncIfEnabled(db, options.keystore);
    const current = sync.config(db);
    if (settings.device !== current?.device || !current.enabled) throw new Error('Sync identity changed during pairing.');
    const keystore = options.keystore ?? require('./sync-keystore').keystore(sync.dbFolder(db));
    if (fs.existsSync(file.cancel)) throw stoppedElsewhere(file.cancel);
    write(file.grant, grant(wrap, aad, current.group_id, sync.keyFor(keystore, current)));
    io.print('Pairing approved. Finish on the joining device.');
    if (published.waiting || require('./sync-data').queued(db)) {
      io.print(`The new snapshot is not fully published yet (${published.waiting ?? 'queued'}). ` +
        'Run spar hub sync now on this device. The joining device receives history once it is published.');
    }
  } catch (error) {
    // Before the offer, only Ctrl C or an older joiner ends the request: other failures can be retried.
    if (file && (offered || io.signal?.aborted)) cancel(file, error.code === 'PAIR_EXPIRED' ? 'expired' : true);
    throw error;
  } finally { io.close(); }
}

module.exports = { inAiSession, requireTerminal, refuseAiSession, terminal, join, pair, confirm, times };
