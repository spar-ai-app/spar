'use strict';

const key = Buffer.alloc(32, 17);
require('../../lib/hub/sync-keystore').keystore = () => ({ get: () => key });
const data = require('../../lib/hub/sync-data');
const prepare = data.prepareApply;
data.prepareApply = (...args) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, process.env.SPAR_FIXTURE_SYNC_STALL ? 30000 : 125);
  return prepare(...args);
};

const placeholder = process.env.SPAR_FIXTURE_SYNC_PLACEHOLDER;
if (placeholder) {
  const fs = require('node:fs');
  const { downloadWait } = require('../../lib/hub/sync-download');
  const open = fs.openSync;
  fs.openSync = (file, ...args) => {
    if (file === placeholder) throw downloadWait('EDEADLK');
    return open(file, ...args);
  };
}
