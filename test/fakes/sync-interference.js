'use strict';

const { join } = require('node:path');
const { sqlite } = require('../../lib/hub/store');
const data = require('../../lib/hub/sync-data');

require('../../lib/hub/sync-keystore').keystore = () => ({
  get: () => Buffer.from(process.env.SPAR_FIXTURE_SYNC_KEY, 'hex')
});

const prepare = data.prepareApply;
const attempted = new Set();
data.prepareApply = (...args) => {
  const plan = prepare(...args);
  const identity = args[1].map(change => change.identity).join(',');
  if (!attempted.has(identity)) {
    const writer = new (sqlite())(join(process.env.SPAR_HUB_DIR, 'spar.db'));
    try {
      writer.exec('PRAGMA wal_autocheckpoint = 0; INSERT INTO fixture_capture VALUES (1)');
    } finally { writer.close(); }
    attempted.add(identity);
  }
  return plan;
};
