'use strict';

// Files that were in the folder before any player ran and that Git did not have, such as keys, notes and
// installed packages. A player can change the ignore rules, stage a file, or move or copy it. So the match
// notes these files at the start, and every commit is compared with that list, whatever the rules say then.
// It keeps files that were already there out of commits. It is no filter for private content.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gitWithoutFilters, gitError } = require('./run');

const windows = process.platform === 'win32';
const separator = Buffer.from('/');
// Every noted file stays out of a commit by its path, and when it is moved. Copies are found by content, as
// an extra with limits, because ordinary work often equals an ignored file: an empty __init__.py, a licence.
// Installed packages are never compared, and of what a build writes only files with private looking names.
const packages = /(^|\/)(node_modules|bower_components|__pycache__|\.?venv|site-packages|pods|\.next)\//i;
const built = /(^|\/)(dist|build|out|coverage|target|vendor|\.tox|\.nuxt|\.cache|\.gradle|\.turbo|\.parcel-cache|\.pytest_cache|\.mypy_cache)\//i;
const privateName = /(^|\/)(\.env([._-][^/]*)?|[^/]*\.env|\.(npmrc|netrc|pgpass|pypirc|git-credentials)|(credentials?|secrets?|tokens?|keystore)([._-][^/]*)?|(auth|service[-_]?account|client[-_]?secret)\.json|id_(rsa|ecdsa|ed25519)|[^/]*\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk))$/i;
const licence = /(^|\/)(licen[cs]e|copying|copyright|notice)([.-][^/]*)?$/i;
const stub = /(^|\/)(index\.[a-z]+|__init__\.pyi?)$/i; // often a single line
// Compared by content at most, private looking names first and then the smallest files.
const LIMITS = { files: 20000, bytes: 1n << 30n };
const SMALL = 64 * 1024;

const text = name => name.toString('utf8');
// One file on a Mac or a PC, however its name is written.
const fold = name => process.platform === 'darwin' || windows ? text(name).normalize('NFC').toLowerCase() : name.toString('latin1');
const fileOf = (top, name) => windows ? path.join(top, text(name)) : Buffer.concat([Buffer.from(top), separator, name]);
// Linux gives the number of a deleted file to the next new one at once. The time a file was made, which no program can
// set there, tells them apart. On a Mac a program can set that time, and numbers are not used again.
const place = stat => stat.dev + ':' + stat.ino + (process.platform === 'linux' ? ':' + stat.birthtimeNs : '');
const facts = stat => ({ place: place(stat), size: stat.size, time: stat.mtimeNs, file: stat.isFile() });
const look = (top, name) => { try { return fs.lstatSync(fileOf(top, name), { bigint: true }); } catch { return null; } };
const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const read = (top, name) => fs.readFileSync(fileOf(top, name), { flag: O_RDONLY | O_NOFOLLOW | O_NONBLOCK });
const digest = (algorithm, bytes) => createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const blank = bytes => /^\s*$/.test(bytes.toString('latin1'));
const oneLine = bytes => bytes.length <= 200 && !/\n./.test(bytes.toString('latin1').trim());

// The ID Git gives this content, and the one it gives the same text with LF line ends, which is how Git can
// store it. null when the file cannot be read or keeps changing while it is read.
async function identify(top, name, algorithm) {
  const piece = Buffer.allocUnsafe(1 << 20);
  for (let tries = 0; tries < 3; tries++) {
    let file;
    try {
      file = await fs.promises.open(fileOf(top, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      const before = await file.stat({ bigint: true });
      if (!before.isFile()) return null;
      const size = Number(before.size);
      const each = async use => {
        for (let at = 0, got; at <= size && (got = (await file.read(piece, 0, piece.length, at)).bytesRead) > 0; at += got) use(piece.subarray(0, got), at);
      };
      const raw = createHash(algorithm).update(`blob ${size}\0`);
      let total = 0, ends = 0, binary = false, last = 0, whitespace = true;
      await each((bytes, at) => {
        raw.update(bytes);
        if (whitespace && !blank(bytes)) whitespace = false;
        total += bytes.length;
        if (at === 0) binary = bytes.subarray(0, 8000).includes(0);
        if (binary) return;
        if (last === 13 && bytes[0] === 10) ends++;
        for (let i = bytes.indexOf('\r\n', 0, 'latin1'); i >= 0; i = bytes.indexOf('\r\n', i + 2, 'latin1')) ends++;
        last = bytes[bytes.length - 1];
      });
      let text = null;
      if (ends && !whitespace) {
        text = createHash(algorithm).update(`blob ${size - ends}\0`);
        let rest = '';
        await each(bytes => {
          const part = rest + bytes.toString('latin1');
          rest = part.endsWith('\r') ? '\r' : '';
          text.update(Buffer.from((rest ? part.slice(0, -1) : part).replace(/\r\n/g, '\n'), 'latin1'));
        });
        text.update(rest);
      }
      const after = await file.stat({ bigint: true });
      if (total === size && after.size === before.size && after.mtimeNs === before.mtimeNs) {
        return { whitespace, id: raw.digest('hex'), size: before.size, text: text && { id: text.digest('hex'), size: BigInt(size - ends) } };
      }
    } catch { return null; }
    finally { await file?.close().catch(() => {}); }
  }
  return null;
}

function pieces(buffer) {
  const parts = [];
  for (let i = 0, j; i < buffer.length; i = j + 1) {
    j = buffer.indexOf(0, i);
    if (j < 0) j = buffer.length;
    parts.push(buffer.subarray(i, j));
  }
  return parts;
}

// Never with a filter: a turn may just have set one up, and a plain git status can start it.
async function git(args, top, input) {
  const result = await gitWithoutFilters(args, top, input);
  if (result.code !== 0) throw unfinished(args[0], result.err);
  return result;
}

// brief leaves out what Git said, which can name files.
function unfinished(command, detail) {
  return Object.assign(gitError(`git ${command} failed, so the check for files that were yours did not finish`, detail), { unfinished: true });
}

// Everything in the folder except its own .git, nested repos included. Links are listed, not followed.
// An incomplete list protects nothing, so a folder that cannot be read refuses the match.
async function listFiles(top) {
  const files = [], folders = [Buffer.alloc(0)];
  let seen = 0;
  while (folders.length) {
    const folder = folders.pop();
    let entries;
    try { entries = fs.readdirSync(folder.length ? fileOf(top, folder) : top, { withFileTypes: true, encoding: 'buffer' }); }
    catch (error) {
      if (folder.length && ['ENOENT', 'ENOTDIR'].includes(error.code)) continue; // removed meanwhile
      const refusal = name => `spar could not list ${name} (${error.code}), so the match didn't start. ` +
        'It must know every file that is yours before a player runs. Make the folder readable or move it out of the project.';
      throw Object.assign(new Error(refusal(shown(folder) || 'the project folder')), { brief: refusal(folder.length ? '1 folder' : 'the project folder') });
    }
    for (const entry of entries) {
      if (!folder.length && entry.name.toString('latin1').toLowerCase() === '.git') continue;
      const name = folder.length ? Buffer.concat([folder, separator, entry.name]) : entry.name;
      if (++seen % 2000 === 0) await new Promise(resolve => setImmediate(resolve)); // lets a stop through
      if (entry.isDirectory()) { folders.push(name); continue; }
      let stat;
      try { stat = fs.lstatSync(fileOf(top, name), { bigint: true }); }
      catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error.code)) continue;
        const refusal = file => `spar could not look at ${file} (${error.code}), so the match didn't start. Make it readable or move it out of the project.`;
        throw Object.assign(new Error(refusal(shown(name))), { brief: refusal('1 file') });
      }
      files.push([name, facts(stat)]);
    }
  }
  return files;
}

// What the start commit does not have of that list. base: the commit the first player starts from.
async function protect(top, files, base) {
  const tracked = new Set(), committed = new Set();
  for (const entry of pieces((await git(['ls-tree', '-r', '-z', '--full-tree', base], top)).buf)) {
    const tab = entry.indexOf(9);
    committed.add(entry.subarray(0, tab).toString('latin1').split(' ')[2]);
    tracked.add(fold(entry.subarray(tab + 1)));
  }
  const algorithm = base.length === 64 ? 'sha256' : 'sha1';
  const record = { top, base, algorithm, names: new Map(), folders: new Set(), places: new Map(), blobs: new Map(), sizes: new Set(), unknown: new Map() };
  const shared = new Set(), compare = [];
  for (const [name, stat] of files) {
    const key = fold(name);
    if (tracked.has(key)) { shared.add(stat.place); continue; }
    record.names.set(key, name);
    for (let end = key.lastIndexOf('/'); end > 0; end = key.lastIndexOf('/', end - 1)) {
      const folder = key.slice(0, end);
      if (record.folders.has(folder)) break;
      record.folders.add(folder);
    }
    record.places.set(stat.place, name);
    const spelled = text(name), secret = privateName.test(spelled);
    if (stat.file && stat.size && !packages.test(spelled) && (secret || !(built.test(spelled) || licence.test(spelled)))) compare.push({ name, stat, secret });
  }
  compare.sort((a, b) => b.secret - a.secret || (a.stat.size < b.stat.size ? -1 : a.stat.size > b.stat.size ? 1 : Buffer.compare(a.name, b.name)));
  const often = new Set(), kept = new Set();
  let looked = 0, total = 0n;
  for (const { name, stat, secret } of compare) {
    if (looked >= LIMITS.files) { record.limited = true; break; }
    if (total + stat.size > LIMITS.bytes) { record.limited = true; continue; }
    total += stat.size;
    looked++;
    if (looked % 200 === 0) await new Promise(resolve => setImmediate(resolve));
    let found = null;
    if (stat.size > SMALL) found = await identify(top, name, algorithm);
    else {
      try {
        const bytes = read(top, name);
        if (blank(bytes) || (!secret && stub.test(text(name)) && oneLine(bytes))) continue;
        const lf = !bytes.includes(0) && bytes.includes('\r\n') && Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
        found = { id: digest(algorithm, bytes), size: BigInt(bytes.length), text: lf && { id: digest(algorithm, lf), size: BigInt(lf.length) } };
      } catch { /* cannot be read now; a player may change that */ }
    }
    if (!found) { record.unknown.set(stat.size, [...record.unknown.get(stat.size) ?? [], { name, stat }]); continue; }
    if (found.whitespace || committed.has(found.id) || (found.text && committed.has(found.text.id))) continue;
    for (const one of [found, found.text]) {
      if (!one) continue;
      if (secret) kept.add(one.id);
      else if (record.blobs.has(one.id)) { often.add(one.id); continue; }
      record.blobs.set(one.id, name);
      record.sizes.add(one.size);
    }
  }
  // What several of your files hold is common text, unless one of them looks private.
  for (const id of often) if (!kept.has(id)) record.blobs.delete(id);
  // A hard link to a file that Git has is that file.
  for (const key of shared) record.places.delete(key);
  return record;
}

// The noted file that a path in a commit comes from, or null. blob and size: the content that Git would
// commit. Without them the file in the folder is read. With them it is not: Git can hold something else.
async function originOf(record, name, blob, size) {
  const key = fold(name);
  if (record.names.has(key)) return record.names.get(key);
  for (let end = key.lastIndexOf('/'); end > 0; end = key.lastIndexOf('/', end - 1)) {
    const above = record.names.get(key.slice(0, end)); // one of your files became a folder
    if (above) return above;
  }
  if (record.folders.has(key)) return name; // a folder with your files became a file
  const stat = look(record.top, name);
  const moved = stat && record.places.get(place(stat));
  if (moved) return moved;
  if (!blob) {
    if (!stat?.isFile() || !(record.sizes.has(stat.size) || record.unknown.has(stat.size))) return null;
    size = stat.size;
    blob = (await identify(record.top, name, record.algorithm))?.id;
  }
  if (record.blobs.has(blob)) return record.blobs.get(blob);
  for (const { name: origin, stat: then } of record.unknown.get(size) ?? []) {
    // Not readable at the start. If it is gone or changed, a file of its exact size may be its copy.
    const now = look(record.top, origin);
    if (!now || now.size !== then.size || now.mtimeNs !== then.time) return origin;
    const found = await identify(record.top, origin, record.algorithm);
    if (!found || found.id === blob) return origin;
  }
  return null;
}

const shown = name => JSON.stringify(text(name)).slice(1, -1).replace(/[\x7f-\x9f\u202a-\u202e\u2028\u2029\u2066-\u2069]/g, '?');

// entries: [{ name, blob, size }] of what a commit would add or change. Throws when one of them comes from a
// noted file. brief goes into the saved history, which chat apps show: a count, no names.
// of.proposal: a diff that is not applied yet. of.commit, of.branch: a commit that a player made.
async function refuse(record, entries, of = {}) {
  const found = [];
  for (const { name, blob, size, newFile } of entries) {
    const from = await originOf(record, name, blob, size);
    // A new target exists only in the unchecked draft. Name the original file instead.
    if (from) found.push({ name: newFile ? from : name, from });
  }
  if (!found.length) return;
  record.refused = true;
  const many = found.length > 1;
  const what = `${many ? `${found.length} files that were` : '1 file that was'} in your folder, but not in Git, before the match`;
  let start, end;
  if (of.proposal) {
    start = `spar did not apply the proposed change: it would add ${what}`;
    end = 'Your files are as they were.';
  } else if (of.commit) {
    start = `spar stopped the match: a player made commit ${of.commit.slice(0, 12)}, which adds ${what}`;
    end = `Do not merge or push the branch ${of.branch}. Its history holds ${many ? 'these files' : 'this file'}, even if a later commit removes ${many ? 'them' : 'it'}. spar left your files and the branch as they are.`;
    record.warning = end;
  } else {
    // Only these leave the index. The files stay as they are, and so does everything else that is staged.
    const reset = await gitWithoutFilters(['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul', 'HEAD'], record.top,
      Buffer.concat(found.flatMap(({ name }) => [Buffer.from(':(top,literal)'), name, Buffer.from('\0')])));
    start = `spar committed nothing from this turn: it would add ${what}`;
    end = `spar left ${many ? 'them as they are' : 'it as it is'}${reset.code === 0 ? ' and unstaged' : `, but could not unstage ${many ? 'them' : 'it'}`}. A player changed an ignore rule, or staged, moved or copied ${many ? 'the files' : 'the file'}. ` +
      'Undo that, then commit the rest of the turn yourself.';
  }
  const list = found.slice(0, 10).map(({ name, from }) => shown(name) + (fold(name) === fold(from) ? '' : ` (from ${shown(from)})`));
  throw Object.assign(new Error(`${start}: ${list.join(', ')}${found.length > 10 ? ` (and ${found.length - 10} more)` : ''}. ${end}`),
    { protectedFiles: true, noRetry: true, brief: `${start}. The names are in the terminal of the computer that ran this match. ${end}` });
}

// Before git add, so that nothing of such a file reaches the index or Git's storage.
async function checkFolder(record) {
  const entries = [];
  for (const entry of pieces((await git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty'], record.top)).buf)) {
    const name = entry.subarray(3);
    // A deleted path adds nothing, and nested repos are never committed.
    if (name[name.length - 1] === 0x2f || [' D', 'D '].includes(entry.subarray(0, 2).toString('latin1'))) continue;
    if (look(record.top, name)?.isDirectory()) continue; // a submodule, which spar never commits
    entries.push({ name });
  }
  await refuse(record, entries);
}

// The tree that will be committed, compared with the commit the first player started from.
async function checkTree(record, tree, of) {
  const parts = pieces((await git(['diff-tree', '-r', '--raw', '-z', '--no-abbrev', '--no-renames', record.base, tree], record.top)).buf);
  const entries = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, mode, , blob] = parts[i].toString('latin1').split(' ');
    if (mode !== '000000' && mode !== '160000') entries.push({ name: parts[i + 1], blob });
  }
  if (record.unknown.size && entries.length) {
    const sizes = (await git(['cat-file', '--batch-check=%(objectsize)'], record.top, Buffer.from(entries.map(entry => entry.blob + '\n').join('')))).raw.split('\n');
    entries.forEach((entry, i) => {
      if (!/^\d+$/.test(sizes[i])) throw unfinished('cat-file', sizes[i]); // Git reports a missing object with exit code 0
      entry.size = BigInt(sizes[i]);
    });
  }
  await refuse(record, entries, of);
}

// Commits on the branch that spar did not make. Each one counts: a file that a later one removes stays in the history.
async function checkCommits(record, since, head, branch) {
  for (const commit of (await git(['rev-list', '--reverse', head, '^' + since], record.top)).out.split('\n').filter(Boolean)) {
    await checkTree(record, commit, { commit, branch });
  }
}

module.exports = { LIMITS, listFiles, protect, originOf, checkFolder, checkTree, checkCommits, refuse };
