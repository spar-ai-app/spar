'use strict';

require('./remote-reads.cjs')(async ({ setupFiles, duringWrites, success }) => {
  const { cases, file } = setupFiles();
  const other = new (require('node:sqlite').DatabaseSync)(file);
  try {
    const during = duringWrites(other, cases);
    for (const name of [...Object.keys(cases), 'search_history']) success(await during(name));
  } finally { other.close(); }
});
