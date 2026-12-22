'use strict';

const path = require('node:path');
const { openHub, openHubReadOnly, transaction } = require('./store');

const prefix = 'weekly-cap:';
const valid = percent => Number.isInteger(percent) && percent >= 1 && percent <= 100;

function weeklyCap(home) {
  try {
    const db = openHubReadOnly(process.env.SPAR_HUB_DIR || path.join(home, '.spar', 'hub'));
    try {
      const row = db.prepare('SELECT key FROM connector_run_settings WHERE key GLOB ?').get(prefix + '*');
      const percent = Number(row?.key.slice(prefix.length));
      return valid(percent) ? percent : 80;
    } finally { db.close(); }
  } catch { return 80; }
}

function setWeeklyCap(percent) {
  if (!valid(percent)) throw new Error('Choose a weekly percentage from 1 to 100.');
  const db = openHub();
  try {
    require('./runs').initialize(db);
    transaction(db, () => {
      db.prepare('DELETE FROM connector_run_settings WHERE key GLOB ?').run(prefix + '*');
      db.prepare('INSERT INTO connector_run_settings VALUES (?)').run(prefix + percent);
    });
  } finally { db.close(); }
}

module.exports = { weeklyCap, setWeeklyCap };
