'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { transaction, now } = require('./store');
const data = require('./sync-data');

const devicePattern = /^[a-f0-9]{32}$/;
const filePattern = /^([1-9][0-9]*)\.bin$/;
// file: largest journal file. bytes and changes: sender budget for one batch.
const limits = { file: 64 * 1024 * 1024, bytes: 4 * 1024 * 1024, changes: 2048 };
const config = (db, readPending = false) => db.prepare(`SELECT singleton, enabled, device, folder, key_file,
  group_id, epoch, seq, head, last_publish, ${readPending ? 'pending' : '(pending IS NOT NULL) AS pending'}
  FROM sync_config`).get();
const dbFolder = db => path.dirname(db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file);

function folderAt(parent, name, create = false) {
  const folder = path.join(parent, name);
  if (create) {
    try { fs.mkdirSync(folder, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  if (!fs.lstatSync(folder).isDirectory()) throw new Error('Invalid journal directory.');
  return folder;
}

function journal(folder, create) {
  return folderAt(folderAt(folder, 'spar-sync', create), 'v2', create);
}

function keyFor(keystore, settings) {
  const key = keystore.get(settings);
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Sync key is unavailable.');
  return key;
}

const id = () => crypto.randomBytes(16).toString('hex');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const unavailable = error => ['ENOENT', 'EACCES', 'EBUSY', 'EPERM', 'EAGAIN', 'EIO', 'ENODATA',
  'ETIMEDOUT', 'UNKNOWN', 'ENXIO', 'ENODEV', 'ENOTSUP'].includes(error.code);
const cloneError = () => new Error('Cloned device: this journal sequence already holds different bytes. Restore with a fresh device identity.');

function checkPlatform() {
  if (process.platform === 'linux' && /microsoft|wsl/i.test(require('node:os').release())) {
    throw new Error('Dropbox sync is unsupported in WSL2. Use native Windows.');
  }
}

function sharedFolder(db, folder) {
  checkPlatform();
  const requested = path.resolve(folder);
  folder = fs.realpathSync.native(requested);
  const local = fs.realpathSync.native(dbFolder(db));
  const contains = (parent, child) => {
    const relative = path.relative(parent, child);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  };
  if (contains(folder, local) || contains(local, folder) ||
      [requested, folder].some(name => name.split(path.sep).some(part => part.toLowerCase() === 'private-work'))) {
    throw new Error('Choose a shared folder outside the local hub and private-work.');
  }
  return folder;
}

function configure(db, folder, options = {}) {
  const { key = crypto.randomBytes(32), group = id(), replace = false,
    keystore = require('./sync-keystore').keystore(dbFolder(db)) } = options;
  folder = sharedFolder(db, folder);
  let keyFile = options.keyFile;
  if (keyFile) {
    keyFile = path.join(fs.realpathSync.native(path.dirname(path.resolve(keyFile))), path.basename(keyFile));
    const relative = path.relative(folder, keyFile);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
      throw new Error('Keep the key file outside the shared folder.');
    }
  }
  const root = journal(folder, true);
  const existing = config(db);
  if (existing && !replace) throw new Error('This hub already has a sync identity. Use sync on to resume it.');
  if (options.group === undefined && fs.readdirSync(root).length) {
    throw new Error('Choose a fresh shared folder, or join the existing journal.');
  }
  if (options.rotate && (!existing || folder === existing.folder)) {
    throw new Error('Device removal requires an existing identity and a new shared folder.');
  }
  const device = id();
  const epoch = options.rotate ? existing.epoch + 1 : 1;
  transaction(db, () => {
    if (config(db)?.device !== existing?.device) throw new Error('Sync identity changed. Retry the operation.');
    const marker = path.join(root, 'group');
    if (options.group !== undefined && readBatch(marker, 32).toString('ascii') !== group) {
      throw new Error('This folder belongs to a different sync group.');
    }
    if (options.group === undefined) {
      // A single group can claim a fresh Dropbox folder on this machine.
      // A Dropbox conflict from two offline initializations requires a new folder.
      fs.writeFileSync(marker, group, { flag: 'wx', mode: 0o600 });
    }
    try { keystore.put({ device, key_file: keyFile }, key); }
    catch (error) {
      if (options.group === undefined) fs.unlinkSync(marker);
      throw error;
    }
    db.exec('DELETE FROM sync_config; DELETE FROM sync_peers; DELETE FROM sync_snapshot;');
    db.prepare(`INSERT INTO sync_config (singleton, enabled, device, folder, key_file, group_id, epoch)
      VALUES (1, 1, ?, ?, ?, ?, ?)`).run(device, folder, keyFile ?? null, group, epoch);
    data.seed(db);
  });
  return { ...status(db), ...(options.recovery ? { recovery_code: `spar-recovery-v2.${group}.${key.toString('base64url')}` } : {}) };
}

function restore(db, folder, code, options = {}) {
  const match = /^spar-recovery-v2\.([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(code.trim());
  if (!match) throw new Error('Invalid recovery code.');
  const key = Buffer.from(match[2], 'base64url');
  const root = journal(sharedFolder(db, folder), false);
  // Prove the recovery key belongs to this folder before replacing a local identity.
  // A damaged or stray device folder must not stop the search.
  let verified = false;
  let newer = false;
  let unreadable = false;
  for (const device of fs.readdirSync(root).filter(name => devicePattern.test(name))) {
    let epochs = [];
    try { epochs = numbered(fs.readdirSync(folderAt(root, device)), epochPattern).reverse(); }
    catch (error) { if (unavailable(error)) unreadable = true; }
    for (const epoch of epochs) {
      try {
        const batch = unseal(key, { group_id: match[1], device, epoch }, 1,
          readBatch(path.join(folderAt(folderAt(root, device), String(epoch)), '1.bin')));
        if (batch.newer) newer = true;
        else verified = batch.header.snapshot === true;
      } catch (error) {
        if (unavailable(error)) unreadable = true;
      }
      if (verified) break;
    }
    if (verified) break;
  }
  if (!verified) {
    if (newer) throw new Error('This folder holds snapshots from a newer version of spar. Update spar and retry.');
    throw new Error('The recovery code does not match this folder.' + (unreadable
      ? ' Some journal files are not downloaded yet. Make the folder available offline and retry.' : ''));
  }
  return configure(db, folder, { ...options, key, group: match[1], replace: true, recovery: false });
}

function compact(db) {
  transaction(db, () => {
    const settings = config(db);
    if (!settings?.enabled) throw new Error('Sync is off.');
    if (settings.pending) throw new Error('Finish the pending publish before making a snapshot.');
    if (settings.seq) db.exec('UPDATE sync_config SET epoch = epoch + 1, seq = 0, head = NULL');
  });
}

function setEnabled(db, enabled) {
  return transaction(db, () => {
    const settings = config(db);
    if (enabled && !settings) throw new Error('Initialize or join sync first.');
    if (settings) db.prepare('UPDATE sync_config SET enabled = ?').run(Number(enabled));
    return status(db);
  });
}

function status(db) {
  const settings = config(db);
  if (!settings) return { enabled: false };
  const peers = db.prepare('SELECT device, epoch, seq, last_apply, gap, failures, waiting FROM sync_peers ORDER BY device').all()
    .map(peer => ({ ...peer, flagged: peer.failures >= 3 }));
  return { enabled: Boolean(settings.enabled), device_id: settings.device, shared_folder: settings.folder,
    epoch: settings.epoch, last_publish: settings.last_publish, peers };
}

const schema = 2;
const epochPattern = /^([1-9][0-9]*)$/;
const numbered = (names, pattern) => names.map(name => Number(pattern.exec(name)?.[1]))
  .filter(Number.isSafeInteger).sort((a, b) => a - b);

function batchKey(key, nonce, aad) {
  return crypto.hkdfSync('sha256', key, nonce, Buffer.concat([Buffer.from('spar-sync-v2'), aad]), 32);
}

function seal(key, settings, seq, changes) {
  const header = { schema, group: settings.group_id, epoch: settings.epoch, device: settings.device,
    seq, previous: settings.head, snapshot: seq === 1 };
  const aad = Buffer.from(JSON.stringify(header));
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', batchKey(key, nonce, aad), nonce);
  cipher.setAAD(aad);
  const payload = Buffer.from(JSON.stringify(changes));
  // Round up in 4 KiB buckets. The trailing spaces are valid JSON whitespace.
  const padded = Buffer.alloc(Math.ceil(payload.length / 4096) * 4096, 32);
  payload.copy(padded);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final()]);
  if (ciphertext.length + aad.length + 29 > limits.file) throw new Error('History snapshot or batch exceeds the sync size limit.');
  return Buffer.concat([aad, Buffer.from('\n'), nonce, cipher.getAuthTag(), ciphertext]);
}

function unseal(key, settings, seq, bytes) {
  const end = bytes.indexOf(10);
  if (end < 0 || end > 512 || bytes.length <= end + 29) throw new Error('Incomplete journal.');
  const aad = bytes.subarray(0, end);
  const header = JSON.parse(aad);
  if (header.group !== settings.group_id || header.device !== settings.device || header.epoch !== settings.epoch ||
      header.seq !== seq) throw new Error('Journal filename and header differ.');
  const nonce = bytes.subarray(end + 1, end + 13);
  const cipher = crypto.createDecipheriv('aes-256-gcm', batchKey(key, nonce, aad), nonce);
  cipher.setAAD(aad);
  cipher.setAuthTag(bytes.subarray(end + 13, end + 29));
  const payload = Buffer.concat([cipher.update(bytes.subarray(end + 29)), cipher.final()]);
  if (Number.isSafeInteger(header.schema) && header.schema > schema) return { newer: true };
  if (header.schema !== schema || header.snapshot !== (seq === 1) ||
      header.previous !== (settings.head ?? null)) throw new Error('Journal chain does not match.');
  const changes = JSON.parse(payload);
  data.validate(changes);
  return { header, changes };
}

function readBatch(file, limit = limits.file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid journal file.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size !== stat.size || opened.ino !== stat.ino || opened.dev !== stat.dev) {
      throw Object.assign(new Error('Journal file is changing.'), { code: 'EAGAIN' });
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== stat.size) throw new Error('Incomplete journal.');
    return bytes.subarray(0, offset);
  } finally { fs.closeSync(fd); }
}

function stage(db, key, device) {
  return transaction(db, () => {
    const settings = config(db);
    if (!settings?.enabled || settings.device !== device) return false;
    if (settings.pending) return true;
    // A new epoch starts with a snapshot. It may span many batches, so a hub
    // of any size can publish and each batch stays a short transaction.
    const first = settings.seq === 0;
    if (first) data.startSnapshot(db);
    const snapshot = first || data.snapshotPending(db);
    const changeLimit = Math.min(limits.changes, data.maxChanges);
    const entries = snapshot ? data.snapshotEntries(db, changeLimit) : data.select(db, changeLimit);
    const budget = Math.min(limits.bytes, limits.file - 16384);
    const changes = [];
    const rows = [];
    const consumed = [];
    let size = 2;
    for (const entry of entries) {
      const row = snapshot ? data.resolve(db, entry) : entry;
      const change = row && data.outgoing(db, row, settings.device);
      if (change) {
        const length = Buffer.byteLength(JSON.stringify(change)) + 1;
        if (changes.length && size + length > budget) break;
        if (size + length + 16384 > limits.file) throw new Error('A single history row exceeds the sync size limit.');
        changes.push(change);
        rows.push(row);
        size += length;
      }
      consumed.push({ entry, row });
    }
    const removeQueued = db.prepare('DELETE FROM sync_outbox WHERE entity = ? AND id = ?');
    const removeEntry = db.prepare('DELETE FROM sync_snapshot WHERE ord = ?');
    for (const { entry, row } of consumed) {
      // Rows read from the outbox are published now. A queued row whose local row
      // is gone without a tombstone has nothing to publish.
      if (!snapshot || (row && !row.device)) removeQueued.run(entry.entity, entry.id);
      if (snapshot) removeEntry.run(entry.ord);
    }
    if (!first && !changes.length) return consumed.length > 0;
    const bytes = seal(key, settings, settings.seq + 1, changes);
    data.recordLocal(db, changes, rows);
    db.prepare('UPDATE sync_config SET pending = ?').run(bytes);
    return true;
  });
}

function publish(db, root, device) {
  const settings = config(db, true);
  if (!settings?.enabled || settings.device !== device || !settings.pending) return;
  const seq = settings.seq + 1;
  const folder = folderAt(folderAt(root, settings.device, true), String(settings.epoch), true);
  const final = path.join(folder, seq + '.bin');
  const bytes = Buffer.from(settings.pending);
  // Stage privately, then link into the exclusive final name. A rename could
  // overwrite a competing writer, and a direct final write exposes partial bytes.
  const temp = path.join(folder, '.' + crypto.randomUUID() + '.tmp');
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    for (let attempt = 0; ; attempt++) {
      try { fs.linkSync(temp, final); break; }
      catch (error) {
        if (error.code === 'EEXIST') {
          if (!readBatch(final).equals(bytes)) throw cloneError();
          break;
        }
        if (!['EBUSY', 'EPERM'].includes(error.code) || attempt === 4) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
      }
    }
    if (process.platform !== 'win32') {
      const directory = fs.openSync(folder, 'r');
      try { fs.fsyncSync(directory); }
      finally { fs.closeSync(directory); }
    }
  } finally {
    try { fs.unlinkSync(temp); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  db.prepare(`UPDATE sync_config SET seq = ?, head = ?, pending = NULL, last_publish = ?
    WHERE device = ? AND epoch = ? AND seq = ? AND pending = ?`)
    .run(seq, digest(bytes), now(), device, settings.epoch, settings.seq, bytes);
}

// Reuse the natural-identity index across the batches of one tick. It is
// rebuilt when another connection, such as capture, has committed since.
const dataVersion = db => db.prepare('PRAGMA data_version').get().data_version;

function naturalIndex(db, context) {
  const version = dataVersion(db);
  if (context.natural?.version !== version) context.natural = { version, maps: new Map() };
  return context.natural;
}

function receive(db, root, key, settings, device, context) {
  const base = folderAt(root, device);
  const getPeer = db.prepare('SELECT * FROM sync_peers WHERE device = ?');
  const save = db.prepare(`INSERT OR REPLACE INTO sync_peers (device, seq, last_apply, gap, failures, epoch, head, waiting)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  // A newer epoch whose first batch fails to authenticate or apply is skipped,
  // so a stray folder cannot pin the peer. The stored epoch only changes after
  // a batch from that epoch applies.
  let rejected = false;

  function receiveEpoch(epoch, folder, sequences) {
    for (const next of sequences) {
      const peer = getPeer.get(device);
      const same = peer?.epoch === epoch;
      const seq = same ? peer.seq : 0;
      const head = same ? peer.head : null;
      if (next <= seq) continue;
      if (context.progressed && context.expired()) {
        context.stopped = true;
        return 'stop';
      }
      let batch;
      let failure = false;
      let waiting = null;
      let nextHead;
      if (next === seq + 1) {
        try {
          const bytes = readBatch(path.join(folder, next + '.bin'));
          batch = unseal(key, { ...settings, device, epoch, head }, next, bytes);
          nextHead = digest(bytes);
          if (batch.newer) waiting = 'newer schema';
        } catch (error) {
          if (unavailable(error)) waiting = 'file unavailable';
          else failure = true;
        }
      }
      const natural = batch && !waiting && transaction(db, () => {
        const natural = naturalIndex(db, context);
        data.indexChanges(db, batch.changes, natural.maps);
        return natural;
      }, true);
      const outcome = transaction(db, () => {
        const current = config(db);
        const prior = getPeer.get(device);
        if (!current?.enabled || current.device !== settings.device ||
            prior?.epoch !== peer?.epoch || prior?.seq !== peer?.seq || prior?.head !== peer?.head) return 'stop';
        if (batch && !waiting) {
          if (natural.version !== dataVersion(db)) {
            context.changed = true;
            return 'stop';
          }
          db.exec('SAVEPOINT batch; UPDATE sync_config SET applying = 1');
          try {
            data.apply(db, current.device, batch.changes, natural.maps);
            db.exec('UPDATE sync_config SET applying = 0; RELEASE batch');
          } catch (error) {
            db.exec('ROLLBACK TO batch; RELEASE batch');
            context.natural = null;
            if (error.code === 'SPAR_SYNC_MISSING') waiting = 'missing reference';
            else failure = true;
          }
          if (!failure && !waiting) {
            save.run(device, next, now(), null, rejected ? peer?.failures ?? 0 : 0, epoch, nextHead, null);
            return 'applied';
          }
        }
        if (!same) {
          if (failure && next === 1) return 'rejected';
          // Keep the last applied state while the newer epoch downloads.
          if (peer) {
            save.run(device, peer.seq, peer.last_apply, peer.gap, peer.failures, peer.epoch, peer.head,
              waiting ?? 'snapshot unavailable');
          } else save.run(device, 0, null, null, 0, 0, null, waiting ?? 'snapshot unavailable');
          return 'stop';
        }
        save.run(device, seq, peer.last_apply, seq + 1, peer.failures + Number(failure), epoch, head, waiting);
        return 'stop';
      });
      if (outcome !== 'applied') return outcome;
      context.progressed = true;
    }
    return 'done';
  }

  try {
    const epochs = fs.readdirSync(base, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
    for (const epoch of numbered(epochs, epochPattern).reverse()) {
      if (epoch < (getPeer.get(device)?.epoch ?? 0)) return;
      const folder = folderAt(base, String(epoch));
      const sequences = numbered(fs.readdirSync(folder), filePattern);
      if (!sequences.length) continue;
      // A completed newer epoch makes the sender's earlier epochs redundant.
      if (receiveEpoch(epoch, folder, sequences) !== 'rejected') return;
      rejected = true;
    }
  } finally {
    if (rejected) {
      transaction(db, () => {
        if (config(db)?.device !== settings.device) return;
        if (getPeer.get(device)) {
          db.prepare(`UPDATE sync_peers SET failures = failures + 1, waiting = coalesce(waiting, 'snapshot failed')
            WHERE device = ?`).run(device);
        } else save.run(device, 0, null, null, 1, 0, null, 'snapshot failed');
      });
    }
  }
}

// options.deadline (ms since epoch) bounds one tick. Each tick still applies at
// least one batch and publishes at least one, so repeated ticks always progress.
function syncIfEnabled(db, keystore, options = {}) {
  const settings = config(db);
  if (!settings?.enabled) return status(db);
  keystore ??= require('./sync-keystore').keystore(dbFolder(db));
  const context = { natural: null, progressed: false, stopped: false,
    expired: () => options.deadline !== undefined && Date.now() > options.deadline };
  checkPlatform();
  const key = keyFor(keystore, settings);
  let root;
  try {
    root = journal(sharedFolder(db, settings.folder), false);
    if (readBatch(path.join(root, 'group'), 32).toString('ascii') !== settings.group_id) {
      throw new Error('This folder belongs to a different sync group.');
    }
  } catch (error) {
    if (unavailable(error)) return { ...status(db), waiting: 'shared folder unavailable' };
    throw error;
  }
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch (error) {
    if (unavailable(error)) return { ...status(db), waiting: 'shared folder unavailable' };
    throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && devicePattern.test(entry.name) && entry.name !== settings.device) {
      try { receive(db, root, key, settings, entry.name, context); }
      catch (error) { if (!unavailable(error)) throw error; }
    }
  }
  const durability = db.prepare('PRAGMA synchronous').get().synchronous;
  db.exec('PRAGMA synchronous = FULL');
  try {
    // Detect a restored or cloned identity even when there are no queued edits.
    const current = config(db);
    if (!current?.enabled || current.device !== settings.device) return status(db);
    const own = path.join(root, current.device);
    const epochFolder = path.join(own, String(current.epoch));
    const next = path.join(epochFolder, (current.seq + 1) + '.bin');
    if (current.head && fs.existsSync(path.join(epochFolder, current.seq + '.bin'))) {
      try {
        if (digest(readBatch(path.join(epochFolder, current.seq + '.bin'))) !== current.head) throw cloneError();
      } catch (error) {
        if (!unavailable(error)) throw error;
      }
    }
    try {
      if (fs.existsSync(own)) {
        const ownEpochs = fs.readdirSync(folderAt(root, current.device), { withFileTypes: true })
          .filter(entry => entry.isDirectory()).map(entry => entry.name);
        if (numbered(ownEpochs, epochPattern).some(epoch => epoch > current.epoch)) {
          const latest = config(db);
          if (latest?.device === current.device && latest.epoch === current.epoch) throw cloneError();
        }
      }
      if (!current.pending && fs.existsSync(next)) {
        const latest = config(db);
        if (latest?.device === current.device && latest.epoch === current.epoch && latest.seq === current.seq && !latest.pending) {
          throw cloneError();
        }
      }
    } catch (error) {
      if (unavailable(error)) return { ...status(db), waiting: 'publish unavailable' };
      throw error;
    }
    try {
      let published = false;
      while (true) {
        if (published && context.expired()) {
          context.stopped ||= data.queued(db);
          break;
        }
        if (!stage(db, key, settings.device)) break;
        publish(db, root, settings.device);
        published = true;
      }
    } catch (error) {
      if (unavailable(error) && error.code !== 'EIO') return { ...status(db), waiting: 'publish unavailable' };
      throw error;
    }
  } finally {
    db.exec(`PRAGMA synchronous = ${durability}`);
  }
  const waiting = context.stopped ? 'time budget reached' : context.changed ? 'local history changed' : null;
  return waiting ? { ...status(db), waiting } : status(db);
}

// Keep one hidden worker per hub for a long-running scheduler. Its OS key
// cache survives ticks. Dropbox I/O and keystore calls never run on capture's thread.
const workers = new Map();
function scheduleSync(db, { timeout = 15000, onError = () => {}, onDone = () => {} } = {}) {
  if (!config(db)?.enabled) return false;
  const folder = dbFolder(db);
  let worker = workers.get(folder);
  if (!worker) {
    const { fork } = require('node:child_process');
    const child = fork(__filename, [folder], {
      execArgv: process.execArgv.filter(arg => arg === '--experimental-sqlite'),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true
    });
    worker = { child, finish: null };
    workers.set(folder, worker);
    child.on('message', ({ error }) => worker.finish?.(error && new Error(error)));
    const stopped = error => {
      if (workers.get(folder) === worker) workers.delete(folder);
      worker.finish?.(error);
    };
    child.on('error', stopped);
    child.once('close', () => stopped(new Error('Background sync worker exited.')));
    child.unref();
    child.channel.unref();
  }
  if (worker.finish) return false;
  const timer = setTimeout(() => {
    workers.delete(folder);
    worker.child.kill('SIGKILL');
    worker.finish?.(new Error('Background sync timed out.'));
  }, timeout);
  timer.unref();
  worker.finish = error => {
    clearTimeout(timer);
    worker.finish = null;
    if (error) onError(error);
    else onDone();
  };
  // The worker stops starting new batches halfway through the deadline, so it
  // normally commits its progress and exits cleanly. Later ticks resume.
  worker.child.send({ sync: true, budget: Math.floor(timeout / 2) }, error => { if (error) worker.finish?.(error); });
  return true;
}

if (require.main === module) {
  process.on('disconnect', () => process.exit(0));
  const reply = payload => { try { if (process.connected) process.send(payload, () => {}); } catch {} };
  process.on('message', message => {
    if (message?.sync !== true || !Number.isSafeInteger(message.budget)) return;
    try {
      const db = require('./store').openHub(process.argv[2]);
      try { syncIfEnabled(db, undefined, { deadline: Date.now() + message.budget }); }
      finally { db.close(); }
      reply({});
    } catch (error) { reply({ error: error.message }); }
  });
}

module.exports = { configure, init: configure, restore, compact, setEnabled, status, syncIfEnabled, scheduleSync,
  sharedFolder, journal, config, dbFolder, keyFor, readBatch, unavailable, seal, unseal, limits };
