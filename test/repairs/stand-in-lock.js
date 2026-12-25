'use strict';
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const counter = path.join(__dirname, '..', 'fakes', 'counter.js');
(async () => {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stand-in-lock-'));
    try {
      const file = path.join(dir, 'count');
      const runs = Array.from({ length: 12 }, () => new Promise((resolve, reject) => {
        const p = spawn(process.execPath, ['-e', 'const c=require(process.argv[1]);const o=[];for(let i=0;i<20;i++)o.push(c.next(process.argv[2]));console.log(o.join(","))', counter, file]);
        let out = ''; let err = '';
        p.stdout.on('data', d => { out += d; });
        p.stderr.on('data', d => { err += d; });
        p.on('error', reject);
        p.on('close', code => resolve({ code, out, err }));
      }));
      const results = await Promise.all(runs);
      for (const r of results) assert.equal(r.code, 0, r.err);
      const nums = results.flatMap(r => r.out.trim().split(',').map(Number)).sort((a, b) => a - b);
      assert.deepEqual(nums, Array.from({ length: 240 }, (_, i) => i + 1));
      assert.equal(fs.readFileSync(file, 'utf8'), '240');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'stand-in-lock-'));
    try {
      fs.mkdirSync(path.join(dir2, 'count.1'));
      fs.mkdirSync(path.join(dir2, 'count.lock'));
      const env = { ...process.env, HOME: dir2, USERPROFILE: dir2, FAKE_STATE: dir2 };
      for (const key of Object.keys(env)) if (key.startsWith('FAKE_') && key !== 'FAKE_STATE') delete env[key];
      const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'fakes', 'fake.js'), 'claude', '-p'], { input: 'q', encoding: 'utf8', timeout: 20000, env });
      assert.equal(result.error, undefined);
      assert.ok(!result.stderr.includes('launch counter is locked'), result.stderr);
      assert.equal(fs.readFileSync(path.join(dir2, 'count'), 'utf8'), '2');
    } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
    console.log('ok');
  } catch (e) { console.error(e); process.exit(1); }
})();
