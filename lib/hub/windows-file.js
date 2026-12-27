'use strict';

const fs = require('node:fs');

// SQLite, replay and key removal can retire a file while icacls runs.
// Leave ENOENT to the caller. A missing key must still fail the read.
function checkWindowsFile(file, invalid) {
  const { privateWindowsAcl } = require('../players');
  const inspect = () => { for (let look = 1; ; look++) { try { return fs.lstatSync(file, { bigint: true }); } catch (error) { if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error; if (look === 3) throw new Error(invalid); } } };
  let before = inspect();
  for (let round = 1; ; round++) {
    if (before.nlink === 0n && round < 3) {
      before = inspect();
      continue;
    }
    if (!before.isFile() || before.nlink !== 1n) throw new Error(invalid);
    let refusal;
    try { privateWindowsAcl(file); }
    catch (error) {
      if (error.code !== 'SPAR_PRIVATE_ACL') throw error;
      refusal = error;
    }
    // Even a successful result can belong to a file that has since been replaced.
    const after = inspect();
    if (after.nlink === 0n) {
      if (round === 3) throw new Error(invalid);
      before = inspect();
      continue;
    }
    if (!after.isFile() || after.nlink !== 1n) throw new Error(invalid);
    if (before.dev === after.dev && before.ino === after.ino && before.birthtimeNs === after.birthtimeNs) {
      if (refusal) throw refusal;
      return;
    }
    if (round === 3) throw refusal || Object.assign(new Error(invalid), { code: 'SPAR_PRIVATE_ACL', aclReason: 'file replaced' });
    before = after;
  }
}

module.exports = { checkWindowsFile };
