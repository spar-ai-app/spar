'use strict';

const { gitWithoutFilters, gitError, terminalReason } = require('./run');

// A single star stays inside a component. A double star can consume zero
// or more whole components. Keep a set of positions to avoid backtracking.
function matches(pattern, file) {
  const names = file.split('/');
  let positions = new Set([0]);
  for (const part of pattern) {
    if (!positions.size) return false;
    if (part === '**') {
      const first = positions.values().next().value;
      for (let i = first; i <= names.length; i++) positions.add(i);
    } else {
      const next = new Set();
      for (const i of positions) if (i < names.length && component(part, names[i])) next.add(i + 1);
      positions = next;
    }
  }
  return positions.has(names.length);
}

function component(pattern, name) {
  const pieces = pattern.split('*');
  if (pieces.length === 1) return pattern === name;
  const start = pieces.shift(), end = pieces.pop();
  if (!name.startsWith(start) || !name.endsWith(end)) return false;
  let offset = start.length;
  for (const piece of pieces) {
    const at = name.indexOf(piece, offset);
    if (at < 0) return false;
    offset = at + piece.length;
  }
  return offset <= name.length - end.length;
}

function writeScope(value) {
  if (value === undefined) return null;
  const patterns = typeof value === 'string' && value.split(',').map(glob => glob.trim().split('/'));
  if (!patterns || /[\\\x00-\x1f\x7f]/.test(value) || patterns.some(parts =>
    /^[a-z]:/i.test(parts[0]) || parts.some(p => !p || p === '..' || p === '.'))) {
    throw new Error('--write-scope needs comma-separated repo-relative globs without absolute paths or ..');
  }
  return file => patterns.some(pattern => matches(pattern, file));
}

async function enforceScope(top, allowed) {
  if (!allowed) return;
  const run = async args => {
    const result = await gitWithoutFilters(args, top);
    if (result.code !== 0) throw gitError(`git ${args[0]} failed checking --write-scope`, result.err);
    return result;
  };
  // Disabling rename detection yields independent deletion and addition records.
  const status = await run(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty']);
  const outside = new Set(), untracked = [];
  let tracked = false;
  for (const entry of status.buf.toString('latin1').split('\0')) {
    if (!entry) continue;
    const bytes = Buffer.from(entry.slice(3), 'latin1'), name = bytes.toString();
    const valid = Buffer.from(name).equals(bytes);
    if (!valid || !allowed(name)) outside.add(name);
    if (!entry.startsWith('?? ')) tracked = true;
    else if (valid && !name.endsWith('/')) untracked.push(name);
  }
  if (!outside.size) return;
  const names = [...outside].sort();
  const shown = names.slice(0, 2).map(name => name.replace(/[\x00-\x1f\x7f]/g, '?')).join(', ');
  const message = `Writer changed files outside --write-scope: ${shown}` + (names.length > 2 ? ` (and ${names.length - 2} more)` : '');
  // The names and what Git said are for the terminal. The saved history gets the count.
  const brief = `Writer changed files outside --write-scope: ${names.length} file${names.length > 1 ? 's' : ''}`;
  try {
    // The dirty-start snapshot, if requested, is already in HEAD. Restore
    // ignore rules before removing untracked files. Never clean ignored data.
    if (tracked) await run(['restore', '--source=HEAD', '--staged', '--worktree', '--', '.']);
    // Use literal pathspecs. A filename can itself contain Git glob syntax.
    for (const file of untracked) await run(['clean', '-f', '--', ':(literal)' + file]);
    if ((await run(['status', '--porcelain', '--ignore-submodules=dirty', '--untracked-files=all'])).out) {
      throw new Error('Uncommitted files remain. Check git status.');
    }
  } catch (error) {
    const failed = '. Rollback failed: ';
    throw Object.assign(new Error(message + failed + terminalReason(error)), { brief: brief + failed + (error.brief ?? error.message) });
  }
  throw Object.assign(new Error(message), { brief });
}

module.exports = { writeScope, enforceScope };
