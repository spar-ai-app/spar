'use strict';

const { randomUUID } = require('node:crypto');

const maxPendingAliases = 100;

function words(value) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function saveAlias(db, name, otherName, proposedBy = null) {
  const names = [name, otherName].map(value => value.trim());
  const keys = names.map(value => words(value).join(' '));
  if (names.some(value => value.length > 256) || keys.some(key => !key) || keys[0] === keys[1]) {
    throw new Error('Enter two distinct names, each at most 256 characters.');
  }
  if (keys[0] > keys[1]) {
    keys.reverse();
    names.reverse();
  }
  const status = proposedBy === null ? 'verified' : 'pending';
  // One account can leave at most this many proposals waiting for the owner.
  if (proposedBy !== null && db.prepare("SELECT count(*) AS n FROM aliases WHERE status = 'pending' AND proposed_by = ?")
    .get(proposedBy).n >= maxPendingAliases) {
    throw new Error(`This account already has ${maxPendingAliases} alias proposals waiting. Ask the owner to review them with: spar alias list`);
  }
  const row = db.prepare(`
    INSERT INTO aliases (id, name, other_name, name_key, other_key, status, proposed_by)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(name_key, other_key) DO UPDATE SET
      status = 'verified'
      WHERE excluded.status = 'verified'
    RETURNING id, status
  `).get(randomUUID(), ...names, ...keys, status, proposedBy);
  // Proposals never disclose whether a link already exists or has been verified.
  return proposedBy === null ? row : { status: 'pending' };
}

function changeAlias(db, id, action) {
  const sql = action === 'verify'
    ? "UPDATE aliases SET status = 'verified' WHERE id = ? RETURNING id, status"
    : 'DELETE FROM aliases WHERE id = ? RETURNING id';
  const row = db.prepare(sql).get(id);
  if (!row) throw new Error('Unknown alias.');
  return row;
}

function aliasNames(db, key) {
  return db.prepare(`
    WITH RECURSIVE names(key) AS (
      VALUES (?)
      UNION SELECT a.other_key FROM names n JOIN aliases a ON a.name_key = n.key WHERE a.status = 'verified'
      UNION SELECT a.name_key FROM names n JOIN aliases a ON a.other_key = n.key WHERE a.status = 'verified'
    )
    SELECT key FROM names WHERE key <> ?
  `).all(key, key).map(row => row.key);
}

module.exports = { words, saveAlias, changeAlias, aliasNames, maxPendingAliases };
