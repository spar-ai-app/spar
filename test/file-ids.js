'use strict';

// Windows file IDs can be above 2^53. A stat without bigint rounds them, so two neighbouring files can look
// like one. These cases hand out such IDs on every system.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub } = require('../lib/hub/store');
const { importCanonical } = require('../lib/hub/import');

const ONE = 18014398509556548n, NEXT = ONE + 1n;

const real = file => {
  try { return path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)); }
  catch { return path.resolve(file); }
};

// ids: path -> [the ID by name, the ID of an open descriptor]. Bigint stats get it exactly, others rounded.
// An array of IDs by name is handed out one stat at a time, the last one from then on: a file swapped mid-way.
function withIds(ids, work) {
  const table = new Map([...ids].map(([file, both]) => [real(file), both]));
  const opened = new Map();
  const saved = { openSync: fs.openSync, statSync: fs.statSync, lstatSync: fs.lstatSync, fstatSync: fs.fstatSync };
  const set = (stat, id, options) => {
    if (stat && id !== undefined) Object.assign(stat, options?.bigint ? { dev: 7n, ino: id } : { dev: 7, ino: Number(id) });
    return stat;
  };
  fs.openSync = (file, ...rest) => {
    const fd = saved.openSync(file, ...rest);
    opened.set(fd, typeof file === 'string' ? table.get(real(file)) : undefined);
    return fd;
  };
  for (const name of ['statSync', 'lstatSync']) {
    fs[name] = (file, options) => {
      const byName = typeof file === 'string' ? table.get(real(file))?.[0] : undefined;
      const id = Array.isArray(byName) ? (byName.length > 1 ? byName.shift() : byName[0]) : byName;
      return set(saved[name](file, options), id, options);
    };
  }
  fs.fstatSync = (fd, options) => set(saved.fstatSync(fd, options), opened.get(fd)?.[1], options);
  try { return work(); }
  finally { Object.assign(fs, saved); }
}
const same = id => [id, id];

// Runs work with this home folder. A variable that was unset before is deleted, not set to "undefined".
function withHome(home, work) {
  const saved = ['HOME', 'USERPROFILE'].map(key => [key, process.env[key]]);
  for (const [key] of saved) process.env[key] = home;
  try { return work(); }
  finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

module.exports = function testFileIds(ok, dir) {
  assert.equal(Number(ONE), Number(NEXT), 'the two IDs round to one number');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(dir, 'file-ids-')));
  const failures = [];
  const check = (name, work) => {
    try { work(); ok(name); }
    catch (error) { failures.push(`${name}\n${error.stack}`); }
  };

  check('an import file whose ID is next to the hub database is imported, and the database itself is refused', () => {
    const db = openHub(path.join(root, 'hub'));
    try {
      const database = path.join(root, 'hub', 'spar.db'), source = path.join(root, 'history.jsonl');
      fs.writeFileSync(source, '');
      const result = withIds(new Map([[database, same(NEXT)], [source, same(ONE)]]), () => importCanonical(db, source));
      assert.ok(result.status);
      withIds(new Map([[database, same(NEXT)]]), () => assert.throws(() => importCanonical(db, database), /outside the hub database/));
    } finally { db.close(); }
  });

  check('a folder whose ID is next to another one does not hold its files', () => {
    const { inside } = require('../lib/run');
    const one = path.join(root, 'one'), next = path.join(root, 'next');
    fs.mkdirSync(one);
    fs.mkdirSync(next);
    withIds(new Map([[one, same(ONE)], [next, same(NEXT)]]), () => {
      assert.equal(inside(path.join(next, 'file'), one), false);
      assert.equal(inside(path.join(one, 'file'), one), true);
    });
  });

  check('a stop record swapped for a neighbouring file is unreadable, and the unchanged one is read', () => {
    const home = path.join(root, 'stop-home');
    fs.mkdirSync(path.join(home, '.spar'), { recursive: true });
    const file = path.join(home, '.spar', 'STOP');
    fs.writeFileSync(file, JSON.stringify({ when: '2026-12-01T00:00:00.000Z', reason: 'made up' }));
    withHome(home, () => {
      const { state } = require('../lib/stop');
      assert.equal(withIds(new Map([[file, same(ONE)]]), state).reason, 'made up');
      assert.equal(withIds(new Map([[file, [ONE, NEXT]]]), state).reason, 'stop record unavailable');
    });
  });

  check('an image or project file swapped for a neighbouring one is left out', () => {
    const { firstImage } = require('../lib/image');
    const { readMatchFile } = require('../lib/hub/artifacts');
    const scan = path.join(root, 'scan');
    fs.mkdirSync(scan);
    const image = path.join(scan, 'made-up.png'), note = path.join(scan, 'note.txt');
    // A 1 by 1 PNG, as far as firstImage looks: signature, IHDR, one IDAT and IEND.
    const chunk = (type, data) => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(data.length);
      head.write(type, 4);
      return Buffer.concat([head, data, Buffer.alloc(4)]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(1);
    header.writeUInt32BE(1, 4);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header), chunk('IDAT', Buffer.from([0])), chunk('IEND', Buffer.alloc(0))]);
    fs.writeFileSync(image, png);
    fs.writeFileSync(note, 'made up');
    assert.equal(withIds(new Map([[image, same(ONE)]]), () => firstImage(scan))?.file, image);
    assert.equal(withIds(new Map([[image, [ONE, NEXT]]]), () => firstImage(scan)), undefined);
    assert.equal(withIds(new Map([[note, same(ONE)]]), () => readMatchFile(scan, 'note.txt', true))?.name, 'note.txt');
    // The name leads to the neighbouring file by the time it is looked at again.
    assert.equal(withIds(new Map([[note, [NEXT, ONE]]]), () => readMatchFile(scan, 'note.txt', true)), null);
  });

  check('a remote audit file replaced by a neighbouring one is read from its start', () => {
    const home = path.join(root, 'remote-home');
    const folder = path.join(home, '.spar', 'remote');
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, 'audit.jsonl');
    const line = event => JSON.stringify({ event }) + '\n';
    fs.writeFileSync(file, line('first'), { mode: 0o600 });
    withHome(home, () => {
      const read = require('../lib/remote/state').storage().auditReader();
      assert.deepEqual(withIds(new Map([[file, same(ONE)]]), read), []);
      fs.writeFileSync(file, line('other') + line('third'));
      assert.deepEqual(withIds(new Map([[file, same(NEXT)]]), read).map(entry => entry.event), ['other', 'third']);
    });
  });

  // IDs far apart and exact as numbers: only the swap between two stats of one name is at work here.
  check('an image swapped between two stats of its name is left out', () => {
    const { firstImage } = require('../lib/image');
    const folder = path.join(root, 'swapped-image');
    fs.mkdirSync(folder);
    const image = path.join(folder, 'made-up.png');
    fs.copyFileSync(path.join(root, 'scan', 'made-up.png'), image);
    assert.equal(withIds(new Map([[image, [[1001n, 2002n], 2002n]]]), () => firstImage(folder)), undefined);
  });

  check('a project file swapped between two stats of its name is left out', () => {
    const { readMatchFile } = require('../lib/hub/artifacts');
    const note = path.join(root, 'swapped-note.txt');
    fs.writeFileSync(note, 'made up');
    assert.equal(withIds(new Map([[note, [[2002n, 1001n], 1001n]]]), () => readMatchFile(root, 'swapped-note.txt', true)), null);
  });

  check('a project file too large to keep is reported with a size that is a number', () => {
    const { readMatchFile } = require('../lib/hub/artifacts');
    fs.writeFileSync(path.join(root, 'large.bin'), Buffer.alloc(3 * 1024 * 1024));
    assert.equal(readMatchFile(root, 'large.bin', false).size, 3 * 1024 * 1024);
  });

  if (failures.length) throw new Error(`${failures.length} file ID case(s) failed:\n\n${failures.join('\n\n')}`);
};
