'use strict';

// Profiles the first sync pass on a hub seeded like a real history import:
// many conversations, two segments each, messages, memory entries, and the
// import_keys rows a canonical import writes for every one of them.
//
//   node scripts/bench-sync-first-pass.js [conversations] [--profile]
//
// Prints wall time, CPU time and the longest write transaction for the
// sender's first pass (publishing the snapshot) and a receiver's first pass
// (applying it). With --profile it reruns itself under --cpu-prof and prints
// the functions with the most self time.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
const conversations = Number(args.find(arg => /^[0-9]+$/.test(arg)) ?? 2000);
if (!Number.isSafeInteger(conversations) || conversations <= 0) {
  throw new Error('Usage: node scripts/bench-sync-first-pass.js [conversations] [--profile]');
}
const sqliteFlags = process.execArgv.filter(arg => arg === '--experimental-sqlite');

function profiled() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-sync-profile-'));
  try {
    const result = spawnSync(process.execPath, [...sqliteFlags, '--cpu-prof', '--cpu-prof-dir', dir,
      __filename, String(conversations)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    process.stdout.write(result.stdout);
    if (result.status !== 0) throw new Error(result.stderr || 'Benchmark failed.');
    const file = fs.readdirSync(dir).find(name => name.endsWith('.cpuprofile'));
    const profile = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const byId = new Map(profile.nodes.map(node => [node.id, node]));
    const self = new Map();
    let total = 0;
    profile.samples.forEach((id, index) => {
      const delta = profile.timeDeltas[index] ?? 0;
      total += delta;
      const { functionName, url, lineNumber } = byId.get(id).callFrame;
      const key = `${functionName || '(anonymous)'} ${url ? path.relative(process.cwd(), url.replace(/^file:\/\//, '')) : ''}:${lineNumber + 1}`;
      self.set(key, (self.get(key) ?? 0) + delta);
    });
    const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 12);
    console.log('top self time (' + (total / 1e6).toFixed(1) + ' s sampled):');
    for (const [key, micros] of top) {
      console.log('  ' + (micros / 1e3).toFixed(0).padStart(7) + ' ms  ' + (100 * micros / total).toFixed(1).padStart(5) + '%  ' + key);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function bench() {
  const { openHub } = require('../lib/hub/store');
  const { importCanonical } = require('../lib/hub/import');
  const sync = require('../lib/hub/sync');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-sync-bench-'));
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) };
  try {
    const file = path.join(root, 'history.jsonl');
    const fd = fs.openSync(file, 'wx', 0o600);
    const date = '2026-11-01T00:00:00.000Z';
    try {
      const write = record => fs.writeSync(fd, JSON.stringify({ created_at: date, ...record }) + '\n');
      write({ type: 'account', id: 'account', provider: 'claude-code', label: 'Imported' });
      write({ type: 'project', id: 'project', name: 'Imported project' });
      for (let c = 0; c < conversations; c++) {
        write({ type: 'conversation', id: `c${c}`, project_id: 'project', title: `Imported conversation ${c}` });
        for (let s = 0; s < 2; s++) {
          write({ type: 'segment', id: `s${c}-${s}`, conversation_id: `c${c}`, provider_account_id: 'account',
            native_id: `native-${c}-${s}`, native_title: `Session ${c}.${s}` });
          for (let m = 0; m < 5; m++) {
            write({ type: 'message', id: `m${c}-${s}-${m}`, segment_id: `s${c}-${s}`, native_id: `n${c}-${s}-${m}`,
              position: m, role: m % 2 ? 'assistant' : 'user', content: `Imported message ${m} of ${c}.${s}: ` + 'words '.repeat(20) });
          }
        }
        if (c % 4 === 0) {
          write({ type: 'memory', id: `memory${c}`, scope: 'conversation', conversation_id: `c${c}`, project_id: 'project',
            kind: 'fact', status: 'verified', content: `A fact from conversation ${c}` });
        }
      }
    } finally { fs.closeSync(fd); }
    const shared = path.join(root, 'shared');
    fs.mkdirSync(shared);
    const sender = openHub(path.join(root, 'sender'));
    const receiver = openHub(path.join(root, 'receiver'));
    try {
      const imported = importCanonical(sender, file, null, true);
      if (imported.status !== 'completed') throw new Error('Import failed: ' + JSON.stringify(imported.problems));
      const count = table => sender.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
      console.log(`seeded: ${count('conversations')} conversations, ${count('conversation_segments')} segments, ` +
        `${count('messages')} messages, ${count('memory_entries')} memories, ${count('import_keys')} import_keys rows`);
      sync.init(sender, shared, { keystore });
      const measure = (label, db) => {
        let longest = 0;
        let transactions = 0;
        const cpu = process.cpuUsage();
        const start = performance.now();
        const state = sync.syncIfEnabled(db, keystore, { onTransaction: ms => { transactions++; longest = Math.max(longest, ms); } });
        const wall = performance.now() - start;
        const used = process.cpuUsage(cpu);
        console.log(`${label}: ${(wall / 1000).toFixed(2)} s wall, ${((used.user + used.system) / 1e6).toFixed(2)} s CPU, ` +
          `${transactions} write transactions, longest ${longest.toFixed(1)} ms${state.waiting ? ', waiting: ' + state.waiting : ''}`);
      };
      measure('sender first pass', sender);
      const settings = sync.config(sender);
      console.log(`published ${settings.seq} batches`);
      sync.configure(receiver, shared, { group: settings.group_id, key: keys.get(settings.device), keystore });
      measure('receiver first pass', receiver);
      const received = receiver.prepare('SELECT count(*) AS n FROM messages').get().n;
      if (received !== count('messages')) throw new Error(`Receiver has ${received} of ${count('messages')} messages.`);
    } finally {
      sender.close();
      receiver.close();
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

if (args.includes('--profile')) profiled();
else bench();
