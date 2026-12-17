'use strict';

// Sealed objects for attachment files (PR 3 and PR 4 of the file sync design). One part object holds one part
// of one file, a manifest object describes one version of a file, and a tombstone object says a file was
// deleted. All are sealed with the same AES-256-GCM and the same group key the history journal uses. The
// files live in a separate folder beside the journal, so older versions of spar never look at them. Nothing
// here reads or writes the hub, and nothing in the normal sync path calls it: file sync stays disabled.
//
// Object file: one version byte, a 12 byte nonce, a 16 byte tag, then the ciphertext. Nothing else is in
// the clear. The associated data is not stored: the reader rebuilds it from the version, the group, the
// object type and the object's own relative name, so an object moved to another name, another position,
// another type or another group fails to authenticate. Inside a part's ciphertext are a short header (slot,
// parent, whole-file digest, position, counts, lengths, part digest), the part bytes and zero padding up to
// a 4 KiB bucket. A manifest or a tombstone holds one JSON record and the same padding. Object names are
// keyed hashes, so they show no file name, owner or content.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const sync = require('./sync');
const { partBytes } = require('./sync-stage');

const version = 1;
const label = 'spar-sync-files-v1';
const folderName = 'files-v1';
const bucket = 4096;
const overhead = 1 + 12 + 16;
const maxHeader = 2048;
const maxRecord = 64 * 1024;
const minObject = overhead + bucket;
const maxObject = overhead + Math.ceil((4 + maxHeader + partBytes) / bucket) * bucket;
const hex = /^[a-f0-9]{64}$/;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const keyed = (key, value) => crypto.createHmac('sha256', key).update(JSON.stringify(value)).digest('hex');

// Separate keys for naming, for sealing parts and for sealing records, all derived from the group key. No key is stored.
function derive(key, group, purpose) {
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.from(group), Buffer.from(`${label} ${purpose}`), 32));
}

function transport({ folder, group, key }) {
  if (typeof folder !== 'string' || !folder || typeof group !== 'string' || !group) throw new Error('Invalid sync transport.');
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Sync key is unavailable.');
  return { folder, group, keys: { name: derive(key, group, 'name'), part: derive(key, group, 'part'),
    manifest: derive(key, group, 'manifest') } };
}

// The transport of this hub's own sync identity. The key comes from the existing key store.
function forHub(db, keystore) {
  const settings = sync.config(db);
  if (!settings) throw new Error('Initialize or join sync first.');
  return transport({ folder: settings.folder, group: settings.group_id, key: sync.keyFor(keystore, settings) });
}

// The relative name of one part: a keyed hash of the slot, then a keyed hash of (digest, position) under it.
function nameOf(t, { A, digest, position }) {
  if (!hex.test(A) || !hex.test(digest) || !Number.isSafeInteger(position) || position < 0) throw new TypeError('Invalid object address.');
  const slot = crypto.createHmac('sha256', t.keys.name).update(A).digest();
  const name = crypto.createHmac('sha256', slot).update(JSON.stringify([digest, position])).digest('hex');
  return `${name.slice(0, 2)}/${name}.obj`;
}

// Manifests of one slot share a folder named by a keyed hash of the slot. The folder name is not the key of
// any part name, so it cannot be used to test guesses of a file digest.
function manifestDir(t, A) {
  if (!hex.test(A)) throw new TypeError('Invalid object address.');
  const slot = keyed(t.keys.name, ['manifests', A]);
  return `m/${slot.slice(0, 2)}/${slot}`;
}

// One manifest, named by a keyed hash of the slot and the manifest's canonical id.
function manifestName(t, A, id) {
  if (!hex.test(id)) throw new TypeError('Invalid object address.');
  return `${manifestDir(t, A)}/${keyed(t.keys.name, ['manifest', A, id])}.obj`;
}

function tombstoneName(t, A) {
  if (!hex.test(A)) throw new TypeError('Invalid object address.');
  const name = keyed(t.keys.name, ['tombstone', A]);
  return `t/${name.slice(0, 2)}/${name}.obj`;
}

const aadOf = (t, name, type = 'part') => Buffer.from(JSON.stringify({ v: version, group: t.group, type, key: name }));
const objectKey = (t, nonce, aad, type) => Buffer.from(crypto.hkdfSync('sha256', type === 'part' ? t.keys.part : t.keys.manifest, nonce, aad, 32));
const roundUp = length => Math.ceil(length / bucket) * bucket;

function encrypt(t, type, name, body) {
  const nonce = crypto.randomBytes(12);
  const aad = aadOf(t, name, type);
  const cipher = crypto.createCipheriv('aes-256-gcm', objectKey(t, nonce, aad, type), nonce);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(body), cipher.final()]);
  return Buffer.concat([Buffer.from([version]), nonce, cipher.getAuthTag(), encrypted]);
}

function decrypt(t, type, name, sealed) {
  if (!(sealed instanceof Uint8Array) || sealed.length < minObject || (sealed.length - overhead) % bucket) {
    return { ok: false, reason: 'truncated' };
  }
  if (sealed[0] !== version) return { ok: false, reason: 'version' };
  try {
    const aad = aadOf(t, name, type);
    const nonce = sealed.subarray(1, 13);
    const decipher = crypto.createDecipheriv('aes-256-gcm', objectKey(t, nonce, aad, type), nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(13, 29));
    return { ok: true, body: Buffer.concat([decipher.update(sealed.subarray(29)), decipher.final()]) };
  } catch { return { ok: false, reason: 'auth' }; }
}

// Seal one part. The header is checked against the bytes so a bad object is never written.
function seal(t, name, header, bytes) {
  if (!(bytes instanceof Uint8Array) || header.length !== bytes.length || header.sha256 !== sha256(bytes) || bytes.length > partBytes) {
    throw new TypeError('Invalid part.');
  }
  const head = Buffer.from(JSON.stringify(header));
  if (head.length > maxHeader) throw new TypeError('Invalid part header.');
  const body = Buffer.alloc(roundUp(4 + head.length + bytes.length));
  body.writeUInt32BE(head.length, 0);
  head.copy(body, 4);
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).copy(body, 4 + head.length);
  return encrypt(t, 'part', name, body);
}

const integer = value => Number.isSafeInteger(value) && value >= 0;
const wellFormed = header => header !== null && typeof header === 'object' && hex.test(header.A) && hex.test(header.parent) &&
  hex.test(header.digest) && hex.test(header.sha256) && integer(header.position) && integer(header.parts) &&
  integer(header.size) && integer(header.length);

// Authenticate one object for the name it was read from, and return its header and part bytes. The reason
// is one fixed word and never carries file text: truncated, version, auth, malformed or digest.
function open(t, name, sealed) {
  const plain = decrypt(t, 'part', name, sealed);
  if (!plain.ok) return plain;
  const body = plain.body;
  const size = body.length >= 4 ? body.readUInt32BE(0) : Infinity;
  if (size > maxHeader || 4 + size > body.length) return { ok: false, reason: 'malformed' };
  let header;
  try { header = JSON.parse(body.subarray(4, 4 + size)); } catch { return { ok: false, reason: 'malformed' }; }
  if (!wellFormed(header) || header.length > partBytes || roundUp(4 + size + header.length) !== body.length) {
    return { ok: false, reason: 'malformed' };
  }
  const bytes = body.subarray(4 + size, 4 + size + header.length);
  if (sha256(bytes) !== header.sha256) return { ok: false, reason: 'digest' };
  return { ok: true, header, bytes };
}

// Seal one record (a manifest or a tombstone) for the name it will be stored under.
function sealRecord(t, type, name, record) {
  if (type !== 'manifest' && type !== 'tombstone') throw new TypeError('Invalid record type.');
  const head = Buffer.from(JSON.stringify(record));
  if (head.length > maxRecord) throw new TypeError('Invalid record.');
  const body = Buffer.alloc(roundUp(4 + head.length));
  body.writeUInt32BE(head.length, 0);
  head.copy(body, 4);
  return encrypt(t, type, name, body);
}

// Authenticate one record. Like open, the reason is one fixed word. The caller checks the record's fields.
function openRecord(t, type, name, sealed) {
  const plain = decrypt(t, type, name, sealed);
  if (!plain.ok) return plain;
  const body = plain.body;
  const size = body.length >= 4 ? body.readUInt32BE(0) : Infinity;
  if (size > maxRecord || 4 + size > body.length || roundUp(4 + size) !== body.length) return { ok: false, reason: 'malformed' };
  try { return { ok: true, record: JSON.parse(body.subarray(4, 4 + size)) }; } catch { return { ok: false, reason: 'malformed' }; }
}

function root(t, create) {
  return sync.folderAt(sync.folderAt(t.folder, 'spar-sync', create), folderName, create);
}

function folder(t, segments, create) {
  let dir = root(t, create);
  for (const segment of segments) dir = sync.folderAt(dir, segment, create);
  return dir;
}

function locate(t, name, create) {
  const segments = name.split('/');
  const file = segments.pop();
  return { dir: folder(t, segments, create), file };
}

function readFailure(error) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 'missing';
  if (sync.unavailable(error)) return 'unavailable';
  if (error.message === 'Incomplete journal.') return 'truncated';
  if (error.message === 'Invalid journal file.') return 'invalid';
  return 'unreadable';
}

// Read one object with the journal's regular-file checks. Absent and not-yet-downloaded objects are
// reported as missing or unavailable, which a caller waits on, and nothing here throws.
function read(t, name) {
  try {
    const { dir, file } = locate(t, name, false);
    return { ok: true, bytes: sync.readBatch(path.join(dir, file), maxObject) };
  } catch (error) { return { ok: false, reason: readFailure(error) }; }
}

function exists(t, name) {
  try {
    const { dir, file } = locate(t, name, false);
    return Boolean(fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isFile());
  } catch { return false; }
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Write one sealed object. The bytes go to a private temporary file in the same folder and are flushed
// first. Without replace the object is linked into its name, which fails rather than overwrite, so a
// competing copy is never lost: false means the name was taken and the caller must authenticate what is
// there. With replace the temporary file is renamed over a copy that failed authentication.
function write(t, name, bytes, replace = false) {
  const { dir, file } = locate(t, name, true);
  const final = path.join(dir, file);
  const temp = path.join(dir, '.' + crypto.randomUUID() + '.tmp');
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    for (let attempt = 0; ; attempt++) {
      try {
        if (replace) fs.renameSync(temp, final);
        else fs.linkSync(temp, final);
        break;
      } catch (error) {
        if (!replace && error.code === 'EEXIST') return false;
        if (!['EBUSY', 'EPERM'].includes(error.code) || attempt === 4) throw error;
        pause(25 * (attempt + 1));
      }
    }
    if (process.platform !== 'win32') {
      const directory = fs.openSync(dir, 'r');
      try { fs.fsyncSync(directory); }
      finally { fs.closeSync(directory); }
    }
    return true;
  } finally {
    try { fs.unlinkSync(temp); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// Publish one sealed object under its name. A name that is free is written. A name that is taken is read
// first, and check(bytes) says what is there: 'same' (an authentic copy, reuse it), 'bad' (it failed
// authentication) or anything else (authentic but different). Only a copy that was read and then failed
// authentication is replaced. A copy that cannot be read now (a cloud placeholder that is not downloaded, a
// folder or link in its place, a file that changed under the read) is never overwritten: the call stops
// with the reason unavailable or unreadable and is retried later. Authentic but different stops as conflict.
function publish(t, name, sealed, check) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (write(t, name, sealed)) return { ok: true, wrote: true };
    const existing = read(t, name);
    // The name was freed between the failed write and the read, so it is written again.
    if (!existing.ok && existing.reason === 'missing') continue;
    if (!existing.ok) return { ok: false, reason: existing.reason === 'unavailable' ? 'unavailable' : 'unreadable' };
    const verdict = check(existing.bytes);
    if (verdict === 'same') return { ok: true, wrote: false };
    if (verdict !== 'bad') return { ok: false, reason: 'conflict' };
    write(t, name, sealed, true);
    return { ok: true, wrote: true };
  }
  return { ok: false, reason: 'unreadable' };
}

// The regular files of one object folder, by name. A folder that is not there yet has none.
function list(t, dirName) {
  try {
    const names = fs.readdirSync(folder(t, dirName.split('/'), false), { withFileTypes: true }).filter(entry => entry.isFile() && /\.obj$/.test(entry.name))
      .map(entry => entry.name).sort();
    return { ok: true, names };
  } catch (error) {
    const reason = readFailure(error);
    return reason === 'missing' ? { ok: true, names: [] } : { ok: false, reason: reason === 'unavailable' ? 'unavailable' : 'unreadable' };
  }
}

const kinds = [[/^[a-f0-9]{2}\/[a-f0-9]{64}\.obj$/, 'part'], [/^m\/[a-f0-9]{2}\/[a-f0-9]{64}\/[a-f0-9]{64}\.obj$/, 'manifest'],
  [/^t\/[a-f0-9]{2}\/[a-f0-9]{64}\.obj$/, 'tombstone'], [/(^|\/)\.[a-f0-9-]{36}\.tmp$/, 'temp']];
const kindOf = relative => kinds.find(([pattern]) => pattern.test(relative))?.[1] ?? 'other';

// Every regular file under the object folder, as { relative, kind } with a forward-slash name. Links and
// folders that are not plain are never followed. complete is false when some folder could not be listed.
function walk(t) {
  const found = { entries: [], complete: true };
  let base;
  try { base = root(t, false); } catch (error) {
    found.complete = readFailure(error) === 'missing';
    return found;
  }
  const visit = (dir, prefix) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) {
      if (readFailure(error) !== 'missing') found.complete = false;
      return;
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(path.join(dir, entry.name), relative);
      else if (entry.isFile()) found.entries.push({ relative, kind: kindOf(relative) });
    }
  };
  visit(base, '');
  return found;
}

// Remove one regular file by its name: 'removed', 'absent' or 'failed'. A folder or link there is never removed.
function remove(t, name) {
  try {
    const { dir, file } = locate(t, name, false);
    const target = path.join(dir, file);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return 'absent';
    if (!stat.isFile()) return 'failed';
    fs.unlinkSync(target);
    return 'removed';
  } catch (error) { return readFailure(error) === 'missing' ? 'absent' : 'failed'; }
}

// How old a file in the object folder is, by the folder's own clock: the time stamp of a file made now in the
// same folder minus the file's own. A computer's wall clock says nothing about a file another computer wrote.
// Null when it cannot be told.
function age(t, name) {
  try {
    const { dir, file } = locate(t, name, false);
    const stat = fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    const probe = path.join(root(t, false), '.' + crypto.randomUUID() + '.tmp');
    fs.writeFileSync(probe, '', { flag: 'wx', mode: 0o600 });
    try { return fs.statSync(probe).mtimeMs - stat.mtimeMs; }
    finally { fs.unlinkSync(probe); }
  } catch { return null; }
}

module.exports = { transport, forHub, nameOf, manifestDir, manifestName, tombstoneName, seal, open, sealRecord, openRecord,
  read, exists, write, publish, list, walk, remove, age, maxObject };
