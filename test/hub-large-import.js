'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { openHub } = require('../lib/hub/store');
const { importCanonical } = require('../lib/hub/import');
const { exportCanonical } = require('../lib/hub/owner');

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

  ok(`canonical import streams 300 MiB of base64, verifies its digest, and rolls back bad input (RSS growth ${peakKiB} KiB, ${textRun.peakKiB} KiB for redacted text)`);
};
