'use strict';
// Preload: SQLite answers like a Node built without FTS5, as 22.13.0 did on Windows.
const { DatabaseSync } = require('node:sqlite');
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  if (/\bUSING\s+fts5\b/i.test(sql)) {
    throw Object.assign(new Error('no such module: fts5'), { code: 'ERR_SQLITE_ERROR', errcode: 1 });
  }
  return exec.call(this, sql);
};
