'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const base = () => path.join(os.homedir(), '.spar');
const headDir = () => path.join(base(), 'audit-heads');
const genesis = '0'.repeat(64);
const sha = data => createHash('sha256').update(data).digest('hex');
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const nameOf = file => path.relative(base(), file).split(path.sep).join('/');

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

function read(file) {
  const info = stat(file);
  if (!info?.isFile() || info.nlink !== 1) throw new Error('Unsafe audit file.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try { return fs.readFileSync(fd); }
  finally { fs.closeSync(fd); }
}

const digest = /^[a-f0-9]{64}$/;
const count = value => Number.isSafeInteger(value) && value >= 0;

// Windows cannot open a directory to fsync it. NTFS journals the rename itself.
function syncDir(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

// A store must publish a complete, durable head atomically and enumerate even deleted logs.
// A head may carry pending: { seq, hash, size }, the record about to be appended at file size `size`.
const localHeads = {
  list() {
    return fs.readdirSync(headDir()).filter(n => n.endsWith('.json')).map(n => decodeURIComponent(n.slice(0, -5)));
  },
  get(file) {
    const target = path.join(headDir(), encodeURIComponent(file) + '.json');
    if (!stat(target)) return null;
    const head = JSON.parse(read(target));
    const { pending } = head;
    if (head.file !== file || !count(head.seq) || !count(head.bytes) || !digest.test(head.hash) ||
        (pending !== undefined && (!pending || pending.seq !== head.seq + 1 || !digest.test(pending.hash) || !count(pending.size)))) {
      throw new Error('Invalid audit head.');
    }
    return head;
  },
  put(head) {
    const dir = headDir();
    const target = path.join(dir, encodeURIComponent(head.file) + '.json');
    const temp = path.join(dir, randomUUID() + '.tmp');
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(head) + '\n');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(temp, target);
    } finally { fs.rmSync(temp, { force: true }); }
    syncDir(dir);
  }
};

function locked(work) {
  const dir = headDir();
  fs.mkdirSync(base(), { recursive: true, mode: 0o700 });
  if (!stat(base()).isDirectory()) throw new Error('Unsafe audit directory.');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!stat(dir).isDirectory()) throw new Error('Unsafe audit directory.');
  const { lockSync, unlock } = require('./anthropic-budget');
  const lock = lockSync({ dir, lock: path.join(dir, 'audit.lock'), windows: true }, 10000);
  try { return work(); }
  finally { unlock(lock); }
}

// A missing head must never turn previously chained records into trusted legacy bytes.
function seal(file, data, store) {
  if (/"(?:seq|prev)"\s*:/.test(data.toString())) throw new Error('Missing audit head.');
  const head = { file, seq: 0, bytes: data.length, hash: data.length ? sha(data) : genesis };
  store.put(head);
  return head;
}

// The head is saved with the pending record before its line is written. If the writer stopped before
// the final head, complete the pending record when exactly its line landed, or drop it when nothing did.
// Anything else at the tail stays broken.
function settle(head, store, data) {
  const { pending, ...rest } = head;
  if (!pending) return head;
  if (data.length === pending.size) {
    store.put(rest);
    return rest;
  }
  let offset = pending.size;
  if (offset > data.length) throw new Error('Audit file changed.');
  if (!head.seq && head.bytes && offset && data[offset - 1] !== 10 && data[offset++] !== 10) throw new Error('Audit file changed.');
  if (data.indexOf(10, offset) !== data.length - 1) throw new Error('Audit file changed.');
  const line = data.subarray(offset, data.length - 1);
  const row = JSON.parse(line);
  const hash = row.hash;
  delete row.hash;
  if (!line.equals(Buffer.from(JSON.stringify({ ...row, hash }))) || row.seq !== pending.seq || row.prev !== head.hash ||
      hash !== pending.hash || hash !== sha(canonical(row))) {
    throw new Error('Audit file changed.');
  }
  const done = { ...rest, seq: pending.seq, hash: pending.hash };
  store.put(done);
  return done;
}

function append(file, entry, fd, store = localHeads) {
  locked(() => {
    const name = nameOf(file);
    const info = stat(file);
    const opened = fs.fstatSync(fd);
    if (!info?.isFile() || info.nlink !== 1 || info.dev !== opened.dev || info.ino !== opened.ino) {
      throw new Error('Audit file changed.');
    }
    const saved = store.get(name);
    const head = saved ? (saved.pending ? settle(saved, store, read(file)) : saved) : seal(name, read(file), store);
    const record = JSON.parse(JSON.stringify({ ...entry, seq: head.seq + 1, prev: head.hash }));
    delete record.hash;
    record.hash = sha(canonical(record));
    // Keep linking to the saved head even if older lines were changed. Never bless a changed tail.
    const separator = !head.seq && head.bytes && read(file).at(-1) !== 10 ? '\n' : '';
    const line = separator + JSON.stringify(record) + '\n';
    store.put({ ...head, pending: { seq: record.seq, hash: record.hash, size: fs.fstatSync(fd).size } });
    if (fs.writeSync(fd, line) !== Buffer.byteLength(line)) throw new Error('Incomplete audit write.');
    fs.fsyncSync(fd);
    store.put({ ...head, seq: record.seq, hash: record.hash });
  });
}

function directories(dir) {
  if (!stat(dir)) return [];
  if (!stat(dir).isDirectory()) throw new Error('Unsafe audit directory.');
  return fs.readdirSync(dir, { withFileTypes: true }).filter(item => {
    if (item.isSymbolicLink()) throw new Error('Unsafe audit directory.');
    return item.isDirectory();
  }).map(item => path.join(dir, item.name));
}

function files(store) {
  const names = new Set(store.list());
  const add = file => { if (stat(file)) names.add(nameOf(file)); };
  const remote = path.join(base(), 'remote');
  if (stat(remote) && !stat(remote).isDirectory()) throw new Error('Unsafe audit directory.');
  add(path.join(remote, 'audit.jsonl'));
  add(path.join(base(), 'anthropic-spend.log'));
  for (const provider of directories(path.join(base(), 'api-keys'))) {
    for (const key of directories(provider)) add(path.join(key, 'spend.log'));
  }
  return names;
}

function verify(store = localHeads) {
  let file = 'audit-heads', seq = 1, records = 0, count = 0;
  const broken = () => ({ ok: false, message: 'Audit broken in ' + file.replace(/[^a-zA-Z0-9./_-]/g, '?') + ' at seq ' + seq });
  try {
    return locked(() => {
      for (file of files(store)) {
        seq = 1;
        if (!/^(remote\/audit\.jsonl|anthropic-spend\.log|api-keys\/[\w-]+\/[\w-]+\/spend\.log)$/.test(file)) return broken();
        const target = path.join(base(), file);
        const data = read(target);
        const saved = store.get(file);
        if (saved?.pending) seq = saved.pending.seq;
        const head = saved ? settle(saved, store, data) : seal(file, data, store);
        seq = 1;
        let offset = head.bytes;
        if (offset > data.length || (!head.seq && offset !== data.length)) return broken();
        let prev = offset ? sha(data.subarray(0, offset)) : genesis;
        if (offset && offset < data.length && data[offset - 1] !== 10 && data[offset++] !== 10) return broken();
        while (offset < data.length) {
          const end = data.indexOf(10, offset);
          if (end < 0 || seq > head.seq) return broken();
          const line = data.subarray(offset, end);
          const row = JSON.parse(line);
          if (!line.equals(Buffer.from(JSON.stringify(row))) || row.seq !== seq || row.prev !== prev) return broken();
          const hash = row.hash;
          delete row.hash;
          if (hash !== sha(canonical(row))) return broken();
          prev = hash;
          seq++;
          offset = end + 1;
        }
        if (seq !== head.seq + 1) return broken();
        if (prev !== head.hash) { seq = Math.max(1, head.seq); return broken(); }
        records += head.seq;
        count++;
      }
      return { ok: true, message: `Audit ok, ${count} files, ${records} records` };
    });
  } catch { return broken(); }
}

module.exports = { append, verify, headDir, localHeads };
