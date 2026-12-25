'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const maxText = 1_000_000;
const maxCopy = 10 * maxText;
// Names that suggest credentials or hidden settings, and folders of generated or third-party files.
const sensitive = /^(?:\..*|credentials?(?:[._-].*)?|secrets?(?:[._-].*)?|(?:auth|service[-_]?account|client[-_]?secret)\.json|id_(?:rsa|ecdsa|ed25519)(?:\..*)?)$/i;
const generated = /^(?:node_modules|dist|build|coverage|target|vendor|__pycache__)$/i;
const ignored = part => sensitive.test(part) || generated.test(part);
const keyFile = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i;
const decoder = new TextDecoder('utf-8', { fatal: true });

// root: the repo top for a match file. Only the path below it is judged, so a repo that lives under a
// folder called build or .work still records its files. An attachment has no root: its whole path is
// checked for sensitive names, and a generated-folder name above it says nothing about the file.
function fileArtifact(file, bytes, created = false, root) {
  const absolute = path.resolve(file);
  const name = path.basename(absolute);
  const skip = root ? path.relative(root, absolute).split(path.sep).some(ignored)
    : absolute.split(path.sep).some(part => sensitive.test(part));
  if (skip || keyFile.test(name)) return null;
  let text;
  if (bytes.length <= maxText) {
    try {
      const value = decoder.decode(bytes);
      if (!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) text = value;
    } catch { /* Binary data has no searchable text. */ }
  }
  return { name, path: absolute, size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), created, text,
    bytes: created && bytes.length < maxCopy ? bytes.toString('base64') : undefined };
}

const privateMatchPath = relative => relative.split('/').some(part => !part || ignored(part)) || keyFile.test(relative);

function readMatchFile(root, relative, created, copy = true) {
  const file = path.join(root, relative);
  if (privateMatchPath(relative)) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  try {
    // bigint: a number rounds neighbouring Windows file IDs into one.
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || fs.realpathSync(file) !== file) return null;
    const length = Number(stat.size);
    const keep = length <= maxText || (created && copy && length < maxCopy);
    const bytes = Buffer.alloc(keep ? length : 64 * 1024);
    const digest = createHash('sha256');
    let offset = 0;
    while (offset < length) {
      const target = keep ? offset : 0;
      const count = fs.readSync(fd, bytes, target, Math.min(bytes.length - target, length - offset), offset);
      if (!count) return null;
      digest.update(bytes.subarray(target, target + count));
      offset += count;
    }
    // Identity, size and time come from one look at the name.
    const after = fs.statSync(file, { bigint: true });
    if (after.ino !== stat.ino || after.dev !== stat.dev || after.size !== stat.size ||
        after.mtimeNs !== stat.mtimeNs || fs.realpathSync(file) !== file) return null;
    if (keep) {
      const artifact = fileArtifact(file, bytes, created, root);
      if (artifact && !copy) delete artifact.bytes;
      return artifact;
    }
    return { name: path.basename(file), path: file, size: length, sha256: digest.digest('hex'), created };
  } finally { fs.closeSync(fd); }
}

function ensureBlobTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS artifact_blobs (sha256 TEXT PRIMARY KEY, content BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS artifact_sources (message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      sha256 TEXT NOT NULL REFERENCES artifact_blobs(sha256));`);
}

// Large attachments are stored as ordered chunks under their attachment ID.
function ensureChunkTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS attachment_chunks (
    attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, content BLOB NOT NULL,
    PRIMARY KEY (attachment_id, position)
  ) WITHOUT ROWID`);
}

function saveBlob(db, messageId, sha256, content) {
  ensureBlobTables(db);
  db.prepare('INSERT OR IGNORE INTO artifact_blobs VALUES (?, ?)').run(sha256, content);
  db.prepare('INSERT OR IGNORE INTO artifact_sources VALUES (?, ?)').run(messageId, sha256);
}

function saveArtifacts(db, record, files, own = false) {
  if (!files?.length) return;
  const segment = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ? ORDER BY rowid LIMIT 1').get(record.id)?.id;
  if (!segment) return;
  const insert = db.prepare(`INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at)
    VALUES (?, ?, ?, ?, 'system', ?, ?) ON CONFLICT(segment_id, native_id) DO NOTHING`);
  const { markLocalMessage } = require('./sync-data');
  let position = 1_000_000;
  for (const { text, bytes, ...file } of files) {
    const id = randomUUID();
    // The path is hashed: message IDs are served to connectors, and a local path is not theirs to see.
    const nativeId = 'artifact:' + file.sha256 + ':' + createHash('sha256').update(file.path).digest('hex');
    if (!insert.run(id, segment, nativeId, position++, text ?? file.name, record.updated_at ?? record.started_at).changes) continue;
    require('./quarantine').markRun(db, id);
    markLocalMessage(db, id);
    const attachmentId = randomUUID();
    const note = JSON.stringify({ ...file, match_id: record.id });
    db.prepare(`INSERT INTO attachments (id, message_id, name, kind, status, note)
      VALUES (?, ?, ?, 'spar-file', 'present', ?)`).run(attachmentId, id, file.name, note);
    if (own) require('./quarantine').markNote(db, attachmentId, note);
    if (bytes !== undefined) {
      saveBlob(db, id, file.sha256, Buffer.from(bytes, 'base64'));
    }
    require('./quarantine').markArtifact(db, id, attachmentId);
  }
}

module.exports = { sensitiveName: part => sensitive.test(part), keyFile, privateMatchPath, ensureBlobTables, ensureChunkTable, saveBlob, fileArtifact, readMatchFile, saveArtifacts };
