'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { now, sqlite, transaction } = require('./store');
const { logSearch } = require('./search');

const maxFile = 5 * 1024 * 1024;
const maxIndex = 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const absent = error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function contains(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function canonical(file) {
  try { return fs.realpathSync.native(file); }
  catch (error) {
    if (!absent(error)) throw error;
    const parent = path.dirname(file);
    return parent === file ? file : path.join(canonical(parent), path.basename(file));
  }
}

function owned(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function assertFolderAllowed(db, root) {
  const hub = path.dirname(db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file);
  const privateRoots = [path.join(os.homedir(), '.spar'), hub];
  const systemRoots = process.platform === 'win32'
    ? [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData]
    : ['/bin', '/sbin', '/usr', '/etc', '/lib', '/lib64', '/proc', '/sys', '/dev', '/boot',
      '/System', '/Library', '/Applications', '/var', '/private', '/run', '/root', '/opt', '/tmp'];
  // Account-owned temporary workspaces can sit below a system root.
  const temp = canonical(os.tmpdir());
  const userTemp = process.platform !== 'win32' &&
    ['/tmp', '/var/tmp', '/var/folders'].some(base => contains(canonical(base), temp)) &&
    temp !== root && contains(temp, root);
  if (root === path.parse(root).root ||
      privateRoots.map(canonical).some(dir => contains(dir, root) || contains(root, dir)) ||
      systemRoots.filter(Boolean).map(canonical).some(dir =>
        contains(root, dir) || (contains(dir, root) && !(userTemp && contains(dir, temp))))) {
    throw new Error('Choose a folder outside system folders, ~/.spar and the hub folder.');
  }
}

function validRelative(relative) {
  return typeof relative === 'string' && !/[\\\0]/.test(relative) && !/^[a-z]:\//i.test(relative) && relative.split('/').every(part =>
    part && !part.startsWith('.') && part.toLowerCase() !== 'node_modules' &&
    (process.platform !== 'win32' || (!/[:]|[. ]$/.test(part) && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))));
}

function directory(root) {
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || fs.realpathSync.native(root) !== root) return null;
  return stat;
}

function addFolder(db, project, input) {
  const root = fs.realpathSync.native(input);
  assertFolderAllowed(db, root);
  const stat = directory(root);
  if (!stat || !owned(stat)) throw new Error('Choose a directory you own.');
  if (root.split(path.sep).some(part => part.toLowerCase() === '.git')) {
    throw new Error('Choose a folder outside Git metadata.');
  }
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    if (!directory(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.toLowerCase() === '.git') throw new Error('Choose a folder without a .git entry.');
      const child = path.join(dir, name);
      if (fs.lstatSync(child).isDirectory()) pending.push(child);
    }
  }
  db.prepare('INSERT INTO project_folders VALUES (?, ?, ?) ON CONFLICT(project_id, path) DO NOTHING')
    .run(randomUUID(), project, root);
  return db.prepare('SELECT id, path FROM project_folders WHERE project_id = ? AND path = ?').get(project, root);
}

function listFolders(db, project) {
  return db.prepare('SELECT id, path FROM project_folders WHERE project_id = ? ORDER BY path').all(project);
}

function removeFolder(db, project, input) {
  const absolute = path.resolve(input);
  const direct = db.prepare('DELETE FROM project_folders WHERE project_id = ? AND path = ?');
  return transaction(db, () => ({
    removed: (direct.run(project, absolute).changes || direct.run(project, canonical(absolute)).changes) > 0
  }));
}

// Verify the path before and after opening and reading. The descriptor must
// still refer to the same regular file, and no read can grow past the size cap.
function load(root, relative) {
  const file = path.join(root, relative);
  const flags = fs.constants;
  const identity = stat => [stat.dev, stat.ino, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  try {
    let parent = root;
    for (const part of relative.split('/').slice(0, -1)) {
      if (!directory(parent)) return { status: 'missing' };
      parent = path.join(parent, part);
    }
    if (!directory(parent)) return { status: 'missing' };
    const before = fs.lstatSync(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || fs.realpathSync.native(file) !== file) {
      return { status: 'missing' };
    }
    if (before.size > maxFile) return { status: 'changed' };
    const fd = fs.openSync(file, flags.O_RDONLY | (flags.O_NOFOLLOW ?? 0) | (flags.O_NONBLOCK ?? 0));
    try {
      if (identity(fs.fstatSync(fd, { bigint: true })) !== identity(before) ||
          fs.realpathSync.native(file) !== file) return { status: 'changed' };
      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset);
        if (!count) return { status: 'changed' };
        offset += count;
      }
      if (identity(fs.fstatSync(fd, { bigint: true })) !== identity(before) ||
          identity(fs.lstatSync(file, { bigint: true })) !== identity(before) ||
          fs.realpathSync.native(file) !== file) return { status: 'changed' };
      return { bytes, mtime: before.mtime.toISOString() };
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (absent(error)) return { status: 'missing' };
    throw error;
  }
}

function textOf(bytes) {
  try {
    const text = decoder.decode(bytes);
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return text;
  } catch { /* Invalid UTF-8 is binary. */ }
  return null;
}

function* walk(root) {
  const pending = [''];
  while (pending.length) {
    const prefix = pending.pop();
    const dir = path.join(root, prefix);
    try {
      if (!directory(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const relative = prefix ? prefix + '/' + entry.name : entry.name;
        if (!validRelative(relative)) continue;
        if (entry.isDirectory()) pending.push(relative);
        if (entry.isFile()) yield relative;
      }
    } catch (error) {
      if (!absent(error)) throw error;
    }
  }
}

function scanFiles(db, project) {
  return transaction(db, () => {
    const upsert = db.prepare(`
      INSERT INTO project_files (folder_id, relative_path, size, mtime, sha256, kind, scanned_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(folder_id, relative_path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime,
        sha256 = excluded.sha256, kind = excluded.kind, scanned_at = excluded.scanned_at, missing = 0
      RETURNING id
    `);
    const index = db.prepare('INSERT INTO project_files_fts (rowid, relative_path, body) VALUES (?, ?, ?)');
    const scanned = now();
    let files = 0;
    let missing = 0;
    for (const folder of listFolders(db, project)) {
      assertFolderAllowed(db, folder.path);
      db.prepare('UPDATE project_files SET missing = 1 WHERE folder_id = ?').run(folder.id);
      db.prepare('DELETE FROM project_files_fts WHERE rowid IN (SELECT id FROM project_files WHERE folder_id = ?)').run(folder.id);
      for (const relative of walk(folder.path)) {
        const { bytes, mtime } = load(folder.path, relative);
        if (!bytes) continue;
        const text = textOf(bytes);
        const { id } = upsert.get(folder.id, relative, bytes.length, mtime, hash(bytes),
          text === null ? 'binary' : 'text', scanned);
        index.run(id, relative, bytes.length <= maxIndex ? text : null);
        files++;
      }
      missing += db.prepare('SELECT count(*) AS n FROM project_files WHERE folder_id = ? AND missing = 1').get(folder.id).n;
    }
    return { files, missing };
  });
}

const fileIdSchema = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const filePathSchema = { type: 'string', minLength: 1, maxLength: 256 };
const fileSelector = { file_id: fileIdSchema, relative_path: filePathSchema, folder_id: filePathSchema };

const metadata = 'f.id AS file_id, d.project_id AS project, f.folder_id, f.relative_path, f.sha256, f.scanned_at, f.size, f.mtime, f.kind';
const fileJoin = 'project_files f JOIN project_folders d ON d.id = f.folder_id';

function listFiles(db, project, { path_prefix: prefix = '', offset = 0, limit = 20, count = false }) {
  if (prefix && !validRelative(prefix.replace(/\/$/, ''))) throw new Error('Invalid relative path prefix.');
  const where = `FROM ${fileJoin} WHERE d.project_id = ? AND f.missing = 0 AND instr(f.relative_path, ?) = 1`;
  if (count) return db.prepare(`SELECT count(*) AS total ${where}`).get(project, prefix).total;
  return db.prepare(`SELECT ${metadata} ${where}
    ORDER BY f.relative_path, f.folder_id LIMIT ? OFFSET ?`).all(project, prefix, limit, offset);
}

// Match excerpts with the same tokenizer as the persistent index. The
// temporary index contains at most one verified file and lives only in memory.
function excerptOf(row, root, index, phrase) {
  if (row.kind !== 'text' || row.size > maxIndex) return row.relative_path;
  let source;
  try { source = load(root, row.relative_path); } catch { return row.relative_path; }
  if (!source.bytes || hash(source.bytes) !== row.sha256) return row.relative_path;
  index.clear.run();
  index.insert.run(decoder.decode(source.bytes));
  const match = index.find.get(phrase)?.excerpt;
  if (!match) return row.relative_path;
  const hit = match.indexOf('\x01');
  const start = match.lastIndexOf('\n', hit - 1) + 1;
  const end = match.indexOf('\n', hit);
  return match.slice(Math.max(start, hit - 240), end < 0 ? undefined : end)
    .replace(/[\x01\x02]/g, '').slice(0, 512);
}

function searchFiles(db, account, project, { query, offset = 0, limit = 20, count = false }) {
  const started = performance.now();
  const trimmed = query.trim();
  try {
    // Accept a literal phrase, including punctuation, instead of an FTS expression.
    const phrase = '"' + trimmed.replaceAll('"', '""') + '"';
    const where = `FROM project_files_fts JOIN (${fileJoin}) ON f.id = project_files_fts.rowid
      JOIN access_grants g ON g.project_id = d.project_id AND g.provider_account_id = ?
      WHERE project_files_fts MATCH ? AND (? IS NULL OR d.project_id = ?) AND f.missing = 0`;
    if (count) return db.prepare(`SELECT count(*) AS total ${where}`).get(account, phrase, project, project).total;
    const rows = db.prepare(`SELECT ${metadata}, d.path ${where}
      ORDER BY f.relative_path, f.folder_id LIMIT ? OFFSET ?
    `).all(account, phrase, project, project, limit, offset);
    if (!rows.length) return [];

    const excerpts = new (sqlite())(':memory:');
    try {
      excerpts.exec('CREATE VIRTUAL TABLE file_excerpt USING fts5(body)');
      const index = {
        clear: excerpts.prepare('DELETE FROM file_excerpt'),
        insert: excerpts.prepare('INSERT INTO file_excerpt (body) VALUES (?)'),
        find: excerpts.prepare(`
          SELECT snippet(file_excerpt, 0, char(1), char(2), '…', 16) AS excerpt
          FROM file_excerpt WHERE file_excerpt MATCH ?
        `)
      };
      return rows.map(({ path: root, ...row }) => ({ ...row, excerpt: excerptOf(row, root, index, phrase) }));
    } finally {
      excerpts.close();
    }
  } finally {
    logSearch('project_files', count, trimmed.length, started);
  }
}

function resolveFile(db, project, { file_id: fileId = null, relative_path: relative, folder_id: folder = null }) {
  if (fileId === null && !validRelative(relative)) throw new Error('Invalid relative path.');
  if (fileId !== null && (relative !== undefined || folder !== null)) {
    throw new Error('Supply a file_id or a relative_path with optional folder_id.');
  }
  const rows = db.prepare(`SELECT ${metadata}, d.path, f.missing FROM ${fileJoin}
    WHERE d.project_id = ? AND ${fileId === null ? 'f.relative_path = ?' : 'f.id = ?'} AND (? IS NULL OR d.id = ?)
    ORDER BY f.missing LIMIT 2`).all(project, fileId ?? relative, folder, folder);
  if (rows.length === 2 && !rows[0].missing && !rows[1].missing) {
    throw new Error('Path is shared from more than one folder. Supply folder_id.');
  }
  return rows[0];
}

function readFile(db, project, args, maxBytes) {
  const { file_id, relative_path, start_line: first = 1, end_line: last, offset = 0 } = args;
  if (last !== undefined && last < first) throw new Error('End line must follow the start line.');
  const row = resolveFile(db, project, args);
  if (!row) return { status: 'missing', project, ...(file_id === undefined ? { relative_path } : { file_id }) };
  const { path: root, missing, ...info } = row;
  if (missing || !validRelative(info.relative_path)) return { ...info, status: 'missing' };
  let source;
  try { source = load(root, info.relative_path); }
  catch { return { ...info, status: 'missing' }; }
  if (source.status === 'missing') return { ...info, status: 'missing' };
  if (!source.bytes || hash(source.bytes) !== info.sha256) {
    return { ...info, status: 'changed', message: 'File changed since scan, rescan.' };
  }
  if (info.kind !== 'text') return { ...info, status: 'binary', message: 'Only text files can be read.' };

  const bytes = source.bytes;
  let start = 0;
  for (let line = 1; line < first && start < bytes.length; line++) {
    const newline = bytes.indexOf(10, start);
    start = newline < 0 ? bytes.length : newline + 1;
  }
  let end = bytes.length;
  if (last !== undefined) {
    let cursor = start;
    for (let line = first; line <= last && cursor < end; line++) {
      const newline = bytes.indexOf(10, cursor);
      cursor = newline < 0 ? end : newline + 1;
    }
    end = cursor;
  }
  if (offset > end - start || (offset < end - start && (bytes[start + offset] & 0xc0) === 0x80)) {
    throw new Error('Invalid file page offset.');
  }
  const from = start + offset;
  let to = Math.min(end, from + maxBytes);
  while (to < end && (bytes[to] & 0xc0) === 0x80) to--;
  return { ...info, status: 'ok', text: decoder.decode(bytes.subarray(from, to)),
    next_offset: to < end ? to - start : null };
}

module.exports = { fileSelector, addFolder, listFolders, removeFolder, scanFiles, listFiles, searchFiles, resolveFile, readFile };
