'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const inlineBytes = 1024 * 1024;
// Multiple of six for UTF-16 alignment and base64 export without intermediate padding.
const storageChunkBytes = 48 * 1024;
// Text above this many characters is redacted one window at a time. The whole-string redactor
// needs many times its input in memory, so the window stays small.
const redactWindowChars = 4 * 1024 * 1024;
// A window is cut only where no credential match of up to this many characters crosses the cut.
// The longest bounded redaction patterns read 16 KiB of value after a short name.
const redactOverlapChars = 64 * 1024;

class Payload {
  constructor() {
    this.parts = [];
    this.size = 0;
    this.tail = '';
    this.hash = createHash('sha256');
  }

  append(text) {
    if (this.error || !text.length) return;
    if (this.padded || /[^A-Za-z0-9+/=]/.test(text)) {
      this.error = true;
      return;
    }
    const joined = this.tail + text;
    const end = joined.length - joined.length % 4;
    this.tail = joined.slice(end);
    if (!end) return;
    const encoded = joined.slice(0, end);
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded || (encoded.endsWith('=') && this.tail)) {
      this.error = true;
      return;
    }
    this.padded = encoded.endsWith('=');
    this.hash.update(bytes);
    this.size += bytes.length;
    if (this.fd === undefined && this.size > inlineBytes) {
      this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-import-'));
      this.fd = fs.openSync(path.join(this.dir, 'payload'), 'wx+', 0o600);
      // On POSIX the open descriptor can keep the bytes alive without leaving a named file.
      if (process.platform !== 'win32') {
        fs.rmSync(this.dir, { recursive: true, force: true });
        this.dir = undefined;
      }
      for (const part of this.parts) fs.writeFileSync(this.fd, part);
      this.parts = [];
    }
    if (this.fd === undefined) this.parts.push(bytes);
    else fs.writeFileSync(this.fd, bytes);
  }

  finish() {
    this.error ||= !!this.tail;
    this.sha256 = this.hash.digest('hex');
  }

  *chunks() {
    if (this.fd === undefined) {
      yield* this.parts;
      return;
    }
    const chunk = Buffer.allocUnsafe(storageChunkBytes);
    for (let offset = 0; offset < this.size;) {
      const length = Math.min(chunk.length, this.size - offset);
      let read = 0;
      while (read < length) {
        const count = fs.readSync(this.fd, chunk, read, length - read, offset + read);
        if (!count) throw new Error('Could not read staged attachment.');
        read += count;
      }
      offset += length;
      yield chunk.subarray(0, length);
    }
  }

  buffer() {
    if (this.fd === undefined) return Buffer.concat(this.parts, this.size);
    const full = Buffer.allocUnsafe(this.size);
    let offset = 0;
    for (const chunk of this.chunks()) offset += chunk.copy(full, offset);
    return full;
  }

  isText() {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let utf16;
    for (const chunk of this.chunks()) {
      if (utf16 === undefined) {
        const bom = chunk.readUInt16BE(0);
        utf16 = bom === 0xfffe || bom === 0xfeff;
        if (utf16 && this.size % 2) return false;
      }
      if (utf16) {
        // Buffer's UTF-16 decoder round-trips unpaired surrogates too.
        for (let i = 0; i < chunk.length; i += 2) {
          if (chunk[i] === 0 && chunk[i + 1] === 0) return false;
        }
      } else {
        try {
          if (decoder.decode(chunk, { stream: true }).includes('\0')) return false;
        } catch { return false; }
      }
    }
    try {
      decoder.decode();
      return true;
    } catch { return false; }
  }

  // Redact staged text in windows that end at a line break where one exists, so memory stays bounded.
  // Text up to one window is redacted as a single string, exactly like redactBytes. Sets result.changed.
  *redactedChunks(redact, result, windowChars = redactWindowChars, overlapChars = redactOverlapChars) {
    let bigEndian = false;
    let utf16 = false;
    let decoder;
    let pending = '';
    let needsWholeRedaction = false;
    // Allow one extra window for an ambiguous boundary, plus one decoded storage chunk.
    const ceiling = 2 * windowChars + storageChunkBytes;
    let carry = Buffer.alloc(0);
    function* emit(text, last) {
      const redacted = redact(text);
      if (redacted !== text) result.changed = true;
      let bytes = Buffer.from(redacted, utf16 ? 'utf16le' : 'utf8');
      if (bigEndian) bytes.swap16();
      if (carry.length) bytes = Buffer.concat([carry, bytes]);
      let offset = 0;
      for (; bytes.length - offset >= storageChunkBytes; offset += storageChunkBytes) {
        yield bytes.subarray(offset, offset + storageChunkBytes);
      }
      carry = Buffer.from(bytes.subarray(offset));
      if (last && carry.length) yield carry;
    }
    let first = true;
    for (let chunk of this.chunks()) {
      if (first) {
        first = false;
        bigEndian = chunk[0] === 0xfe && chunk[1] === 0xff;
        utf16 = bigEndian || (chunk[0] === 0xff && chunk[1] === 0xfe);
        if (utf16) {
          carry = Buffer.from(chunk.subarray(0, 2));
          chunk = chunk.subarray(2);
        } else {
          decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        }
      }
      const decoded = utf16 ? (bigEndian ? Buffer.from(chunk).swap16() : chunk).toString('utf16le')
        : decoder.decode(chunk, { stream: true });
      if (pending.length + decoded.length > ceiling) {
        throw new Error(`No safe redaction boundary for text attachment within ${ceiling} UTF-16 code units.`);
      }
      pending += decoded;
      while (!needsWholeRedaction && pending.length >= windowChars) {
        // Text past the cut stays pending, so a credential that crosses the edge is redacted whole.
        // The text on both sides of a cut is redacted together and apart: a cut is used only where
        // both give the same result, so no match crosses it.
        const limit = windowChars - overlapChars;
        const safe = at => {
          const from = Math.max(0, at - overlapChars);
          const around = pending.slice(from, at + overlapChars);
          return redact(around) === redact(around.slice(0, at - from)) + redact(around.slice(at - from));
        };
        let cut = pending.lastIndexOf('\n', limit - 1) + 1;
        if (!cut || !safe(cut)) {
          const step = Math.max(1, overlapChars >> 4);
          cut = 0;
          for (let at = limit; at > 0 && at > limit - 2 * overlapChars; at -= step) {
            const code = pending.charCodeAt(at - 1);
            const end = code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
            if (end > 0 && safe(end)) {
              cut = end;
              break;
            }
          }
          if (!cut) {
            // Redact the remaining text together at EOF or refuse the attachment at the ceiling.
            needsWholeRedaction = true;
            break;
          }
        }
        yield* emit(pending.slice(0, cut), false);
        pending = pending.slice(cut);
      }
    }
    if (decoder) pending += decoder.decode();
    yield* emit(pending, true);
  }

  close() {
    try {
      if (this.fd !== undefined) fs.closeSync(this.fd);
    } finally {
      this.fd = undefined;
      if (this.dir) fs.rmSync(this.dir, { recursive: true, force: true });
      this.dir = undefined;
    }
  }
}

// Extract only string values of the top-level content_base64 key. JSON.parse still checks
// the complete surrounding structure, and escape sequences inside payloads are checked here.
class RecordLine {
  constructor(skipPayload) {
    this.skipPayload = skipPayload;
    this.fragments = [];
    this.depth = 0;
  }

  append(bytes) {
    // Latin-1 keeps a one-to-one mapping between indices and the original UTF-8 bytes.
    const text = bytes.toString('latin1');
    const special = /["\\\x00-\x1f]/g;
    let copyFrom = this.inPayload ? null : 0;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (this.inPayload) {
        if (this.escape) {
          this.escape += char;
          const complete = this.escape[1] === 'u' ? this.escape.length === 6 : this.escape.length === 2;
          if (complete) {
            const decoded = JSON.parse('"' + this.escape + '"');
            this.payload?.append(decoded);
            this.escape = '';
          }
        } else if (char === '"') {
          this.payload?.finish();
          this.inPayload = false;
          copyFrom = i;
        } else if (char === '\\') {
          this.escape = '\\';
        } else {
          special.lastIndex = i;
          const end = special.exec(text)?.index ?? text.length;
          if (end === i) throw new SyntaxError('Invalid JSON string.');
          this.payload?.append(text.slice(i, end));
          i = end - 1;
        }
        continue;
      }
      if (this.inString) {
        if (text.charCodeAt(i) < 32) throw new SyntaxError('Invalid JSON string.');
        if (this.token !== null) this.token += char;
        if (this.escaped) this.escaped = false;
        else if (char === '\\') this.escaped = true;
        else if (char === '"') {
          this.inString = false;
          this.key = this.token;
        }
        continue;
      }
      if (char === ' ' || char === '\t' || char === '\r') continue;
      if (char === '\0') throw new SyntaxError('Invalid JSON character.');
      const isKey = this.expectKey;
      this.expectKey = false;
      if (this.expectPayload) {
        this.expectPayload = false;
        if (char === '"') {
          this.fragments.push(Buffer.from(bytes.subarray(copyFrom, i + 1)));
          copyFrom = null;
          this.inPayload = true;
          if (!this.skipPayload) this.payload = new Payload();
          continue;
        }
      }
      if (char === '"') {
        this.inString = true;
        this.token = isKey ? '"' : null;
      } else if (char === ':' && this.key && JSON.parse(Buffer.from(this.key, 'latin1').toString('utf8')) === 'content_base64') {
        this.payload?.close();
        this.payload = undefined;
        this.expectPayload = true;
      } else if (char === '[' || char === '{') {
        this.depth++;
        this.expectKey = this.depth === 1 && char === '{';
      } else if (char === ',' && this.depth === 1) {
        this.expectKey = true;
      } else if (char === ']' || char === '}') {
        this.depth--;
      }
      this.key = null;
    }
    if (copyFrom !== null && copyFrom < bytes.length) {
      this.fragments.push(Buffer.from(bytes.subarray(copyFrom)));
    }
  }

  parse() {
    if (this.inPayload) throw new SyntaxError('Unterminated JSON string.');
    const text = Buffer.concat(this.fragments).toString('utf8');
    return text.trim() ? JSON.parse(text) : undefined;
  }

  close() {
    this.payload?.close();
  }
}

function* readRecords(readChunk, offset = 0, skipPayload = false) {
  let line = new RecordLine(skipPayload);
  let length = 0;
  try {
    for (let chunk = readChunk(); chunk.length; chunk = readChunk()) {
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        line.append(chunk.subarray(start, end));
        offset += length + end - start + 1;
        yield { record: line.parse(), payload: line.payload, nextOffset: offset };
        line.close();
        line = new RecordLine(skipPayload);
        length = 0;
        start = end + 1;
      }
      line.append(chunk.subarray(start));
      length += chunk.length - start;
    }
    if (length) yield { record: line.parse(), payload: line.payload, nextOffset: offset + length };
  } finally {
    line.close();
  }
}

function saveChunks(db, attachmentId, chunks) {
  db.exec(`CREATE TABLE IF NOT EXISTS attachment_chunks (
    attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, content BLOB NOT NULL,
    PRIMARY KEY (attachment_id, position)
  ) WITHOUT ROWID`);
  const insert = db.prepare('INSERT INTO attachment_chunks VALUES (?, ?, ?)');
  let position = 0;
  for (const chunk of chunks) insert.run(attachmentId, position++, chunk);
}

module.exports = { readRecords, saveChunks, redactWindowChars };
