'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-audit-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, '.spar', 'remote');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, 'audit.jsonl');
  const options = { cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH,
      FAKE_STATE: home, NO_COLOR: '1', HOME: home, USERPROFILE: home, SPAR_TEST_DISABLE_API_KEYCHAIN: '1' } };
  const run = (...args) => spawnSync(process.execPath, ['bin/spar.js', ...args], options);
  const verify = () => run('audit', 'verify');
  const write = (count, id = 0) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', `const store = require('./lib/remote/state').storage();
      for (let i = 0; i < ${count}; i++) store.audit({ event: 'call', id: ${id}, i });`], options);
    let error = '';
    child.stderr.on('data', data => { error += data; });
    child.on('error', reject);
    child.on('close', code => code ? reject(new Error(error)) : resolve());
  });
  return { file, write, verify, run, options };
}

const headsOf = file => path.join(path.dirname(path.dirname(file)), 'audit-heads');
const seqs = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq);

for (const [name, change, seq] of [
  ['edit', rows => { rows[1] = rows[1].replace('call', 'edit'); }, 2],
  ['delete', rows => rows.splice(1, 1), 2],
  ['swap', rows => { [rows[1], rows[2]] = [rows[2], rows[1]]; }, 2],
  ['truncate', rows => rows.pop(), 4]
]) test(name, async t => {
  const { file, write, verify } = fixture(t);
  await write(4);
  const rows = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  change(rows);
  fs.writeFileSync(file, rows.join('\n') + '\n');
  const result = verify();
  assert.match(result.stdout, new RegExp('audit.jsonl.*seq ' + seq));
  assert.equal(result.status, 1);
});

test('two processes share one chain', async t => {
  const { file, write, verify } = fixture(t);
  await Promise.all([write(20), write(20, 1)]);
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(new Set(rows.map(r => r.id + '/' + r.i)).size, 40);
  assert.deepEqual(rows.map(r => r.seq), Array.from({ length: 40 }, (_, i) => i + 1));
  const result = verify();
  assert.match(result.stdout, /ok.*40 records/i);
  assert.equal(result.status, 0);
  fs.unlinkSync(file);
  assert.equal(verify().status, 1);
});

test('seal an unterminated legacy log once', async t => {
  const { file, write, verify } = fixture(t);
  const old = '{"event":"café"}';
  fs.writeFileSync(file, old, { mode: 0o600 });
  await write(2);
  const data = fs.readFileSync(file, 'utf8');
  assert.equal(data.split('\n')[0], old);
  assert.equal(JSON.parse(data.split('\n')[1]).prev, createHash('sha256').update(old).digest('hex'));
  assert.equal(verify().status, 0);
  fs.writeFileSync(file, data.replace('café', 'cafe'));
  assert.equal(verify().status, 1);
});

test('missing head never reseals chained records', async t => {
  const { file, write, verify } = fixture(t);
  await write(1);
  const dir = path.join(path.dirname(file), '..', 'audit-heads');
  fs.rmSync(dir, { recursive: true });
  assert.equal(verify().status, 1);
  assert.equal(verify().status, 1);
});

test('verify seals legacy and per-key spend, doctor reports later damage', t => {
  const { file, verify, run } = fixture(t);
  const base = path.dirname(path.dirname(file));
  const key = path.join(base, 'api-keys', 'openrouter', 'removed-key', 'spend.log');
  fs.mkdirSync(path.dirname(key), { recursive: true });
  for (const log of [key, path.join(base, 'anthropic-spend.log')]) {
    fs.writeFileSync(log, '{"cost_usd":1}\n', { mode: 0o600 });
  }
  assert.match(verify().stdout, /ok, 2 files, 0 records/);
  fs.truncateSync(key);
  assert.match(verify().stdout, /removed-key\/spend.log.*seq 1/);
  const result = run('doctor');
  assert.match(result.stderr, /Audit broken.*removed-key\/spend.log.*seq 1/);
});

test('do not silently accept a separator appended to a sealed legacy log', t => {
  const { file, verify } = fixture(t);
  fs.writeFileSync(file, '{"event":"old"}', { mode: 0o600 });
  assert.equal(verify().status, 0);
  fs.appendFileSync(file, '\n');
  assert.equal(verify().status, 1);
});

test('per-key charges link to the canonical digest and match the saved head', t => {
  const { file, verify } = fixture(t);
  const base = path.dirname(path.dirname(file));
  const dir = path.join(base, 'api-keys', 'anthropic', 'fixture');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const child = spawnSync(process.execPath, ['-e', `
    const budget = require('./lib/anthropic-budget');
    const dir = process.argv[1];
    require('./lib/api-key-store').directory(dir, true);
    const paths = { dir, windows: true, provider: 'anthropic', label: 'fixture', keyId: 'fixture',
      file: dir + '/budget.json', lock: dir + '/budget.lock', log: dir + '/spend.log' };
    budget.configure(['--amount', '1', '--expires', '2099-01-01'], () => {}, paths);
    const send = () => async (until, report) => report({ cost: 20, input: 1, output: 1 });
    const charge = () => budget.charge('example', 100, send, paths);
    charge().then(charge).catch(error => { console.error(error); process.exitCode = 1; });
  `, dir], { cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, HOME: path.dirname(base), USERPROFILE: path.dirname(base) } });
  assert.equal(child.status, 0, child.stderr);
  const log = path.join(dir, 'spend.log');
  const [first, last] = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(first.prev, '0'.repeat(64));
  const { hash, ...body } = first;
  assert.equal(hash, createHash('sha256').update(JSON.stringify(body, Object.keys(body).sort())).digest('hex'));
  assert.equal(last.prev, hash);
  const heads = path.join(base, 'audit-heads');
  const saved = JSON.parse(fs.readFileSync(path.join(heads, fs.readdirSync(heads).find(n => n.endsWith('.json')))));
  assert.equal(saved.file, 'api-keys/anthropic/fixture/spend.log');
  assert.equal(saved.seq, 2);
  assert.equal(saved.hash, last.hash);
  assert.equal(verify().status, 0);
  fs.writeFileSync(log, JSON.stringify(first) + '\n');
  assert.match(verify().stdout, /spend.log.*seq 2/);
});

test('a crash between the line and the head write recovers from the pending record', async t => {
  const { file, write, verify, options } = fixture(t);
  await write(1);
  // The process dies right after the line is written, before the final head write.
  const crash = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const chain = require('./lib/audit-chain');
    const store = { ...chain.localHeads, put(head) { if (!head.pending) process.exit(9); chain.localHeads.put(head); } };
    chain.append(process.argv[1], { event: 'call', i: 1 }, fs.openSync(process.argv[1], 'a'), store);
  `, file], options);
  assert.equal(crash.status, 9, crash.stderr);
  assert.deepEqual(seqs(file), [1, 2]);
  const result = verify();
  assert.match(result.stdout, /ok.*2 records/i);
  assert.equal(result.status, 0);
  await write(1);
  assert.deepEqual(seqs(file), [1, 2, 3]);
  assert.equal(verify().status, 0);
});

test('a pending record whose line never landed is dropped, and a forged tail is not accepted', async t => {
  const { file, write, verify } = fixture(t);
  await write(1);
  const heads = headsOf(file);
  const name = path.join(heads, fs.readdirSync(heads).find(n => n.endsWith('.json')));
  const head = JSON.parse(fs.readFileSync(name, 'utf8'));
  const pending = { seq: 2, hash: 'a'.repeat(64), size: fs.statSync(file).size };
  fs.writeFileSync(name, JSON.stringify({ ...head, pending }) + '\n');
  assert.equal(verify().status, 0);
  await write(1);
  assert.deepEqual(seqs(file), [1, 2]);
  assert.equal(verify().status, 0);
  const saved = JSON.parse(fs.readFileSync(name, 'utf8'));
  assert.equal(saved.pending, undefined);
  fs.writeFileSync(name, JSON.stringify({ ...saved, pending: { seq: 3, hash: 'b'.repeat(64), size: fs.statSync(file).size } }) + '\n');
  fs.appendFileSync(file, '{"seq":3}\n');
  assert.match(verify().stdout, /audit.jsonl.*seq 3/);
  assert.equal(verify().status, 1);
});

test('head writes fsync the temp file and the head directory', t => {
  const { file, options } = fixture(t);
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const opened = new Map(), synced = [];
    const open = fs.openSync, fsync = fs.fsyncSync;
    fs.openSync = (target, ...rest) => { const fd = open(target, ...rest); opened.set(fd, String(target)); return fd; };
    fs.fsyncSync = fd => { synced.push(opened.get(fd)); return fsync(fd); };
    require('./lib/remote/state').storage().audit({ event: 'call' });
    console.log(JSON.stringify(synced));
  `], options);
  assert.equal(child.status, 0, child.stderr);
  const synced = JSON.parse(child.stdout);
  const heads = headsOf(file);
  assert.ok(synced.some(p => p && path.dirname(p) === heads && p.endsWith('.tmp')), JSON.stringify(synced));
  if (process.platform !== 'win32') assert.ok(synced.includes(heads), JSON.stringify(synced));
});

test('an audit failure after a settled paid charge keeps the reply and warns loudly', t => {
  const { file } = fixture(t);
  const base = path.dirname(path.dirname(file));
  const dir = path.join(base, 'api-keys', 'anthropic', 'fixture');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  // The head directory cannot be created, so every audit append throws.
  fs.writeFileSync(path.join(base, 'audit-heads'), 'not a directory');
  const child = spawnSync(process.execPath, ['-e', `
    const budget = require('./lib/anthropic-budget');
    const dir = process.argv[1];
    require('./lib/api-key-store').directory(dir, true);
    const paths = { dir, windows: true, provider: 'anthropic', label: 'fixture', keyId: 'fixture',
      file: dir + '/budget.json', lock: dir + '/budget.lock', log: dir + '/spend.log' };
    budget.configure(['--amount', '1', '--expires', '2099-01-01'], () => {}, paths);
    const send = () => async (until, report) => { report({ cost: 20, input: 1, output: 1 }); return 'settled reply'; };
    budget.charge('example', 100, send, paths).then(reply => console.log(reply), error => { console.error(error); process.exitCode = 1; });
  `, dir], { cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, HOME: path.dirname(base), USERPROFILE: path.dirname(base) } });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'settled reply');
  assert.match(child.stderr, /WARNING: fixture spend was charged to the budget but could not be written to the audit log/);
});
