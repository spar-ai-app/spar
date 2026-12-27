'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { whenFree } = require('./private-json');

// A plain file, because Node 18 and 20 have no node:sqlite for the hub.
const location = home => path.join(home, '.spar', 'weekly-cap');
const valid = percent => Number.isInteger(percent) && percent >= 1 && percent <= 100;

// Windows refuses a file for a moment while another process replaces it. Elsewhere a refusal stays.
const read = file => {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (process.platform !== 'win32' && error.code !== 'EBUSY') throw error;
    return whenFree(() => fs.readFileSync(file, 'utf8'));
  }
};

function weeklyCap(home) {
  try {
    const text = read(location(home)).trim();
    const percent = /^\d{1,3}$/.test(text) ? Number(text) : 0;
    return valid(percent) ? percent : 80;
  } catch (error) {
    // Only a missing file means 80. One that cannot be read may hold a lower cap.
    if (error.code !== 'ENOENT') throw Object.assign(error, { weeklyCap: true });
    try { fs.lstatSync(location(home)); } catch (lstatError) {
      if (lstatError.code !== 'ENOENT') throw Object.assign(lstatError, { weeklyCap: true });
      return 80;
    }
    throw Object.assign(error, { weeklyCap: true });
  }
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
