'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// A plain file, because Node 18 and 20 have no node:sqlite for the hub.
const location = home => path.join(home, '.spar', 'weekly-cap');
const valid = percent => Number.isInteger(percent) && percent >= 1 && percent <= 100;

function weeklyCap(home) {
  try {
    const text = fs.readFileSync(location(home), 'utf8').trim();
    const percent = /^\d{1,3}$/.test(text) ? Number(text) : 0;
    return valid(percent) ? percent : 80;
  } catch { return 80; }
}

function setWeeklyCap(home, percent) {
  if (!valid(percent)) throw new Error('Choose a weekly percentage from 1 to 100.');
  const file = location(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}`;
  try {
    fs.writeFileSync(temp, percent + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

module.exports = { weeklyCap, setWeeklyCap };
