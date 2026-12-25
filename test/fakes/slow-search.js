'use strict';

// Preload for tests of searches that run apart. With SPAR_TEST_GATE set, the first full-text
// statement in a search child blocks inside one SQLite step until the gate file exists, and the
// child's process ID is written beside the gate. In a server or CLI process it loads this same file
// into the child and applies SPAR_TEST_SEARCH_MS.
require('./in-copy');
const fs = require('node:fs');
const gate = process.env.SPAR_TEST_GATE;

if (gate && /search-process\.js$/.test(process.argv[1] ?? '')) {
  const { DatabaseSync } = require('node:sqlite');
  const prepare = DatabaseSync.prototype.prepare;
  let held = false;
  DatabaseSync.prototype.prepare = function (sql) {
    if (!held && /_fts MATCH/.test(sql)) {
      held = true;
      fs.writeFileSync(gate + '.pid', String(process.pid));
      this.function('spar_test_closed', () => fs.existsSync(gate) ? 0 : 1);
      prepare.call(this, `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE spar_test_closed())
        SELECT count(*) FROM c`).get();
    }
    return prepare.call(this, sql);
  };
} else if (gate) {
  const { settings } = require('../../lib/hub/search-process');
  settings.execArgv = ['--require', __filename];
  if (process.env.SPAR_TEST_SEARCH_MS) settings.ms = Number(process.env.SPAR_TEST_SEARCH_MS);
}
