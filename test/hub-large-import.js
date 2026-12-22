'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { openHub, addAccount } = require('../lib/hub/store');
const { importCanonical, importInboxCanonical } = require('../lib/hub/import');
const { exportCanonical } = require('../lib/hub/owner');
const { readRecords, redactWindowChars } = require('../lib/hub/import-payload');
const { redactor } = require('../lib/hub/redact');

if (require.main === module) {
  const db = openHub(process.argv[3]);
  try {
    const before = process.resourceUsage().maxRSS;
    const receipt = importCanonical(db, process.argv[2], null, true);
    console.log(JSON.stringify({ receipt, peakKiB: process.resourceUsage().maxRSS - before }));
  } finally { db.close(); }
}

module.exports = function testLargeImport(ok, dir, records) {
  const file = path.join(dir, 'large.jsonl');
  const home = path.join(dir, 'large-hub');
  const metadata = { type: 'attachment', id: 'large-file', message_id: 'mLarge', name: 'orchard.bin' };
  const block = Buffer.alloc(768 * 1024, 0xc1);
  const encoded = block.toString('base64');
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'w');
  let tailOffset;
  try {
    fs.writeFileSync(fd, records.map(row => JSON.stringify(row)).join('\n') + '\n');
    fs.writeFileSync(fd, JSON.stringify({ ...metadata, id: 'earlier-file', name: 'earlier.bin',
      content_base64: encoded.repeat(2) }) + '\n');
    fs.writeFileSync(fd, '{"content_base64":"');
    for (let i = 0; i < 300; i++) {
      block.writeUInt16LE(i, 1);
      fs.writeFileSync(fd, block.toString('base64'));
      hash.update(block);
    }
    tailOffset = fs.fstatSync(fd).size;
    fs.writeFileSync(fd, '",' + JSON.stringify(metadata).slice(1) + '\n');
  } finally { fs.closeSync(fd); }

  const load = (target, source = file) => {
    const child = spawnSync(process.execPath, [
      ...process.execArgv.filter(arg => arg === '--experimental-sqlite'), __filename, source, target
    ], { encoding: 'utf8', timeout: 120000 });
    assert.equal(child.status, 0, child.stderr || String(child.error));
    return JSON.parse(child.stdout);
  };
  const { receipt, peakKiB } = load(home);
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt.problems));
  assert.equal(receipt.counts.attachment, 2);
  assert(peakKiB < 150 * 1024, `RSS grew by ${peakKiB} KiB`);
  const expectedSha256 = hash.digest('hex');
  const verifyBlob = (db, id) => {
    const stored = createHash('sha256');
    let size = 0;
    for (const { content } of db.prepare('SELECT content FROM attachment_chunks WHERE attachment_id = ? ORDER BY position').iterate(id)) {
      stored.update(content);
      size += content.length;
    }
    assert.equal(size, 300 * block.length);
    assert.equal(stored.digest('hex'), expectedSha256);
  };
  const db = openHub(home);
  const exported = path.join(dir, 'large-export.jsonl');
  try {
    verifyBlob(db, metadata.id);
    assert(Object.values(load(home).receipt.counts).every(count => count === 0));
    exportCanonical(db, exported);
  } finally { db.close(); }
  const restored = openHub(path.join(dir, 'large-restored'));
  try {
    const result = importCanonical(restored, exported, null, true);
    assert.equal(result.status, 'completed', JSON.stringify(result.problems));
    const { id } = restored.prepare('SELECT id FROM attachments WHERE name = ?').get(metadata.name);
    verifyBlob(restored, id);
  } finally { restored.close(); }
  fs.unlinkSync(exported);

  const escaped = path.join(dir, 'escaped-payload.jsonl');
  fs.writeFileSync(escaped, records.map(row => JSON.stringify(row)).join('\n') + '\n' +
    String.raw`{"content_base64":"!","nested":{"content_base64":"ignored"},"content_\u0062ase64":"Y\u0051==",` +
    JSON.stringify(metadata).slice(1));
  const split = openHub(path.join(dir, 'split-attachment'));
  try {
    const result = importCanonical(split, escaped, null, true, { chunkSize: 1 });
    assert.equal(result.status, 'completed', JSON.stringify(result.problems));
    assert.deepEqual(Buffer.from(split.prepare('SELECT content FROM attachments').get().content), Buffer.from('a'));
  } finally { split.close(); }

  for (const [tail, message] of [['!",' + JSON.stringify(metadata).slice(1), 'Invalid attachment base64.'],
    ['",' + JSON.stringify(metadata).slice(1, -1), 'Invalid JSON.']]) {
    fs.truncateSync(file, tailOffset);
    fs.appendFileSync(file, tail);
    const failedHome = path.join(dir, message === 'Invalid JSON.' ? 'bad-json' : 'bad-base64');
    const result = load(failedHome).receipt;
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.problems, [{ line: records.length + 2, code: 'invalid_record', message }]);
    const failed = openHub(failedHome);
    try {
      for (const table of ['conversations', 'conversation_segments', 'messages', 'attachments', 'attachment_chunks']) {
        if (failed.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(table)) {
          assert.equal(failed.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
        }
      }
    } finally { failed.close(); }
  }
  // Text above one redaction window is redacted window by window and stored in full.
  const textFile = path.join(dir, 'large-text.jsonl');
  const secret = 'ghp_' + 'Q7wXk2mPz9'.repeat(4);
  const lineText = 'meadow lantern copper fiddles\n'; // 30 bytes, a multiple of three
  const textBlock = Buffer.from(lineText.repeat(64 * 1024)); // under 2 MiB
  const textMeta = { type: 'attachment', id: 'large-text', message_id: 'mLarge', name: 'meadow.txt' };
  const tfd = fs.openSync(textFile, 'w');
  let textSize = 0;
  try {
    fs.writeFileSync(tfd, records.map(row => JSON.stringify(row)).join('\n') + '\n{"content_base64":"');
    const secretLine = Buffer.from(`token ${secret}\n`.padEnd(63, ' '));
    for (let i = 0; i < 20; i++) {
      const piece = i === 0 || i === 5 || i === 19 ?Buffer.concat([secretLine, textBlock]) : textBlock;
      fs.writeFileSync(tfd, piece.toString('base64'));
      textSize += piece.length;
    }
    fs.writeFileSync(tfd, '",' + JSON.stringify(textMeta).slice(1) + '\n');
  } finally { fs.closeSync(tfd); }
  const textHome = path.join(dir, 'large-text-hub');
  const textRun = load(textHome, textFile);
  assert.equal(textRun.receipt.status, 'completed', JSON.stringify(textRun.receipt.problems));
  assert(textRun.peakKiB < 150 * 1024, `RSS grew by ${textRun.peakKiB} KiB`);
  const textDb = openHub(textHome);
  try {
    const parts = textDb.prepare('SELECT content FROM attachment_chunks WHERE attachment_id = ? ORDER BY position').all('large-text');
    const stored = Buffer.concat(parts.map(({ content }) => Buffer.from(content))).toString('utf8');
    assert(!stored.includes(secret));
    assert.equal(stored.split('[redacted]').length - 1, 3);
    assert.equal(stored.length, textSize - 3 * (secret.length - '[redacted]'.length));
  } finally { textDb.close(); }

  // A credential on one long line with no line break is redacted wherever it crosses a window edge,
  // and text without one is stored byte for byte.
  const edge = redactWindowChars;
  const fakeKey = 'sk-' + 'BlueLake7Supply'.repeat(2);
  assert.equal(redactor({ env: {} })(` ${fakeKey} `), ' [redacted] ');
  const filler = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
  const plain = 'meadow lantern copper fiddles ';
  const keyAt = (start, total) => filler(plain, start - 1) + ' ' + fakeKey + ' ' + filler(plain, total - start - fakeKey.length - 1);
  const edgeCases = [edge - fakeKey.length + 1, edge - (fakeKey.length >> 1), edge - 1, edge, edge + 1].map((start, i) => {
    const text = keyAt(start, edge + 4096);
    return { id: `edge-key-${i}`, text, expected: text.replace(fakeKey, '[redacted]') };
  });
  const unchanged = filler('meadow lantern caf\u00e9 \u{1F3BB} copper fiddles ', edge + 70000);
  edgeCases.push({ id: 'edge-plain', text: unchanged, expected: unchanged });
  const edgeFile = path.join(dir, 'edge-text.jsonl');
  fs.writeFileSync(edgeFile, records.map(row => JSON.stringify(row)).join('\n') + '\n');
  for (const { id, text } of edgeCases) {
    fs.appendFileSync(edgeFile, JSON.stringify({ ...textMeta, id, name: id + '.txt',
      content_base64: Buffer.from(text).toString('base64') }) + '\n');
  }
  const edgeDb = openHub(path.join(dir, 'edge-text-hub'));
  try {
    const result = importCanonical(edgeDb, edgeFile, null, true);
    assert.equal(result.status, 'completed', JSON.stringify(result.problems));
    const wrong = edgeCases.flatMap(({ id, expected }) => {
      const parts = edgeDb.prepare('SELECT content FROM attachment_chunks WHERE attachment_id = ? ORDER BY position').all(id);
      const stored = Buffer.concat(parts.map(({ content }) => Buffer.from(content)));
      return stored.equals(Buffer.from(expected)) ? []
        : [`${id}: ${stored.includes(fakeKey) ? 'the whole key was stored' : 'part of the key or text changed'}`];
    });
    assert.deepEqual(wrong, []);
  } finally { edgeDb.close(); }
  fs.unlinkSync(edgeFile);

  // The same at every offset around the edges of small windows, including cuts that step back.
  const redactSmall = redactor({ env: {} });
  const windowChars = 4096;
  const overlapChars = 512;
  const limit = windowChars - overlapChars;
  const step = overlapChars >> 4;
  const ceiling = 2 * windowChars + 48 * 1024;
  const scan = (bytes, inspect) => {
    const line = Buffer.from(JSON.stringify({ content_base64: bytes.toString('base64') }));
    let offset = 0;
    for (const { payload } of readRecords(() => {
      const chunk = line.subarray(offset, offset + 64 * 1024);
      offset += chunk.length;
      return chunk;
    })) return inspect(payload);
  };
  const storedBytes = (payload, redact = redactSmall) =>
    Buffer.concat([...payload.redactedChunks(redact, {}, windowChars, overlapChars)]);
  // Center a fake key at each stepped position and leave no newline to use instead.
  const denseKey = fakeKey.slice(0, step - 1);
  const denseKeys = (window, overlap) => {
    const stride = overlap >> 4;
    return ' '.repeat(window - 3 * overlap + stride - 15) +
      denseKey.padEnd(stride, ' ').repeat(2 * overlap / stride);
  };
  const keys = denseKeys(windowChars, overlapChars);
  const dense = keys.padEnd(ceiling, ' ');
  assert(scan(Buffer.from(dense), payload => storedBytes(payload))
    .equals(Buffer.from(dense.replaceAll(denseKey, '[redacted]'))), 'all fake keys must be redacted whole');

  // Put the surrogate pair exactly across the first preferred cut.
  const unicode = ' '.repeat(limit - 1) + '\u{1F3BB} café'.repeat(80 * 1024);
  const le = Buffer.from('\ufeff' + unicode, 'utf16le');
  for (const bytes of [Buffer.from(unicode), Buffer.from('\ufeff' + unicode), le, Buffer.from(le).swap16()]) {
    assert(scan(bytes, payload => storedBytes(payload)).equals(bytes), 'clean text must preserve its bytes');
  }

  const huge = Buffer.from(keys.padEnd(12 * 1024 * 1024, ' '));
  scan(huge, payload => {
    const chunks = payload.chunks.bind(payload);
    let read = 0;
    payload.chunks = function* () {
      for (const chunk of chunks()) {
        read += chunk.length;
        yield chunk;
      }
    };
    assert.throws(() => storedBytes(payload, text => {
      assert(text.length <= ceiling);
      return redactSmall(text);
    }), /no safe redaction boundary.*57344 UTF-16 code units/i);
    // ASCII makes each byte one pending code unit. At most one extra chunk can be read to refuse.
    assert(read > ceiling && read <= ceiling + 48 * 1024, `read ${read} bytes`);
  });

  for (let start = 3300; start < 4300; start++) {
    const text = keyAt(start, 9000);
    const line = Buffer.from(JSON.stringify({ content_base64: Buffer.from(text).toString('base64') }));
    let sent = false;
    for (const { payload } of readRecords(() => sent ? Buffer.alloc(0) : (sent = true, line))) {
      const stored = Buffer.concat([...payload.redactedChunks(redactSmall, {}, 4096, 512)]).toString('utf8');
      assert.equal(stored, text.replace(fakeKey, '[redacted]'), `key at ${start}`);
    }
  }

  // Use the production window and check that the terminal import rolls back the conversation.
  const refusedFile = path.join(dir, 'ambiguous-text.jsonl');
  const productionCeiling = 2 * redactWindowChars + 48 * 1024;
  const ambiguous = denseKeys(redactWindowChars, 64 * 1024).padEnd(productionCeiling + 1, ' ');
  fs.writeFileSync(refusedFile, [...records, { ...textMeta,
    content_base64: Buffer.from(ambiguous).toString('base64') }].map(row => JSON.stringify(row)).join('\n'));
  const refusedHome = path.join(dir, 'ambiguous-hub');
  openHub(refusedHome).close();
  const refused = spawnSync(process.execPath, [
    ...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
    path.join(__dirname, '../bin/spar.js'), 'history', 'import', refusedFile
  ], { env: { ...process.env, SPAR_HUB_DIR: refusedHome, NO_COLOR: '1' }, encoding: 'utf8', timeout: 30000 });
  assert.equal(refused.status, 1, refused.stderr || String(refused.error));
  const receiptAtCeiling = JSON.parse(refused.stdout);
  assert.equal(receiptAtCeiling.status, 'failed');
  assert.deepEqual(receiptAtCeiling.problems, [{ line: records.length + 1, code: 'invalid_record',
    message: `No safe redaction boundary for text attachment within ${productionCeiling} UTF-16 code units.` }]);
  const refusedDb = openHub(refusedHome);
  try {
    assert.equal(refusedDb.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
    assert.equal(refusedDb.prepare('SELECT count(*) AS n FROM attachments').get().n, 0);
  } finally { refusedDb.close(); }
  ok('an ambiguous history attachment exceeds the redaction ceiling and the terminal import rolls back');

  const inboxConversation = (id, content) => [
    { type: 'conversation', id, native_id: id, title: id },
    { type: 'segment', id: id + '-segment', conversation_id: id, native_id: id },
    { type: 'message', id: id + '-message', segment_id: id + '-segment', position: 0, role: 'user', content },
  ];
  const inboxAttachment = (conversationId, name, content) => ({
    ...textMeta, id: name, name, message_id: conversationId + '-message',
    content_base64: Buffer.from(content).toString('base64'),
  });
  const checkInbox = (name, rows, check) => {
    const source = path.join(dir, name + '.jsonl');
    fs.writeFileSync(source, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const inboxDb = openHub(path.join(dir, name));
    try {
      const accountId = addAccount(inboxDb, 'chatgpt', 'Orchard inbox');
      const inboxFd = fs.openSync(source, 'r');
      let result;
      try {
        inboxDb.exec('BEGIN IMMEDIATE');
        result = importInboxCanonical(inboxDb, inboxFd, { source, accountId, problems: [] });
        inboxDb.exec('COMMIT');
      } finally { fs.closeSync(inboxFd); }
      check(inboxDb, result);
    } finally { inboxDb.close(); }
  };
  const accepted = inboxConversation('Lantern orchard', `Orchard note ${denseKey}`);
  const cleanText = keyAt(128, edge + 4096);
  const cleanAttachment = inboxAttachment('Lantern orchard', 'orchard.txt', cleanText);
  checkInbox('clean-inbox', [...accepted, cleanAttachment], (inboxDb, result) => {
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.problems, []);
    const parts = inboxDb.prepare('SELECT content FROM attachment_chunks ORDER BY position').all();
    const stored = Buffer.concat(parts.map(({ content }) => Buffer.from(content)));
    assert(stored.equals(Buffer.from(cleanText.replace(fakeKey, '[redacted]'))),
      'inbox text must match the expected redacted bytes');
  });
  ok('a large inbox text attachment stores the expected redacted bytes');

  const refusedInboxRows = [
    ...accepted,
    ...inboxConversation('Copper meadow', 'Meadow note'),
    // Write chunks before the refusal so the savepoint must remove them.
    inboxAttachment('Copper meadow', 'earlier.txt', cleanText),
    inboxAttachment('Copper meadow', 'ambiguous.txt', ambiguous),
  ];
  checkInbox('ambiguous-inbox', refusedInboxRows, (inboxDb, result) => {
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.problems, [{ ...receiptAtCeiling.problems[0],
      line: refusedInboxRows.length, code: 'skipped_conversation' }]);
    assert.deepEqual(inboxDb.prepare('SELECT title FROM conversations').all().map(row => row.title), ['Lantern orchard']);
    assert.deepEqual(inboxDb.prepare('SELECT native_id FROM conversation_segments').all().map(row => row.native_id), ['Lantern orchard']);
    const messages = inboxDb.prepare('SELECT content FROM messages').all().map(row => row.content);
    assert.deepEqual(messages, ['Orchard note [redacted]']);
    assert.equal(inboxDb.prepare('SELECT count(*) AS n FROM attachments').get().n, 0);
    // The savepoint can roll back the creation of the chunk table too.
    if (inboxDb.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'attachment_chunks'").get()) {
      assert.equal(inboxDb.prepare('SELECT count(*) AS n FROM attachment_chunks').get().n, 0);
    }
  });
  ok('an ambiguous inbox attachment rolls back only its conversation, including previously written chunks');

  const hubDir = path.join(__dirname, '..', 'lib', 'hub');
  const importFiles = new Set(['cli.js', 'import.js', 'import-payload.js'].map(name => path.join(hubDir, name)));
  const importReference = /\b(?:importCanonical|importInboxCanonical|redactedChunks)\b|['"](?:[^'"]*\/)?import(?:-payload)?(?:\.js)?['"]/;
  for (const sourceDir of [hubDir, path.join(__dirname, '..', 'bin')]) {
    for (const name of fs.readdirSync(sourceDir).filter(name => name.endsWith('.js'))) {
      const source = path.join(sourceDir, name);
      if (importFiles.has(source)) continue;
      assert.doesNotMatch(fs.readFileSync(source, 'utf8'), importReference,
        `${source} references the canonical importer. Add a refusal test before allowing this caller.`);
    }
  }
  ok('connector and capture sources have no canonical importer references');

  ok('canonical import streams 300 MiB of base64, verifies its digest, and rolls back bad input', ` (RSS growth ${peakKiB} KiB, ${textRun.peakKiB} KiB for redacted text)`);
};
