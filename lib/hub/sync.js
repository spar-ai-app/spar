'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { transaction, now } = require('./store');
const data = require('./sync-data');
const downloads = require('./sync-download');
const { keystore: openKeystore, fingerprint, removalHint } = require('./sync-keystore');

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
const unavailable = error => error.downloadPending || ['ENOENT', 'EACCES', 'EBUSY', 'EPERM', 'EAGAIN', 'EIO', 'ENODATA',
  'ETIMEDOUT', 'UNKNOWN', 'ENXIO', 'ENODEV', 'ENOTSUP'].includes(error.code);
const cloneError = () => new Error('Cloned device: this journal sequence already holds different bytes. Restore with a fresh device identity.');

function checkPlatform() {
  if (process.platform === 'linux' && /microsoft|wsl/i.test(require('node:os').release())) {
    throw new Error('Dropbox sync is unsupported in WSL2. Use native Windows.');
  }
}

const noSyncMarker = '.spar-no-sync';

function hasNoSyncAncestor(start) {
  let current = start;
  while (true) {
    try {
      if (fs.lstatSync(path.join(current, noSyncMarker), { throwIfNoEntry: false })?.isFile()) return true;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function hasNoSyncDescendant(root) {
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) continue;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name === noSyncMarker && entry.isFile()) return true;
      if (entry.isDirectory()) pending.push(path.join(dir, entry.name));
    }
  }
  return false;
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function sharedFolder(db, folder) {
  checkPlatform();
  const requested = path.resolve(folder);
  folder = fs.realpathSync.native(requested);
  const local = fs.realpathSync.native(dbFolder(db));
  if (contains(folder, local) || contains(local, folder)) {
    throw new Error('Choose a shared folder outside the local hub.');
  }
  if (hasNoSyncAncestor(requested) || (folder !== requested && hasNoSyncAncestor(folder)) || hasNoSyncDescendant(folder)) {
    throw new Error('The shared folder overlaps a folder marked with a .spar-no-sync file.');
  }
  return folder;
}

function configure(db, folder, options = {}) {
  const context = claim(db, {});
  try { return configureIdentity(db, folder, options, context); }
  finally { release(db, context); }
}

function configureIdentity(db, folder, options, context) {
  const { key = crypto.randomBytes(32), group = id(), replace = false,
    keystore = openKeystore(dbFolder(db)) } = options;
  folder = sharedFolder(db, folder);
  const existing = config(db);
  const known = [...recordedKeys(db), ...(existing ? [existing] : [])];
  let keyFile = options.keyFile;
  if (keyFile) {
    keyFile = path.join(fs.realpathSync.native(path.dirname(path.resolve(keyFile))), path.basename(keyFile));
    if (contains(folder, keyFile) || known.some(key => key.folder && contains(key.folder, keyFile))) {
      throw new Error('Keep the key file outside shared folders.');
    }
  }
  if (known.some(key => key.key_file && contains(folder, key.key_file))) {
    throw new Error('Choose a shared folder that does not contain a stored sync key file.');
  }
  const root = journal(folder, true);
  if (existing && !replace) throw new Error('This hub already has a sync identity. Use sync on to resume it.');
  if (options.group === undefined && fs.readdirSync(root).length) {
    throw new Error('Choose a fresh shared folder, or join the existing journal.');
  }
  if (options.rotate && (!existing || folder === existing.folder)) {
    throw new Error('Device removal requires an existing identity and a new shared folder.');
  }
  const device = id();
  const epoch = options.rotate ? existing.epoch + 1 : 1;
  const marker = path.join(root, 'group');
  const fresh = options.group === undefined;
  if (!fresh && readBatch(marker, 32).toString('ascii') !== group) {
    throw new Error('This folder belongs to a different sync group.');
  }
  // A single group can claim a fresh Dropbox folder on this machine.
  // A Dropbox conflict from two offline initializations requires a new folder.
  if (fresh) fs.writeFileSync(marker, group, { flag: 'wx', mode: 0o600 });
  const keySettings = { device, folder, key_file: keyFile, ...(keyFile && { fingerprint: fingerprint(key) }) };
  let stored = false;
  try {
    keystore.put(keySettings, key);
    stored = true;
    write(db, context, () => {
      if (config(db)?.device !== existing?.device) throw new Error('Sync identity changed. Retry the operation.');
      if (existing) {
        const previous = rememberKey(db, existing);
        if (options.rotate && !options.keepOldKey) {
          saveState(db, keyRecord(existing.device), { ...previous, retireAfter: device });
        }
      }
      saveState(db, keyRecord(device), keySettings);
      db.exec(`DELETE FROM sync_config; DELETE FROM sync_peers; DELETE FROM sync_snapshot;
        DELETE FROM sync_settings WHERE key = 'download-wait' OR key GLOB 'peer-error:*' OR key GLOB 'peer-published:*';`);
      db.prepare(`INSERT INTO sync_config (singleton, enabled, device, folder, key_file, group_id, epoch)
        VALUES (1, 1, ?, ?, ?, ?, ?)`).run(device, folder, keyFile ?? null, group, epoch);
    }, true);
  } catch (error) {
    // Nothing of this attempt may stay behind: a group marker left in a fresh
    // folder makes every retry fail, and the key belongs to a device id that was
    // never saved.
    if (stored && keystore.remove) {
      try { keystore.remove(keySettings); }
      catch { error.message += ` The unused sync key could not be removed. ${removalHint(dbFolder(db), keySettings)}`; }
    }
    if (fresh) {
      try { fs.unlinkSync(marker); }
      catch (cleanup) {
        if (cleanup.code !== 'ENOENT') error.message += ` Delete ${marker} before retrying (${cleanup.message}).`;
      }
    }
    throw error;
  }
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
  const hasState = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sync_settings'").get();
  const errors = hasState ? recordedKeys(db).filter(key => key.failed).map(key => keyRemovalError(db, key)) : [];
  const warnings = errors.length ? { key_removal_errors: errors } : {};
  if (!settings) return { enabled: false, ...warnings };
  const peers = db.prepare(`WITH published AS (
    ${hasState ? "SELECT substr(key, 16) AS device, value FROM sync_settings WHERE key GLOB 'peer-published:*'"
    : 'SELECT NULL AS device, NULL AS value WHERE 0'}
  ), devices AS (SELECT device FROM sync_peers UNION SELECT device FROM published)
    SELECT devices.device, COALESCE(peer.epoch, 0) AS epoch, COALESCE(peer.seq, 0) AS seq,
      peer.last_apply, peer.gap, COALESCE(peer.failures, 0) AS failures, peer.waiting, published.value AS published_json,
      ${hasState ? "(SELECT value FROM sync_settings WHERE key = 'peer-error:' || devices.device)" : 'NULL'} AS error_json
    FROM devices LEFT JOIN sync_peers AS peer USING (device) LEFT JOIN published USING (device)
    ORDER BY devices.device`).all().map(({ error_json, published_json, ...peer }) => {
    const head = JSON.parse(published_json ?? 'null');
    const last_error = JSON.parse(error_json ?? 'null');
    const flagged = peer.failures >= 3;
    const hint = peer.waiting === downloads.waiting ? downloads.hintFor(last_error) : peer.gap && flagged
      ? 'Check that the journal finished downloading and that both devices use the same sync group.' +
        (last_error ? ` Last error: ${last_error.message}` : '')
      : null;
    return { ...peer, ...(head && { published_epoch: head.epoch, published_seq: head.seq }),
      flagged, last_error, ...(hint && { hint }) };
  });
  return { enabled: Boolean(settings.enabled), device_id: settings.device, shared_folder: settings.folder,
    epoch: settings.epoch, last_publish: settings.last_publish, peers, ...warnings,
    ...(hasState && readState(db, 'download-wait')) };
}

const schema = 3;
const epochPattern = /^([1-9][0-9]*)$/;
const numbered = (names, pattern) => names.map(name => Number(pattern.exec(name)?.[1]))
  .filter(Number.isSafeInteger).sort((a, b) => a - b);

function onlineOnlyJournals(db, platform = process.platform) {
  if (platform !== 'darwin') return {};
  if (!db) {
    // Doctor can run without a hub or a Node version with SQLite.
    try {
      const local = require('./store').openHubReadOnly();
      try { return onlineOnlyJournals(local, platform); }
      finally { local.close(); }
    } catch { return {}; }
  }
  const settings = config(db);
  if (!settings) return {};
  const readEntries = folder => fs.readdirSync(folder, { withFileTypes: true });
  const readEpoch = db.prepare('SELECT epoch, seq FROM sync_peers WHERE device = ?');
  let count = 0;
  let root, devices;
  try {
    // The configured folder is canonical. Check directory entries without
    // opening the group marker or any journal contents.
    if (!fs.lstatSync(settings.folder, { throwIfNoEntry: false })?.isDirectory()) return {};
    root = journal(settings.folder, false);
    devices = readEntries(root);
  } catch { return {}; }
  for (const device of devices) {
    if (!device.isDirectory() || !devicePattern.test(device.name) || device.name === settings.device) continue;
    const cursor = readEpoch.get(device.name);
    try {
      const base = folderAt(root, device.name);
      const epochs = numbered(readEntries(base).filter(entry => entry.isDirectory()).map(entry => entry.name), epochPattern);
      for (const epoch of epochs.reverse()) {
        if (epoch < (cursor?.epoch ?? 0)) break;
        const folder = folderAt(base, String(epoch));
        const files = numbered(readEntries(folder).filter(entry => entry.isFile()).map(entry => entry.name), filePattern);
        if (!files.length) continue;
        const applied = epoch === cursor?.epoch ? cursor.seq : 0;
        for (const seq of files) {
          if (seq > applied && downloads.macPlaceholder(path.join(folder, seq + '.bin'))) count++;
        }
        break;
      }
    } catch { /* The peer directory may be temporarily unavailable. */ }
  }
  if (!count) return {};
  return { online_only_journals: count,
    download_warning: `${count} online-only journal ${count === 1 ? 'file is' : 'files are'} newer than the applied sync cursor. ${downloads.macHint}` };
}

function batchKey(key, nonce, aad) {
  return crypto.hkdfSync('sha256', key, nonce, Buffer.concat([Buffer.from('spar-sync-v2'), aad]), 32);
}

function seal(key, settings, seq, changes) {
  const header = { schema: changes.some(change => change.entity === 'matches') ? schema : 2, group: settings.group_id, epoch: settings.epoch, device: settings.device,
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
  if (![2, schema].includes(header.schema) || header.snapshot !== (seq === 1) ||
      header.previous !== (settings.head ?? null)) throw new Error('Journal chain does not match.');
  const changes = JSON.parse(payload);
  data.validate(changes);
  return { header, changes };
}

function readBatch(file, limit = limits.file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid journal file.');
  return downloads.readCloudFile(file, () => {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const matches = opened => opened.isFile() && opened.size === stat.size &&
        opened.ino === stat.ino && opened.dev === stat.dev;
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile()) throw new Error('Invalid journal file.');
      if (!matches(opened)) throw downloads.downloadWait('EAGAIN');
      const size = Number(stat.size);
      const bytes = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) break;
        offset += count;
      }
      if (!matches(fs.fstatSync(fd, { bigint: true })) || !matches(fs.lstatSync(file, { bigint: true }))) throw downloads.downloadWait('EAGAIN');
      if (offset !== size) throw new Error('Incomplete journal.');
      return bytes.subarray(0, offset);
    } finally { fs.closeSync(fd); }
  });
}

const chunkRows = 200;
// chunkMs: longest write transaction. heartbeatMs and leaseMs: the sync lease
// (design §1.1 and §2.3). Tests shorten these.
const timing = { chunkMs: 50, heartbeatMs: 10000, leaseMs: 90000 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const busy = error => (error.errcode & 255) === 5 || error.code === 'SQLITE_BUSY';
const maxReprepares = 5;
const stateTable = `CREATE TABLE IF NOT EXISTS sync_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
const readState = (db, key) => JSON.parse(db.prepare('SELECT value FROM sync_settings WHERE key = ?').get(key)?.value ?? 'null');
const saveState = (db, key, value) => db.prepare('INSERT OR REPLACE INTO sync_settings VALUES (?, ?)').run(key, JSON.stringify(value));
const peerErrorKey = device => 'peer-error:' + device;
const keyRecord = device => 'key:' + device;
const recordedKeys = db => db.prepare("SELECT value FROM sync_settings WHERE key GLOB 'key:*' ORDER BY key").all()
  .map(({ value }) => JSON.parse(value));

function rememberKey(db, { device, folder, key_file }) {
  const name = keyRecord(device);
  const known = readState(db, name);
  if (known) return known;
  const settings = { device, folder, key_file };
  saveState(db, name, settings);
  return settings;
}

function keyRemovalError(db, key) {
  return 'Could not remove a sync key. ' + removalHint(dbFolder(db), key);
}

function removeKey(keystore, key) {
  try { keystore.remove(key); }
  catch { return false; }
  return true;
}

function recordRemoval(db, key, removed) {
  if (removed) db.prepare('DELETE FROM sync_settings WHERE key = ?').run(keyRecord(key.device));
  else saveState(db, keyRecord(key.device), { ...key, failed: true });
}

function leave(db, keystore = openKeystore(dbFolder(db))) {
  const context = claim(db, {});
  try {
    const devices = keystore.devices?.() ?? [];
    const keys = write(db, context, () => {
      const settings = config(db);
      if (settings) rememberKey(db, settings);
      for (const device of devices) rememberKey(db, { device });
      db.exec(`DELETE FROM sync_config; DELETE FROM sync_peers; DELETE FROM sync_snapshot;
        DELETE FROM sync_settings WHERE key IN ('snapshot', 'download-wait') OR key GLOB 'receive:*' OR key GLOB 'peer-error:*' OR key GLOB 'peer-published:*';`);
      return recordedKeys(db);
    }, true);
    for (const key of keys) {
      const removed = removeKey(keystore, key);
      write(db, context, () => recordRemoval(db, key, removed), true);
    }
    return status(db);
  } finally { release(db, context); }
}

function* retireKeys(db, keystore, context, device) {
  const settings = config(db);
  if (settings?.device !== device || !settings.seq || settings.pending) return;
  const snapshot = readState(db, 'snapshot');
  if (!sameEpoch(snapshot, settings) || !snapshot.done) return;
  for (const key of recordedKeys(db)) {
    if (key.retireAfter !== device) continue;
    const removed = removeKey(keystore, key);
    yield* retrying(context, () => write(db, context, () => recordRemoval(db, key, removed), true));
  }
}

const sameEpoch = (a, b) => a?.device === b.device && a.epoch === b.epoch;
const tooSlow = () => Object.assign(new Error('Sync chunk ran out of time.'), { code: 'SPAR_SYNC_TIME' });
const leaseLost = () => new Error('Sync lease expired.');
const logOverrun = ms => console.error(`spar sync: one write took ${Math.round(ms)} ms (limit ${timing.chunkMs} ms). ` +
  'It could not be split further, so it was committed to let sync advance.');

// overrun: the work cannot be split any smaller (one row, or one statement). It is
// committed even past chunkMs and the overrun is logged, so a slow row cannot wedge sync.
function write(db, context, work, overrun = false, site) {
  if (context.lost && Atomics.load(context.lost, 0)) throw leaseLost();
  let heartbeat = context.heartbeat;
  const result = timedWrite(db, context, check => {
    if (readState(db, 'worker')?.token !== context.token) throw leaseLost();
    const result = work(check);
    if (Date.now() - heartbeat >= timing.heartbeatMs) {
      heartbeat = Date.now();
      saveState(db, 'worker', { ...context.owner, heartbeat });
    }
    return result;
  }, overrun, site);
  context.heartbeat = heartbeat;
  return result;
}

function timedWrite(db, context, work, overrun = false, site) {
  const start = performance.now();
  const check = () => { if (!overrun && performance.now() - start >= timing.chunkMs) throw tooSlow(); };
  let committed = false;
  try {
    const result = transaction(db, () => {
      const result = work(check);
      check();
      return result;
    }, false, site);
    committed = true;
    return result;
  } finally {
    const ms = performance.now() - start;
    context.onTransaction?.(ms);
    if (committed && overrun && ms >= timing.chunkMs) (context.onOverrun ?? logOverrun)(ms);
  }
}

// Identity maps are kept across the chunks of one tick. A cached identity goes
// stale when a conversation's segments, their accounts or its import keys
// change. After another connection commits, the maps are rebuilt when:
// - rows were added to or removed from those tables (counts, max rowid);
// - an account or segment was updated in place (a label rename, a native_id
//   filled in later). The sync triggers queue such an update in sync_outbox,
//   which raises its clock or adds an entry;
// - at least identityMaxAge ms passed since the build. This also catches an
//   import key replaced in place, which no trigger records.
// Commits elsewhere, such as new messages or runs, keep them. A row added since
// the build is looked up on its own (outgoingIdentities). This worker's own
// writes to those tables (receive) drop the maps directly.
const identityMaxAge = 5000;
const identityEntities = new Set(['provider_accounts', 'conversation_segments']);
const identitySources = db => db.prepare(`SELECT json_array(
  (SELECT count(*) FROM import_keys WHERE type = 'conversation'),
  (SELECT count(*) FROM import_keys WHERE type = 'memory'),
  (SELECT count(*) FROM import_keys WHERE type = 'checkpoint'), (SELECT max(rowid) FROM import_keys),
  (SELECT count(*) FROM conversation_segments), (SELECT max(rowid) FROM conversation_segments),
  (SELECT count(*) FROM provider_accounts), (SELECT max(rowid) FROM provider_accounts),
  (SELECT json_array(count(*), sum(clock)) FROM sync_outbox
    WHERE entity IN ('provider_accounts', 'conversation_segments'))) AS sources`).get().sources;

function identityCache(db, context) {
  const version = dataVersion(db);
  const cache = context.identities;
  if (cache?.version === version) return cache.maps;
  const sources = identitySources(db);
  if (!cache || cache.sources !== sources || Date.now() - cache.built >= identityMaxAge) {
    context.identities = { version, sources, built: Date.now(), maps: new Map() };
  } else cache.version = version;
  return context.identities.maps;
}

// The background worker (context.retryBusy) retries one busy transaction after
// a short wait, instead of restarting the tick, which would read the key again
// and re-read peer batches. In-process callers keep failing fast.
function* retrying(context, work) {
  for (let delay = 25; ; delay = Math.min(250, delay * 2)) {
    try { return work(); }
    catch (error) {
      if (!context.retryBusy || !busy(error) || context.expired()) throw error;
      yield delay;
    }
  }
}

function* stage(db, key, device, context) {
  let limit = Math.min(limits.changes, chunkRows);
  while (true) {
    const prepared = yield* retrying(context, () => transaction(db, () => {
      const lookupIdentity = data.outgoingIdentities(db, identityCache(db, context));
      const known = data.knownCredentials();
      const settings = config(db);
      if (!settings?.enabled || settings.device !== device) return null;
      if (settings.pending) return { pending: true };
      const saved = readState(db, 'snapshot');
      const legacy = data.snapshotPending(db);
      const cursor = saved && sameEpoch(saved, settings) ? saved : settings.seq === 0 ? { phase: 0, after: null } : null;
      const page = !legacy && cursor && !cursor.done ? data.snapshotPage(db, cursor, limit) : null;
      const entries = legacy ? data.snapshotEntries(db, limit) : page ? page.entries : data.select(db, limit);
      const budget = Math.min(limits.bytes, limits.file - 16384);
      const changes = [];
      const rows = [];
      const consumed = [];
      let size = 2;
      for (const entry of entries) {
        const row = legacy ? data.resolve(db, entry) : page ? data.snapshotRow(db, entry) : entry;
        const change = row && data.outgoing(db, row, settings.device, lookupIdentity, known);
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
      if (!consumed.length && !page && settings.seq !== 0) return null;
      const last = consumed.at(-1)?.entry;
      const nextCursor = page && { device, epoch: settings.epoch, phase: last?.phase ?? page.phase,
        after: last?.coordinate ?? null, done: page.done && consumed.length === entries.length };
      return { settings, legacy, changes, rows, consumed, nextCursor };
    }, true));
    if (!prepared || prepared.pending) return Boolean(prepared);
    const { settings, legacy, changes, rows, consumed, nextCursor } = prepared;
    const bytes = settings.seq === 0 || changes.length ? seal(key, settings, settings.seq + 1, changes) : null;
    try {
      return yield* retrying(context, () => write(db, context, check => {
        // Other connections (capture, runs) may commit between the read above and
        // this write. That does not invalidate the batch: rows changed since were
        // queued again, and their outbox entries stay for the next batch. Only a
        // change to the journal position itself makes this batch stale.
        // removeQueued relies on every queued edit raising the outbox clock: the
        // sync triggers set it to 1 + max(published clock, queued clock).
        const current = config(db);
        if (!current?.enabled || current.device !== device || current.epoch !== settings.epoch ||
            current.seq !== settings.seq || current.pending) return 'changed';
        const removeQueued = db.prepare('DELETE FROM sync_outbox WHERE entity = ? AND id = ? AND clock = ? AND deleted_key IS ?');
        const removeEntry = db.prepare('DELETE FROM sync_snapshot WHERE ord = ?');
        for (const { entry, row } of consumed) {
          if ((!legacy && !nextCursor) || (row && !row.device && !row.synthesized)) {
            removeQueued.run(entry.entity, entry.id, row.clock, row.deleted_key ?? null);
          }
          if (legacy) removeEntry.run(entry.ord);
          check();
        }
        data.recordLocal(db, changes, rows, check);
        if (nextCursor) saveState(db, 'snapshot', nextCursor);
        if (bytes) db.prepare('UPDATE sync_config SET pending = ?').run(bytes);
        return true;
      }, limit === 1, 'publish'));
    } catch (error) {
      if (error.code !== 'SPAR_SYNC_TIME' || limit === 1) throw error;
      limit = Math.max(1, Math.floor(limit / 2));
      yield;
    }
  }
}

function* publish(db, root, device, context) {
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
        yield 25 * (attempt + 1);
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
  const head = digest(bytes);
  // One statement, but clearing a large pending batch under secure_delete can be slow.
  yield* retrying(context, () => write(db, context, () => db.prepare(`UPDATE sync_config SET seq = ?, head = ?, pending = NULL, last_publish = ?
    WHERE device = ? AND epoch = ? AND seq = ? AND pending IS NOT NULL`)
    .run(seq, head, now(), device, settings.epoch, settings.seq), true, 'publish'));
}

// Reuse the natural-identity index across the batches of one tick. It is
// rebuilt when another connection, such as capture, has committed since.
const dataVersion = db => db.prepare('PRAGMA data_version').get().data_version;

function naturalIndex(db, context) {
  const version = dataVersion(db);
  if (context.natural?.version !== version) {
    context.natural = { version, maps: new Map() };
    context.identities = null;
  }
  return context.natural;
}

// Only fixed messages reach status. Parser, filesystem and SQLite errors can
// contain plaintext, row values or absolute paths.
function peerFailure(error, seq, operation) {
  let code = operation === 'apply' ? 'SPAR_SYNC_APPLY' : 'SPAR_SYNC_JOURNAL';
  let message = operation === 'apply' ? 'Could not apply journal batch.' : 'Could not read or verify journal batch.';
  if (error instanceof SyntaxError) {
    code = 'SPAR_SYNC_JSON';
    message = 'Journal contains invalid JSON.';
  } else if (error.message === 'Unsupported state or unable to authenticate data') {
    code = 'SPAR_SYNC_AUTH';
    message = 'Journal authentication failed.';
  } else if (error.downloadPending || downloads.safeCode(error) || error.code === 'ERR_SQLITE_ERROR') {
    code = error.code;
  } else if ([
    'Incomplete journal.', 'Invalid journal file.', 'Journal filename and header differ.',
    'Journal chain does not match.', 'Invalid history batch.', 'Invalid history change.',
    'Invalid run record.', 'Invalid checkpoint list.', 'Invalid history field.',
    'Run conversation changed.', 'Run conversation already has a different match.'
  ].includes(error.message)) {
    message = error.message;
  }
  return { code, ...(error.downloadPending && error.errno && { errno: error.errno }), message: `${seq}.bin: ${message}` };
}

function* receive(db, root, key, settings, device, context) {
  const base = folderAt(root, device);
  const getPeer = db.prepare('SELECT * FROM sync_peers WHERE device = ?');
  const save = db.prepare(`INSERT OR REPLACE INTO sync_peers (device, seq, last_apply, gap, failures, epoch, head, waiting)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  // A newer epoch whose first batch fails to authenticate or apply is skipped,
  // so a stray folder cannot pin the peer. The stored epoch only changes after
  // a batch from that epoch applies.
  const errorKey = peerErrorKey(device);
  const recordError = diagnostic => saveState(db, errorKey, { ...diagnostic, at: now() });

  function* receiveEpoch(epoch, folder, sequences) {
    const publishedKey = 'peer-published:' + device;
    const published = JSON.stringify({ epoch, seq: sequences.at(-1) });
    const savePublished = db.prepare(`INSERT INTO sync_settings VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value`);
    for (const next of sequences) {
      const peer = getPeer.get(device);
      const same = peer?.epoch === epoch;
      const seq = same ? peer.seq : 0;
      const head = same ? peer.head : null;
      if (next <= seq) continue;
      if (context.capped?.() || (context.progressed && context.expired())) {
        context.stopped = true;
        return 'stop';
      }
      let batch;
      let readFailure;
      let readDiagnostic;
      let batchWaiting = null;
      let nextHead;
      if (next === seq + 1) {
        try {
          const bytes = readBatch(path.join(folder, next + '.bin'));
          batch = unseal(key, { ...settings, device, epoch, head }, next, bytes);
          nextHead = digest(bytes);
          if (batch.newer) batchWaiting = 'newer schema';
        } catch (error) {
          if (unavailable(error)) {
            batchWaiting = error.downloadPending ? downloads.waiting : 'file unavailable';
            if (error.downloadPending || downloads.safeCode(error)) readDiagnostic = peerFailure(error, next, 'read');
          } else readFailure = peerFailure(error, next, 'read');
        }
      }
      const cursorKey = 'receive:' + device;
      const cursor = readState(db, cursorKey);
      const sameBatch = cursor?.local === settings.device && cursor.epoch === epoch && cursor.seq === next;
      // The file under this sequence changed after part of it was applied. This
      // tick counts a failure and drops the cursor, so the next tick applies the
      // current file from its start instead of failing every tick. Rows already
      // applied from the replaced file stay applied: last-writer-wins settles them.
      const staleCursor = Boolean(sameBatch && nextHead && cursor.head !== nextHead);
      if (staleCursor) {
        batch = null;
        readFailure = { code: 'SPAR_SYNC_STALE_CURSOR', message: `${next}.bin: Journal changed after partial apply.` };
      }
      let offset = sameBatch && !staleCursor ? cursor.offset : 0;
      let size = chunkRows;
      let reprepares = 0;
      while (true) {
        const changes = batch?.changes?.slice(offset, offset + size);
        const remaining = changes && offset + changes.length < batch.changes.length;
        let outcome;
        // How far a 'partial' outcome moves the offset.
        let advance = changes?.length ?? 0;
        const applyChunk = (check, natural) => {
          let failure = readFailure;
          let waiting = batchWaiting;
          const current = config(db);
          const prior = getPeer.get(device);
          if (!current?.enabled || current.device !== settings.device ||
              prior?.epoch !== peer?.epoch || prior?.seq !== peer?.seq || prior?.head !== peer?.head) return 'stop';
          if (batch && !waiting) {
            if (natural.version !== dataVersion(db)) return 'changed';
            db.exec('SAVEPOINT batch; UPDATE sync_config SET applying = 1');
            try {
              const complete = data.apply(db, current.device, changes, natural.maps, check, natural.prepared, size);
              db.exec('UPDATE sync_config SET applying = 0; RELEASE batch');
              // Own commits leave data_version alone, so drop the identity maps here.
              if (changes.some(change => identityEntities.has(change.entity))) context.identities = null;
              if (!complete) {
                // Changes before prepared.resume are fully applied. Resume after
                // them, so the next pass spends its budget on unfinished work.
                const done = natural.prepared.resume ?? 0;
                if (!done) return 'continue';
                advance = done;
                savePublished.run(publishedKey, published);
                saveState(db, cursorKey, { local: settings.device, epoch, seq: next, head: nextHead, offset: offset + done });
                return 'partial';
              }
            } catch (error) {
              db.exec('ROLLBACK TO batch; RELEASE batch');
              context.natural = null;
              if (error.code === 'SPAR_SYNC_TIME' || busy(error)) throw error;
              if (error.code === 'SPAR_SYNC_MISSING') waiting = 'missing reference';
              else failure = peerFailure(error, next, 'apply');
            }
            if (!failure && !waiting) {
              if (remaining) {
                savePublished.run(publishedKey, published);
                saveState(db, cursorKey, { local: settings.device, epoch, seq: next, head: nextHead, offset: offset + changes.length });
                return 'partial';
              }
              savePublished.run(publishedKey, published);
              if (offset) db.prepare('DELETE FROM sync_settings WHERE key = ?').run(cursorKey);
              save.run(device, next, now(), null, 0, epoch, nextHead, null);
              db.prepare('DELETE FROM sync_settings WHERE key = ?').run(errorKey);
              return 'applied';
            }
          }
          if (staleCursor) db.prepare('DELETE FROM sync_settings WHERE key = ?').run(cursorKey);
          if (readDiagnostic) recordError(readDiagnostic);
          if (!same) {
            if (failure && next === 1) {
              recordError(failure);
              save.run(device, peer?.seq ?? 0, peer?.last_apply ?? null, peer ? peer.gap : 1,
                (peer?.failures ?? 0) + 1, peer?.epoch ?? 0, peer?.head ?? null, peer?.waiting ?? 'snapshot failed');
              return 'rejected';
            }
            savePublished.run(publishedKey, published);
            // Keep the last applied state while the newer epoch downloads.
            if (peer) {
              save.run(device, peer.seq, peer.last_apply, peer.gap, peer.failures, peer.epoch, peer.head,
                waiting ?? 'snapshot unavailable');
            } else save.run(device, 0, null, null, 0, 0, null, waiting ?? 'snapshot unavailable');
            return 'stop';
          }
          savePublished.run(publishedKey, published);
          if (failure) recordError(failure);
          save.run(device, seq, peer.last_apply, seq + 1, peer.failures + Number(Boolean(failure)), epoch, head, waiting);
          return 'stop';
        };
        try {
          outcome = yield* retrying(context, () => {
            const preparing = batch && !batchWaiting;
            // Keep background renewal available during journal I/O and pauses.
            // Inside this window only write() renews, on the worker connection.
            const gate = context.heartbeatGate;
            if (preparing && gate && Atomics.compareExchange(gate, 0, 0, 1) !== 0) return 'heartbeat';
            try {
              const natural = preparing && transaction(db, () => {
                const natural = naturalIndex(db, context);
                data.indexChanges(db, changes, natural.maps);
                natural.prepared = data.prepareApply(db, changes, natural.maps, size, identityCache(db, context));
                return natural;
              }, true);
              return write(db, context, check => applyChunk(check, natural), size === 1, 'receive');
            } catch (error) {
              context.natural = null;
              throw error;
            } finally {
              if (preparing && gate) Atomics.store(gate, 0, 0);
            }
          });
        } catch (error) {
          if (error.code !== 'SPAR_SYNC_TIME' || size === 1) throw error;
          size = Math.max(1, Math.floor(size / 2));
          yield;
          continue;
        }
        if (outcome === 'changed') {
          if (reprepares === maxReprepares) {
            context.changed = true;
            return 'stop';
          }
          reprepares++;
        }
        yield;
        if (outcome === 'changed' || outcome === 'heartbeat') {
          if (context.expired()) {
            context.stopped = true;
            return 'stop';
          }
          continue;
        }
        reprepares = 0;
        if (!['applied', 'partial', 'continue'].includes(outcome)) return outcome;
        context.progressed = true;
        if (outcome === 'applied') break;
        if (context.expired()) {
          context.stopped = true;
          return 'stop';
        }
        if (outcome === 'partial') offset += advance;
      }
    }
    return 'done';
  }

  const epochs = fs.readdirSync(base, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  for (const epoch of numbered(epochs, epochPattern).reverse()) {
    if (epoch < (getPeer.get(device)?.epoch ?? 0)) return;
    const folder = folderAt(base, String(epoch));
    const sequences = numbered(fs.readdirSync(folder), filePattern);
    if (!sequences.length) continue;
    // A completed newer epoch makes the sender's earlier epochs redundant.
    const outcome = yield* receiveEpoch(epoch, folder, sequences);
    if (outcome === 'rejected') continue;
    if (outcome !== 'done') context.behind = true;
    return;
  }
}

function* recordDownload(db, context, error, message) {
  const state = { waiting: downloads.waiting, hint: downloads.hintFor(error),
    last_error: { code: error.code, ...(error.errno && { errno: error.errno }), message, at: now() } };
  yield* retrying(context, () => write(db, context, () => saveState(db, 'download-wait', state)));
  return status(db);
}

// options.deadline (ms since epoch) bounds one tick. Each tick still applies at
// least one batch and publishes at least one, so repeated ticks always progress.
function* syncChunks(db, keystore, context) {
  function deferred(waiting, error) {
    const state = { ...status(db), waiting };
    if (context.traceWaitCodes) state.last_error = { code: error.code };
    return state;
  }
  const settings = config(db);
  if (!settings?.enabled) return status(db);
  keystore ??= openKeystore(dbFolder(db));
  checkPlatform();
  let key;
  let root;
  try {
    key = keyFor(keystore, settings);
  } catch (error) {
    if (!error.downloadPending) throw error;
    return yield* recordDownload(db, context, error, 'Could not read sync key file.');
  }
  try {
    root = journal(sharedFolder(db, settings.folder), false);
    if (readBatch(path.join(root, 'group'), 32).toString('ascii') !== settings.group_id) {
      throw new Error('This folder belongs to a different sync group.');
    }
  } catch (error) {
    if (error.downloadPending) return yield* recordDownload(db, context, error, 'Could not read sync group marker.');
    if (unavailable(error)) return deferred('shared folder unavailable', error);
    throw error;
  }
  if (readState(db, 'download-wait')) {
    yield* retrying(context, () => write(db, context, () =>
      db.prepare("DELETE FROM sync_settings WHERE key = 'download-wait'").run()));
  }
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch (error) {
    if (unavailable(error)) return deferred('shared folder unavailable', error);
    throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && devicePattern.test(entry.name) && entry.name !== settings.device) {
      try { yield* receive(db, root, key, settings, entry.name, context); }
      catch (error) { if (!unavailable(error)) throw error; }
      if (context.changed) break;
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
        if (error.downloadPending) return yield* recordDownload(db, context, error, 'Could not read local journal head.');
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
      if (unavailable(error)) return deferred('publish unavailable', error);
      throw error;
    }
    try {
      let attempted = false;
      while (true) {
        if (context.capped?.() || (attempted && context.expired())) {
          context.stopped = true;
          break;
        }
        const staged = yield* stage(db, key, settings.device, context);
        if (!staged) break;
        attempted = true;
        yield;
        if (staged !== 'changed') {
          yield* publish(db, root, settings.device, context);
          yield;
        }
      }
    } catch (error) {
      if (error.downloadPending) return yield* recordDownload(db, context, error, 'Could not read staged journal batch.');
      if (unavailable(error) && error.code !== 'EIO') return deferred('publish unavailable', error);
      throw error;
    }
    yield* retireKeys(db, keystore, context, settings.device);
  } finally {
    db.exec(`PRAGMA synchronous = ${durability}`);
  }
  const waiting = context.stopped ? 'time budget reached' : context.changed ? 'local history changed' : null;
  return waiting ? { ...status(db), waiting } : status(db);
}

const sqliteFlags = () => process.execArgv.filter(arg => arg === '--experimental-sqlite');
const writerAlive = writer => require('./matches').writerAlive(writer);

function workerIdentity() {
  const os = require('node:os');
  const { bootMark } = require('../active');
  let boot = null;
  try { boot = Date.now() - os.uptime() * 1000; } catch { /* Optional in some sandboxes. */ }
  return { token: id(), status: 'running', writer: { pid: process.pid, boot, mark: bootMark() },
    host: { hostname_hash: digest(os.hostname()) } };
}

// One syncer per hub. This lease lives in sync_settings for now and may move
// to connector_run_leases (resource 'sync') once that table lands.
function workerActive(db) {
  const previous = readState(db, 'worker');
  return previous && Date.now() - previous.heartbeat < timing.leaseMs && writerAlive(previous);
}

// Tokens of leases whose sync ended here while the hub stayed too busy to release
// them. This process lives on, so nobody else can reclaim them. Never go by pid:
// another sync may be running in this process, and a pid can be reused.
// The value is when it was given up: past leaseMs any process may take the lease.
const givenUp = new Map();

function claim(db, options) {
  const owner = workerIdentity();
  let replaced;
  const context = timedWrite(db, options, () => {
    db.exec(stateTable);
    // A live pid alone does not hold the lease: a stale heartbeat means a hung worker.
    replaced = readState(db, 'worker')?.token;
    if (workerActive(db) && !givenUp.has(replaced)) throw new Error('Another sync is active for this hub.');
    const heartbeat = Date.now();
    saveState(db, 'worker', { ...owner, heartbeat });
    // lost is set by the heartbeat thread when this worker no longer holds the lease.
    return { owner, token: owner.token, heartbeat, natural: null, progressed: false, stopped: false,
      lost: new Int32Array(new SharedArrayBuffer(4)),
      expired: () => options.deadline !== undefined && Date.now() > options.deadline,
      traceWaitCodes: options.traceWaitCodes,
      onTransaction: options.onTransaction, onOverrun: options.onOverrun, onCheckpoint: options.onCheckpoint, onPause: options.onPause };
  }, true, 'sync lease');
  // Only now is the overwritten lease gone for good: a failed commit keeps it.
  givenUp.delete(replaced);
  for (const [token, at] of givenUp) if (Date.now() - at >= timing.leaseMs) givenUp.delete(token);
  return context;
}

function release(db, context) {
  try {
    timedWrite(db, context, () => {
      if (readState(db, 'worker')?.token === context.token) db.prepare("DELETE FROM sync_settings WHERE key = 'worker'").run();
    }, true, 'sync lease');
    givenUp.delete(context.token);
  } catch (error) {
    givenUp.set(context.token, Date.now());
    throw error;
  }
}

// Renews the lease every heartbeatMs from its own thread and connection, so the
// lease stays fresh while this thread blocks (a Keychain prompt, a cloud file
// download, unsealing a large batch). It sets context.lost when the lease is
// gone (taken over or released) or no renewal succeeded for 2/3 of the lease,
// before any other worker may claim it; write() then stops this worker.
function startHeartbeat(db, context) {
  const { Worker } = require('node:worker_threads');
  context.heartbeatGate = new Int32Array(new SharedArrayBuffer(4));
  const thread = new Worker(__filename, { workerData: { syncHeartbeat: {
    file: db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file,
    token: context.token, owner: context.owner, interval: timing.heartbeatMs, lease: timing.leaseMs,
    lost: context.lost.buffer, gate: context.heartbeatGate.buffer
  } } });
  thread.on('error', () => Atomics.store(context.lost, 0, 1));
  thread.unref();
  return async () => {
    const exited = new Promise(resolve => thread.once('exit', resolve));
    thread.postMessage('stop');
    const timer = setTimeout(() => thread.terminate(), 1000);
    await exited;
    clearTimeout(timer);
  };
}

function heartbeatThread({ file, token, owner, interval, lease, lost, gate }) {
  const { parentPort } = require('node:worker_threads');
  const flag = new Int32Array(lost);
  const heartbeatGate = new Int32Array(gate);
  const db = new (require('./store').sqlite())(file);
  db.exec('PRAGMA busy_timeout = 0');
  const renew = db.prepare(`UPDATE sync_settings SET value = ?
    WHERE key = 'worker' AND json_extract(value, '$.token') = ?`);
  let renewed = Date.now();
  const timer = setInterval(() => {
    try {
      if (Atomics.compareExchange(heartbeatGate, 0, 0, 1) === 0) {
        try {
          const heartbeat = Date.now();
          if (renew.run(JSON.stringify({ ...owner, heartbeat }), token).changes) renewed = heartbeat;
          else Atomics.store(flag, 0, 1);
        } finally { Atomics.store(heartbeatGate, 0, 0); }
      }
    } catch (error) {
      // A busy hub is retried at the next beat. Anything else ends the lease.
      if (!busy(error)) Atomics.store(flag, 0, 1);
    }
    if (Date.now() - renewed >= lease * 2 / 3) Atomics.store(flag, 0, 1);
  }, interval);
  parentPort.once('message', () => {
    clearInterval(timer);
    db.close();
    parentPort.close();
  });
}

function runActive(db) {
  // Read either run layout during the transition. The sync worker uses its own lease.
  return transaction(db, () => {
    const tables = db.prepare(`SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name IN ('connector_run_leases', 'connector_run_slot')`).all();
    return tables.some(({ name }) => {
      const rows = name === 'connector_run_leases'
        ? db.prepare("SELECT writer FROM connector_run_leases WHERE resource = 'run' AND heartbeat > ?").all(Date.now() - timing.leaseMs)
        : db.prepare('SELECT writer FROM connector_run_slot').all();
      // A null, malformed or older-shaped row only decides the pacing. It must not stop sync.
      return rows.some(({ writer }) => {
        let record;
        try { record = JSON.parse(writer); } catch { return false; }
        return record !== null && typeof record === 'object' && writerAlive(record);
      });
    });
  }, true);
}

// The worker turns off automatic checkpoints, so none of its timed commits pays
// for one. It copies the WAL back here, between chunks and without waiting, so
// the WAL stays small and no run's commit inherits a large checkpoint.
function checkpoint(db, context) {
  try { context.onCheckpoint?.(db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()); }
  catch (error) { if (!busy(error)) throw error; }
}

async function retryBusy(work, expired) {
  for (let delay = 25; ; delay = Math.min(250, delay * 2)) {
    try { return await work(); }
    catch (error) {
      if (!busy(error) || expired()) throw error;
      await sleep(delay);
    }
  }
}

// first is the deadline of the start, computed once by workerTick. Later slices get their own.
async function runWorker(db, options, first) {
  const { budget, cap } = options;
  let deadline = first;
  const expired = () => Date.now() >= (deadline ?? Infinity);
  const off = await retryBusy(() => config(db)?.enabled ? null : status(db), expired);
  if (off) return off;
  const context = await retryBusy(() => claim(db, options), expired);
  if (cap !== undefined) {
    context.expired = () => Date.now() >= deadline;
    context.capped = () => Date.now() >= cap;
  }
  context.retryBusy = true;
  let stopHeartbeat;
  try {
    stopHeartbeat = startHeartbeat(db, context);
    const slice = () => retryBusy(async () => {
      context.natural = null;
      const chunks = syncChunks(db, options.keystore, context);
      try {
        while (true) {
          const step = chunks.next();
          checkpoint(db, context);
          if (step.done) return step.value;
          if (Atomics.load(context.lost, 0)) throw leaseLost();
          const active = runActive(db);
          const delay = Math.max(step.value ?? 0, active ? 250 : 25);
          const started = context.onPause && performance.now();
          await sleep(delay);
          context.onPause?.({ active, backoff: step.value, delay, elapsed: performance.now() - started });
        }
      } finally { chunks.return(); }
    }, context.expired).catch(error => {
      if (busy(error) && context.expired()) return { ...status(db), waiting: 'hub busy' };
      throw error;
    });
    while (true) {
      const state = await slice();
      if (cap === undefined || Date.now() >= cap || !state.enabled) return state;
      if (!context.behind && state.waiting !== 'time budget reached') return state;
      // Continue only after a slice ran out of time, met a local write or a busy
      // hub. A peer that waits or fails (a gap, newer schema, bad batch) is left
      // to the next tick, so each tick counts at most one failure.
      if (!context.stopped && !context.changed && state.waiting !== 'hub busy') return state;
      // Retry a busy hub without spinning.
      if (!context.progressed) {
        const delay = context.changed || context.stopped ? 25 : 1000;
        await sleep(Math.min(delay, Math.max(0, cap - Date.now())));
      }
      if (Date.now() >= cap) return state;
      deadline = Math.min(Date.now() + budget, cap);
      Object.assign(context, { progressed: false, stopped: false, changed: false, behind: false });
    }
  } finally {
    await stopHeartbeat?.();
    // A short wait here lets a competing run finish its write. If the hub stays
    // busy, the next tick in this process takes the lease back (givenUp), and any
    // other worker can reclaim it once this process has exited.
    const releaseDeadline = Date.now() + 250;
    try { await retryBusy(() => release(db, context), () => releaseDeadline < Date.now()); }
    catch (error) { if (!busy(error)) throw error; }
  }
}

// The blocking worker run behind spar hub sync now, compact and pairing. budget
// bounds the work (the worker stops starting batches after it and resumes next
// time from its cursor); the timeout bounds the wait even if the worker hangs.
function nowWorker(folder, budget = 10 * 60 * 1000) {
  return [[...sqliteFlags(), __filename, folder, '--now', String(budget)],
    { encoding: 'utf8', windowsHide: true, timeout: budget + 60 * 1000, killSignal: 'SIGKILL' }];
}

// Terminal commands only. Without a keystore this blocks the calling process until
// the worker exits, so tool calls and runs must use scheduleSync instead
// (design §3.6; test/hub-sync-review.js checks the callers).
function syncIfEnabled(db, keystore, options = {}) {
  if (!config(db)?.enabled) return status(db);
  if (!keystore) {
    const result = require('node:child_process').spawnSync(process.execPath, ...nowWorker(dbFolder(db), options.budget));
    if (result.error?.code === 'ETIMEDOUT') {
      throw new Error('The sync worker did not finish in time. Its progress is saved. Run spar hub sync now again.');
    }
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'Sync worker exited.');
    return JSON.parse(result.stdout);
  }
  // In-process callers with an injected keystore use the same transaction driver.
  const timeout = db.prepare('PRAGMA busy_timeout').get().timeout;
  db.exec('PRAGMA busy_timeout = 0');
  try {
    const context = claim(db, options);
    try {
      const chunks = syncChunks(db, keystore, context);
      let step;
      // A number is a backoff in ms (a busy link on Windows). Wait it out here too.
      const pause = new Int32Array(new SharedArrayBuffer(4));
      do {
        step = chunks.next();
        if (!step.done && typeof step.value === 'number' && step.value > 0) Atomics.wait(pause, 0, 0, step.value);
      } while (!step.done);
      return step.value;
    } finally { release(db, context); }
  } finally { db.exec(`PRAGMA busy_timeout = ${timeout}`); }
}

const catchUpLimit = 4 * 60 * 1000;
const shutdownMargin = 5000;
const workers = new Map();
function scheduleSync(db, {
  timeout = 15000, detached = false, catchUpMs = catchUpLimit, onError = () => {}, onDone = () => {}
} = {}) {
  if (!config(db)?.enabled) return false;
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sync_settings'").get() && workerActive(db)) return false;
  const folder = dbFolder(db);
  const cap = detached ? Date.now() + Math.min(catchUpMs, catchUpLimit) : undefined;
  let worker = workers.get(folder);
  if (!worker) {
    const { fork } = require('node:child_process');
    const child = fork(__filename, [folder], {
      execArgv: sqliteFlags(),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, detached
    });
    worker = { child, finish: null };
    workers.set(folder, worker);
    child.on('message', ({ error, exit }) => {
      if (exit && workers.get(folder) === worker) workers.delete(folder);
      worker.finish?.(error && new Error(error));
    });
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
  }, detached ? Math.max(0, cap - Date.now()) + shutdownMargin : timeout);
  timer.unref();
  worker.finish = error => {
    clearTimeout(timer);
    worker.finish = null;
    if (error) onError(error);
    else onDone();
  };
  worker.child.send({ sync: true, budget: Math.floor(timeout / 2), cap }, error => {
    if (error) worker.finish?.(error);
  });
  return true;
}

function connectWorker(folder) {
  const { sqlite, withPrivateUmask } = require('./store');
  const DatabaseSync = sqlite();
  const db = withPrivateUmask(() => new DatabaseSync(path.join(folder, 'spar.db')));
  try {
    // runWorker checkpoints between chunks (see checkpoint), never inside a timed commit.
    db.exec('PRAGMA busy_timeout = 0; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 0;');
    // The same definition as openHub registers, so the sync triggers behave alike.
    db.function('spar_sync_hash', { deterministic: true }, value => value == null ? null : data.hash(value));
    return db;
  } catch (error) { db.close(); throw error; }
}

// Another program that closes the hub as its last user holds it exclusively for a moment. Neither step
// waits by itself, so a busy answer is tried again until the caller's deadline.
function openWorker(folder, expired) {
  return retryBusy(() => {
    // Validate the existing hub and its sidecars without migrations or match recovery. Before every try,
    // so a hub file that is gone by then is an error and is not made again, empty.
    require('./store').openHubReadOnly(folder, { busyTimeout: 0 }).close();
    return connectWorker(folder);
  }, expired);
}

async function workerTick(folder, options = {}) {
  const { budget, cap } = options;
  // One limit for the opening, the settings read and the lease.
  const deadline = cap === undefined ? options.deadline : Math.min(Date.now() + budget, cap);
  const db = await openWorker(folder, () => Date.now() >= (deadline ?? Infinity));
  try { return await runWorker(db, options, deadline); }
  finally { db.close(); }
}

const threads = require('node:worker_threads');
if (!threads.isMainThread && threads.workerData?.syncHeartbeat) {
  heartbeatThread(threads.workerData.syncHeartbeat);
} else if (!threads.isMainThread && threads.workerData?.syncWatchdog) {
  // The main thread can block in SQLite or cloud-file I/O after capture exits.
  setTimeout(() => process.kill(process.pid, 'SIGKILL'),
    Math.max(0, threads.workerData.syncWatchdog - Date.now()));
} else if (require.main === module && threads.isMainThread) {
  const folder = process.argv[2];
  if (process.argv[3] === '--now') {
    const budget = Number(process.argv[4]);
    const options = Number.isSafeInteger(budget) && budget > 0 ? { deadline: Date.now() + budget } : {};
    workerTick(folder, options).then(state => console.log(require('../clean').json(state)), error => {
      console.error(require('../clean').clean(error.message));
      process.exitCode = 1;
    });
  } else {
    let working = false;
    // The capture process may already have exited (a detached worker outlives it),
    // so a reply that cannot be delivered is dropped. The tick's work is committed.
    const reply = payload => {
      try { if (process.connected) process.send(payload, () => {}); }
      catch { /* nobody is listening */ }
    };
    process.on('message', async message => {
      if (working || message?.sync !== true || !Number.isSafeInteger(message.budget)) return;
      working = true;
      const exit = Number.isSafeInteger(message.cap);
      let watchdog;
      try {
        if (exit) {
          watchdog = new threads.Worker(__filename, { workerData: { syncWatchdog: message.cap + shutdownMargin } });
          watchdog.on('error', () => process.exit(1));
          watchdog.unref();
        }
        if (!exit || Date.now() < message.cap) {
          const options = exit ? { cap: message.cap, budget: message.budget } : { deadline: Date.now() + message.budget };
          await workerTick(folder, options);
        }
        reply({ exit });
      } catch (error) { reply({ error: error.message, exit }); }
      finally {
        if (exit) {
          if (process.connected) process.disconnect();
          // Let the unref'd watchdog bound shutdown too.
        } else working = false;
      }
    });
  }
}

module.exports = { configure, init: configure, restore, compact, setEnabled, leave, status, onlineOnlyJournals, syncIfEnabled, scheduleSync,
  sharedFolder, journal, folderAt, config, dbFolder, keyFor, readBatch, unavailable, seal, unseal, limits, workerTick,
  timing, runActive, nowWorker, chunkRows };
