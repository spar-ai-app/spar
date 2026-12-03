'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

module.exports = function testProjectFiles({ db, cli, command, mcp, ok }) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-project-files-'));
  try {
    const root = path.join(workspace, 'shared');
    const privateRoot = path.join(workspace, 'private');
    const gitRoot = path.join(workspace, 'repo');
    const { id: project } = cli('project', 'add', 'Shared files');
    cli('project', 'add', 'Private files');
    cli('grant', 'Reader', 'Shared files');
    const owner = (verb, ...args) => cli('project', 'folder', verb, 'Shared files', ...args);
    const scan = () => cli('project', 'files', 'scan', 'Shared files');
    const call = (name, args = {}, label = 'Reader') =>
      mcp(label, [[name + '_project_file' + (name === 'read' ? '' : 's'), { project, ...args }]])[0];
    const write = (name, text) => {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    const denied = (candidate, message) => {
      const result = command('project', 'folder', 'add', 'Shared files', candidate);
      assert.equal(result.status, 2, result.stdout);
      assert.match(result.stderr, message);
    };

    fs.mkdirSync(path.join(gitRoot, 'nested', '.git'), { recursive: true });
    fs.mkdirSync(privateRoot);
    fs.writeFileSync(path.join(privateRoot, 'private.txt'), 'confidential orchard');
    const hub = path.dirname(db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file);
    const homeSpar = path.join(workspace, 'pretend-home', '.spar');
    fs.mkdirSync(homeSpar, { recursive: true });
    const pretendHome = path.dirname(homeSpar);
    const privateAdd = spawnSync(process.execPath, [
      ...process.execArgv.filter(arg => arg === '--experimental-sqlite'), path.join(__dirname, '../bin/spar.js'),
      'project', 'folder', 'add', 'Shared files', homeSpar
    ], { encoding: 'utf8', env: { ...process.env, HOME: pretendHome, USERPROFILE: pretendHome, SPAR_HUB_DIR: hub } });
    assert.equal(privateAdd.status, 2);
    assert.match(privateAdd.stderr, /~\/.spar/);
    denied(hub, /system folders/);
    denied(path.parse(workspace).root, /system folders/);
    denied(process.platform === 'win32' ? process.env.SystemRoot : '/etc', /system folders/);
    for (const candidate of [gitRoot, path.join(gitRoot, 'nested'), path.join(gitRoot, 'nested', '.git')]) {
      denied(candidate, /Git metadata|\.git entry/);
    }
    const text = 'First line\r\nSilver orchard blooms.\nThe decafeteria opened.\nFresh café beans.\nLast line';
    const largeText = 'x'.repeat(65535) + '🌱' + 'y'.repeat(100);
    write('docs/notes.txt', text);
    write('assets/icon.bin', Buffer.from([0, 128, 255]));
    write('long.txt', largeText);
    write('unindexed.txt', 'unindexedword ' + 'z'.repeat(1024 * 1024));
    for (const name of ['.hidden', '.hidden-dir/file', 'node_modules/pkg/file']) write(name, 'ignoredword');
    write('limit.txt', '');
    fs.truncateSync(path.join(root, 'limit.txt'), 5 * 1024 * 1024 + 1);
    let input = root;
    if (process.platform !== 'win32') {
      fs.symlinkSync(privateRoot, path.join(root, 'linked-dir'), 'dir');
      fs.symlinkSync(path.join(privateRoot, 'private.txt'), path.join(root, 'linked.txt'));
      input = path.join(workspace, 'alias');
      fs.symlinkSync(root, input, 'dir');
    }
    const folder = owner('add', input);
    assert.equal(folder.path, fs.realpathSync.native(root));
    assert.deepEqual(owner('add', root), folder);
    assert.deepEqual(owner('list'), [folder]);
    cli('project', 'folder', 'add', 'Private files', privateRoot);
    cli('project', 'files', 'scan', 'Private files');
    write('.git/config', 'ignoredword');
    assert.deepEqual(scan(), { files: 4, missing: 0 });

    const found = call('list', { path_prefix: 'docs/', limit: 1 }).items[0];
    assert.equal(found.project, project);
    assert.equal(found.folder_id, folder.id);
    assert.equal(found.relative_path, 'docs/notes.txt');
    assert.equal(found.kind, 'text');
    assert.equal(found.size, Buffer.byteLength(text));
    assert.equal(found.mtime, fs.statSync(path.join(root, found.relative_path), { bigint: true }).mtime.toISOString());
    assert.equal(found.sha256, createHash('sha256').update(text).digest('hex'));
    assert.ok(Number.isFinite(Date.parse(found.scanned_at)));
    assert.deepEqual(call('list', { limit: 1, offset: 1 }).items, [found]);
    assert.deepEqual(call('list').items.map(row => row.relative_path),
      ['assets/icon.bin', 'docs/notes.txt', 'long.txt', 'unindexed.txt']);
    assert.equal(call('search', { query: 'silver orchard' }).items[0].excerpt, 'Silver orchard blooms.');
    assert.equal(call('search', { query: 'cafe' }).items[0].excerpt, 'Fresh café beans.');
    const byName = call('search', { query: 'notes.txt' }).items[0];
    assert.equal(byName.sha256, found.sha256);
    assert.equal(byName.excerpt, 'docs/notes.txt');
    // The hub keeps tokens only: no shadow content table and no stored text.
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'project_files_fts_content'").get().n, 0);
    assert.ok(db.prepare('SELECT body FROM project_files_fts').all().every(row => row.body === null));
    assert.equal(call('search', { query: 'icon.bin' }).items[0].excerpt, 'assets/icon.bin');
    assert.equal(call('search', { query: 'unindexed.txt' }).items[0].excerpt, 'unindexed.txt');
    assert.deepEqual(call('search', { query: 'unindexedword' }).items, []);
    assert.deepEqual(call('search', { query: 'orchard', project: undefined }).items.map(row => row.project), [project]);
    assert.match(call('list', {}, 'Outsider').error, /Access denied/);
    assert.match(call('search', { query: 'orchard', project: 'Private files' }).error, /Access denied/);
    assert.match(call('read', { relative_path: 'private.txt', project: 'Private files' }).error, /Access denied/);

    const read = (relative_path, args) => call('read', { relative_path, ...args });
    const line = read(found.relative_path, { start_line: 2, end_line: 2 });
    assert.equal(line.text, 'Silver orchard blooms.\n');
    assert.equal(line.sha256, found.sha256);
    assert.equal(line.next_offset, null);
    assert.equal(read('assets/icon.bin').status, 'binary');
    const page = read('long.txt');
    assert.equal(Buffer.byteLength(page.text), 65535);
    assert.equal(page.text + read('long.txt', { offset: page.next_offset }).text, largeText);
    for (const invalid of ['../private.txt', '/etc/hosts', 'docs/../notes.txt', 'C:/notes.txt', 'docs\\notes.txt', 'a\0b']) {
      assert.match(read(invalid).error, /Invalid relative path/);
    }
    write(found.relative_path, 'Replacement content');
    assert.match(read(found.relative_path).message, /changed since scan, rescan/);
    assert.equal(call('search', { query: 'silver orchard' }).items[0].excerpt, found.relative_path);
    fs.unlinkSync(path.join(root, 'long.txt'));
    assert.equal(read('long.txt').status, 'missing');
    if (process.platform !== 'win32') {
      fs.unlinkSync(path.join(root, found.relative_path));
      fs.symlinkSync(path.join(privateRoot, 'private.txt'), path.join(root, found.relative_path));
      assert.equal(read(found.relative_path).status, 'missing');
      fs.unlinkSync(path.join(root, found.relative_path));
      write(found.relative_path, 'Replacement content');
    }
    if (process.platform !== 'win32') {
      const docs = path.join(root, 'docs');
      fs.renameSync(docs, path.join(workspace, 'moved'));
      fs.symlinkSync(path.join(workspace, 'moved'), docs, 'dir');
      assert.equal(read(found.relative_path).status, 'missing');
      fs.unlinkSync(docs);
      fs.renameSync(path.join(workspace, 'moved'), docs);
    }
    assert.deepEqual(scan(), { files: 3, missing: 1 });
    assert.equal(read(found.relative_path).text, 'Replacement content');
    assert.deepEqual(call('search', { query: 'orchard' }).items, []);
    assert.equal(call('search', { query: 'replacement' }).items[0].relative_path, found.relative_path);
    assert.equal(db.prepare('SELECT missing FROM project_files WHERE relative_path = ?').get('long.txt').missing, 1);
    const other = path.join(workspace, 'other');
    fs.mkdirSync(path.join(other, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(other, found.relative_path), 'Another folder');
    const second = owner('add', other);
    assert.deepEqual(scan(), { files: 4, missing: 1 });
    assert.match(read(found.relative_path).error, /Supply folder_id/);
    assert.equal(read(found.relative_path, { folder_id: second.id }).text, 'Another folder');
    assert.deepEqual(owner('remove', other), { removed: true });
    assert.deepEqual(owner('remove', input), { removed: true });
    assert.deepEqual(owner('list'), []);
    assert.deepEqual(call('list').items, []);
    assert.deepEqual(call('search', { query: 'replacement' }).items, []);
    assert.ok(fs.existsSync(path.join(root, found.relative_path)));
    ok('project files support owner folders, safe scans, grant-scoped list, search and verified paginated reads');
  } finally {
    fs.rmSync(workspace, { force: true, recursive: true });
  }
};
