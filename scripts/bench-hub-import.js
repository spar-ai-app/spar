'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub } = require('../lib/hub/store');
const { importCanonical } = require('../lib/hub/import');

const mb = Number(process.argv[2] ?? 300);
const targetBytes = Math.round(mb * 1024 * 1024);
if (!Number.isSafeInteger(targetBytes) || targetBytes <= 0) {
  throw new Error('Usage: node scripts/bench-hub-import.js [positive size in MB]');
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-hub-bench-'));
try {
  const file = path.join(dir, 'canonical.jsonl');
  const fd = fs.openSync(file, 'wx', 0o600);
  let bytes = 0;
  let records = 0;
  try {
    function write(record) {
      const line = JSON.stringify(record) + '\n';
      fs.writeFileSync(fd, line);
      bytes += Buffer.byteLength(line);
      records++;
    }
    write({ type: 'account', id: 'account', provider: 'synthetic', label: 'Benchmark' });
    write({ type: 'conversation', id: 'conversation', title: 'Benchmark' });
    write({ type: 'segment', id: 'segment', conversation_id: 'conversation', provider_account_id: 'account', native_id: 'native' });
    const content = 'Synthetic benchmark message. '.repeat(512);
    for (let position = 0; bytes < targetBytes; position++) {
      write({ type: 'message', id: `message-${position}`, segment_id: 'segment', position, role: 'user', content });
    }
  } finally {
    fs.closeSync(fd);
  }
  const db = openHub(dir);
  try {
    const start = process.hrtime.bigint();
    const result = importCanonical(db, file);
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    if (result.status !== 'completed' || Object.values(result.counts).reduce((a, b) => a + b, 0) !== records) {
      throw new Error(`Benchmark import did not load all records. ${JSON.stringify(result.problems)}`);
    }
    const peakRss = process.resourceUsage().maxRSS;
    console.log(`${records} records, ${(bytes / 1024 / 1024).toFixed(2)} MiB, ${seconds.toFixed(2)} seconds, peak RSS ${(peakRss / 1024).toFixed(2)} MiB (${peakRss} KiB)`);
  } finally {
    db.close();
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
