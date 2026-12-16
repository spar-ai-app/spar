'use strict';

// Sealed objects for attachment parts (PR 3 of the file sync design). One object holds one part of one file,
// sealed with the same AES-256-GCM and the same group key the history journal uses. The files live in a
// separate folder beside the journal, so older versions of spar never look at them. Nothing here reads or
// writes the hub, and nothing in the normal sync path calls it: file sync stays disabled.
//
// Object file: one version byte, a 12 byte nonce, a 16 byte tag, then the ciphertext. Nothing else is in
// the clear. The associated data is not stored: the reader rebuilds it from the version, the group, the
// object type and the object's own relative name, so an object moved to another name, another position or
// another group fails to authenticate. Inside the ciphertext are a short header (slot, parent, whole-file
// digest, position, counts, lengths, part digest), the part bytes and zero padding up to a 4 KiB bucket.
// Object names are keyed hashes, so they show no file name, owner or content.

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
const minObject = overhead + bucket;
const maxObject = overhead + Math.ceil((4 + maxHeader + partBytes) / bucket) * bucket;
const hex = /^[a-f0-9]{64}$/;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// Separate keys for naming and for sealing parts, both derived from the group key. No key is stored.
function derive(key, group, purpose) {
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.from(group), Buffer.from(`${label} ${purpose}`), 32));
}

function transport({ folder, group, key }) {
  if (typeof folder !== 'string' || !folder || typeof group !== 'string' || !group) throw new Error('Invalid sync transport.');
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Sync key is unavailable.');
  return { folder, group, keys: { name: derive(key, group, 'name'), part: derive(key, group, 'part') } };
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

const aadOf = (t, name) => Buffer.from(JSON.stringify({ v: version, group: t.group, type: 'part', key: name }));
const objectKey = (t, nonce, aad) => Buffer.from(crypto.hkdfSync('sha256', t.keys.part, nonce, aad, 32));
const roundUp = length => Math.ceil(length / bucket) * bucket;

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
  const nonce = crypto.randomBytes(12);
  const aad = aadOf(t, name);
  const cipher = crypto.createCipheriv('aes-256-gcm', objectKey(t, nonce, aad), nonce);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(body), cipher.final()]);
  return Buffer.concat([Buffer.from([version]), nonce, cipher.getAuthTag(), encrypted]);
}

const integer = value => Number.isSafeInteger(value) && value >= 0;
const wellFormed = header => header !== null && typeof header === 'object' && hex.test(header.A) && hex.test(header.parent) &&
  hex.test(header.digest) && hex.test(header.sha256) && integer(header.position) && integer(header.parts) &&
  integer(header.size) && integer(header.length);

// Authenticate one object for the name it was read from, and return its header and part bytes. The reason
// is one fixed word and never carries file text: truncated, version, auth, malformed or digest.
function open(t, name, sealed) {
  if (!(sealed instanceof Uint8Array) || sealed.length < minObject || (sealed.length - overhead) % bucket) {
    return { ok: false, reason: 'truncated' };
  }
  if (sealed[0] !== version) return { ok: false, reason: 'version' };
  let body;
  try {
    const aad = aadOf(t, name);
    const nonce = sealed.subarray(1, 13);
    const decipher = crypto.createDecipheriv('aes-256-gcm', objectKey(t, nonce, aad), nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(13, 29));
    body = Buffer.concat([decipher.update(sealed.subarray(29)), decipher.final()]);
  } catch { return { ok: false, reason: 'auth' }; }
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

function locate(t, name, create) {
  const base = sync.folderAt(sync.folderAt(t.folder, 'spar-sync', create), folderName, create);
  const [bucketName, file] = name.split('/');
  return { dir: sync.folderAt(base, bucketName, create), file };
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

module.exports = { transport, forHub, nameOf, seal, open, read, exists, write, maxObject };
