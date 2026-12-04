'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const maxText = 1_000_000;
const maxCopy = 10 * maxText;
const ignored = /^(?:\..*|node_modules|dist|build|coverage|target|vendor|__pycache__|credentials?(?:[._-].*)?|secrets?(?:[._-].*)?|(?:auth|service[-_]?account|client[-_]?secret)\.json|id_(?:rsa|ecdsa|ed25519)(?:\..*)?)$/i;
const keyFile = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i;
const decoder = new TextDecoder('utf-8', { fatal: true });

function fileArtifact(file, bytes, created = false) {
  const absolute = path.resolve(file);
  const name = path.basename(absolute);
  if (absolute.split(path.sep).some(part => ignored.test(part)) || keyFile.test(name)) return null;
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

function readMatchFile(root, relative, created, copy = true) {
  const file = path.join(root, relative);
  if (relative.split('/').some(part => !part || ignored.test(part)) || keyFile.test(file)) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file) return null;
    const keep = stat.size <= maxText || (created && copy && stat.size < maxCopy);
    const bytes = Buffer.alloc(keep ? stat.size : 64 * 1024);
    const digest = createHash('sha256');
    let offset = 0;
    while (offset < stat.size) {
      const target = keep ? offset : 0;
      const count = fs.readSync(fd, bytes, target, Math.min(bytes.length - target, stat.size - offset), offset);
      if (!count) return null;
      digest.update(bytes.subarray(target, target + count));
      offset += count;
    }
    const after = fs.statSync(file);
    if (after.ino !== stat.ino || after.dev !== stat.dev || after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs || fs.realpathSync(file) !== file) return null;
    if (keep) {
      const artifact = fileArtifact(file, bytes, created);
      if (artifact && !copy) delete artifact.bytes;
      return artifact;
    }
    return { name: path.basename(file), path: file, size: stat.size, sha256: digest.digest('hex'), created };
  } finally { fs.closeSync(fd); }
}

function saveBlob(db, messageId, sha256, content) {
  db.exec(`CREATE TABLE IF NOT EXISTS artifact_blobs (sha256 TEXT PRIMARY KEY, content BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS artifact_sources (message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      sha256 TEXT NOT NULL REFERENCES artifact_blobs(sha256));`);
  db.prepare('INSERT OR IGNORE INTO artifact_blobs VALUES (?, ?)').run(sha256, content);
  db.prepare('INSERT OR IGNORE INTO artifact_sources VALUES (?, ?)').run(messageId, sha256);
}

function saveArtifacts(db, record, files) {
  if (!files?.length) return;
  const segment = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ? ORDER BY rowid LIMIT 1').get(record.id)?.id;
  if (!segment) return;
  const insert = db.prepare(`INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at)
    VALUES (?, ?, ?, ?, 'system', ?, ?) ON CONFLICT(segment_id, native_id) DO NOTHING`);
  let position = 1_000_000;
  for (const { text, bytes, ...file } of files) {
    const id = randomUUID();
    const nativeId = 'artifact:' + file.sha256 + ':' + file.path;
    if (!insert.run(id, segment, nativeId, position++, text ?? file.name, record.updated_at ?? record.started_at).changes) continue;
    db.prepare(`INSERT INTO attachments (id, message_id, name, kind, status, note)
      VALUES (?, ?, ?, 'spar-file', 'present', ?)`).run(randomUUID(), id, file.name, JSON.stringify({ ...file, match_id: record.id }));
    if (bytes !== undefined) {
      saveBlob(db, id, file.sha256, Buffer.from(bytes, 'base64'));
    }
  }
}

module.exports = { saveBlob, fileArtifact, readMatchFile, saveArtifacts };
