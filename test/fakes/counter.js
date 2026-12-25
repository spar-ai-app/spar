'use strict';
const fs = require('node:fs');
// A folder can be made only once, so its maker owns that number.
// A copy killed at any point leaves a used number, never a lock.
function next(file) {
  let n = 0;
  try {
    const v = parseInt(fs.readFileSync(file, 'utf8'), 10);
    if (Number.isFinite(v)) n = v;
  } catch { /* Missing, or being swapped just now: start at 0, used numbers are skipped. */ }
  n++;
  for (;;) {
    try {
      fs.mkdirSync(file + '.' + n);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      n++;
    }
  }
  let top = n;
  do {
    while (fs.existsSync(file + '.' + (top + 1))) top++;
    // Swapped in whole: two copies that write at once would mix their digits.
    const tmpFile = file + '.' + process.pid + '.new';
    fs.writeFileSync(tmpFile, String(top));
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmpFile, file); break; } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 1000) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
  } while (fs.existsSync(file + '.' + (top + 1)));
  return n;
}
module.exports = { next };
