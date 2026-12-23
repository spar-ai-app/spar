'use strict';

// One EXPLAIN QUERY PLAN row as text. Newer SQLite writes "SEARCH t EXISTS USING INDEX" for an
// EXISTS lookup. The word is dropped, so the plan checks read the same on every version.
module.exports = row => row.detail.replace(/^((?:SEARCH|SCAN) \S+) EXISTS\b/, '$1');
