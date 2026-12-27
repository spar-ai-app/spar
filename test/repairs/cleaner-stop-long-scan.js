'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub } = require('../../lib/hub/store.js');
const { initialize } = require('../../lib/hub/runs.js');
const { timings, setKeep, lastClean, startCleaner } = require('../../lib/hub/run-keep.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(ok, ms) {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await sleep(20);
  assert.ok(ok());
}
function open() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const db = openHub(dir);
  initialize(db);
  setKeep(db, 30);
  return { dir, db };
}

(async () => {
  const a = open();
  timings.first = 60000;
  let stop = startCleaner(() => a.db);
  let t0 = Date.now();
  await stop();
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(lastClean(a.db), null);

  timings.first = 1;
  stop = startCleaner(() => a.db);
  await waitFor(() => lastClean(a.db) && lastClean(a.db).done === true, 8000);
  t0 = Date.now();
  await stop();
  assert.equal(lastClean(a.db).done, true);
  assert.ok(Date.now() - t0 < 1000);
  a.db.close();

  const b = open();
  const marker = path.join(b.dir, 'hit');
  const preload = path.join(b.dir, 'p.js');
  fs.writeFileSync(preload, "'use strict';\nconst fs=require('node:fs');\nconst {DatabaseSync}=require('node:sqlite');\nconst orig=DatabaseSync.prototype.prepare;\nlet hit=false;\nDatabaseSync.prototype.prepare=function(sql){\n  if(!hit&&String(sql).includes('SELECT m.id FROM matches m')){\n    hit=true;fs.writeFileSync(process.env.LQ_MARKER,'1');\n    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);\n  }\n  return orig.call(this,sql);\n};\n");
  const prev = process.env.NODE_OPTIONS;
  process.env.LQ_MARKER = marker;
  process.env.NODE_OPTIONS = (prev ? prev + ' ' : '') + '--require ' + JSON.stringify(preload);
  try {
    stop = startCleaner(() => b.db);
    await waitFor(() => fs.existsSync(marker), 8000);
    t0 = Date.now();
    await stop();
    assert.ok(Date.now() - t0 < 5000);
  } finally {
    if (prev === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prev;
    b.db.close();
  }
})().catch(err => { console.error(err); process.exit(1); });
