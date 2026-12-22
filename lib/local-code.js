'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { gitWithoutFilters, runUnderProfile, which, inWritable } = require('./run');
const { promptBytes, OUTPUT_RESERVE } = require('./roster');
const { privateMatchPath } = require('./hub/artifacts');
const { sbplString } = require('./agents');

const WIN_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function noRetry(message) {
  return Object.assign(new Error(message), { noRetry: true });
}

function cleanGitError(err, fallback) {
  const lines = String(err || '').split(/\r?\n/)
    .filter(line => line && !/^git: error: couldn't create cache file /.test(line));
  return lines.join('\n') || fallback;
}

async function git(top, args, input) {
  const result = await gitWithoutFilters(args, top, input);
  if (result.code !== 0) throw new Error(cleanGitError(result.err, 'git ' + args[0] + ' failed'));
  return result;
}

function validText(text) {
  return typeof text === 'string' && !/[\0\ufffd\x1b]/.test(text) && Buffer.from(text).toString() === text;
}

function readRegularFile(file, maxBytes) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Unsafe target');
    if (maxBytes === undefined) return fs.readFileSync(fd);
    const bytes = Buffer.alloc(Math.min(maxBytes, stat.size + 1));
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    return { bytes: bytes.subarray(0, count), size: stat.size };
  } finally { fs.closeSync(fd); }
}

function safePathName(name) {
  if (!name || name.startsWith('/') || name.endsWith('/') || name.includes('\\')) throw new Error('Unsafe path ' + name);
  for (const part of name.split('/')) {
    if (!/^[\w.@+ -]+$/.test(part) || part !== part.trim() || part.endsWith('.') ||
        /^(?:\.{1,2}|\.git|\.gitmodules|\.gitattributes|git~1)$/i.test(part) || WIN_RESERVED.test(part)) {
      throw new Error('Unsafe path ' + name);
    }
  }
}

function target(top, name, index) {
  safePathName(name);
  let file = top, relative = '';
  for (const part of name.split('/')) {
    file = path.join(file, part);
    relative = relative ? relative + '/' + part : part;
    const mode = index.get(relative);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (mode && !/^100(644|755)$/.test(mode)) throw new Error('Link or submodule ' + relative);
    if (!stat) continue;
    if (relative === name ? !stat.isFile() || !mode || stat.nlink !== 1 : !stat.isDirectory() || fs.existsSync(path.join(file, '.git'))) {
      throw new Error('Unsafe target ' + relative);
    }
  }
  return file;
}

// Check base settings before using them in the confined npm run.
function checkSettings(text) {
  if (/(?:_auth|password|token|username|keyfile|certfile|secret|:\/\/[^/\s]+@)/i.test(text)) {
    throw noRetry('Private npm settings refused');
  }
}

// Consume every line, including hunk counts. Never pass unparsed Git metadata to apply.
function parse(text, allowed) {
  if (!validText(text)) throw new Error('Expected UTF-8 text');
  const parts = text.replaceAll('\r\n', '\n').split('```');
  if (parts.length !== 3 || !parts[1].startsWith('diff\n') || !parts[1].endsWith('\n') ||
      (parts[0] && !parts[0].endsWith('\n')) || (parts[2] && !parts[2].startsWith('\n')) ||
      /^(?:--- |\+\+\+ |@@ |diff --git |GIT binary patch)/m.test(parts[0] + '\n' + parts[2])) {
    throw new Error('Expected one fenced diff');
  }
  const diff = parts[1].slice(5), lines = diff.slice(0, -1).split('\n'), files = [], seen = new Set();
  let i = 0;
  while (i < lines.length) {
    const header = lines[i].startsWith('diff --git ') ? lines[i++] : null;
    let fileOp = null;
    if (header) {
      if (lines[i] === 'new file mode 100644') { fileOp = 'new'; i++; }
      else if (/^deleted file mode 100(?:644|755)$/.test(lines[i])) { fileOp = 'del'; i++; }
      if (/^index [a-f0-9]+\.\.[a-f0-9]+(?: 100(?:644|755))?$/.test(lines[i])) i++;
    }
    const old = /^--- (?:a\/(.+)|(\/dev\/null))$/.exec(lines[i++]);
    const next = /^\+\+\+ (?:b\/(.+)|(\/dev\/null))$/.exec(lines[i++]);
    const name = old?.[1] || next?.[1];
    if (!old || !next || !name || (old[1] && next[1] && old[1] !== next[1]) ||
        (fileOp === 'new' && !old[2]) || (fileOp === 'del' && !next[2]) ||
        (header && header !== 'diff --git a/' + name + ' b/' + name)) throw new Error('Invalid diff headers');
    const lower = name.toLowerCase();
    if (seen.has(lower)) throw new Error('Duplicate target ' + name);
    safePathName(name);
    if (!allowed(name)) throw new Error('Outside --write-scope: ' + name);
    if (path.basename(name).toLowerCase() === '.npmrc') throw noRetry('Changes to .npmrc are refused');
    if (privateMatchPath(name)) throw new Error('Private or generated target refused');
    seen.add(lower);
    files.push(name);
    let edits = 0;
    do {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/.exec(lines[i++]);
      if (!hunk) throw new Error('Invalid hunk for ' + name);
      let a = Number(hunk[1] ?? 1), b = Number(hunk[2] ?? 1), hunkEdits = 0;
      while (a || b) {
        const sign = lines[i++]?.[0];
        if (!sign || !' +-'.includes(sign) || (sign !== '+' && --a < 0) || (sign !== '-' && --b < 0)) throw new Error('Bad hunk counts for ' + name);
        if (sign !== ' ') hunkEdits++;
        if (lines[i] === '\\ No newline at end of file') i++;
      }
      if (!hunkEdits) throw new Error('Empty hunk for ' + name);
      edits += hunkEdits;
    } while (lines[i]?.startsWith('@@ '));
    if (!edits) throw new Error('No changes for ' + name);
  }
  if (!files.length) throw new Error('Expected one fenced diff');
  return { diff, files, explanation: (parts[0] + parts[2]).trim() };
}

function testProfile(top, dir, scratch, files, home = os.homedir()) {
  const extraRead = [dir];
  const npmRoot = path.dirname(path.dirname(files[1]));
  // Only grant the npm package itself. An arbitrary shim's parent may
  // contain unrelated user data, including credentials.
  if (path.basename(npmRoot) === 'npm' && files[1] === path.join(npmRoot, 'bin', 'npm-cli.js') &&
      npmRoot !== home && !inWritable(files[1], top)) extraRead.push(npmRoot);
  const ancestors = new Set();
  for (const p of extraRead) {
    for (let cur = path.posix.dirname(p); cur !== '/' && cur !== '.'; cur = path.posix.dirname(cur)) ancestors.add(cur);
  }
  const lit = p => '(literal ' + sbplString(p) + ')';
  const sub = p => '(subpath ' + sbplString(p) + ')';
  return [
    require('./confine-mac').profile({ home, scratch, files, offline: true }),
    ancestors.size ? '(allow file-read-metadata ' + [...ancestors].map(lit).join(' ') + ')' : '',
    '(allow file-read* ' + extraRead.map(sub).join(' ') + ')',
  ].filter(Boolean).join('\n');
}

// Read runner definitions from the pinned commit, before any proposed edits.
async function baseRunner(top, base, index) {
  const regular = name => /^100(644|755)$/.test(index.get(name));
  const read = async name => (await git(top, ['show', base + ':' + name])).raw;
  if (regular('package.json')) {
    const original = await read('package.json');
    let script;
    try { script = JSON.parse(original)?.scripts?.test; } catch { /* Invalid manifest. */ }
    if (typeof script === 'string' && script.trim()) {
      if (index.has('.npmrc') && !regular('.npmrc')) throw noRetry('Unsafe project .npmrc');
      const npmrc = regular('.npmrc') ? await read('.npmrc') : null;
      if (npmrc) checkSettings(npmrc);
      return { original, npmrc };
    }
  }
  const message = 'spar found no npm test script here, and local players can only code in npm repos for now.';
  throw Object.assign(noRetry(message), { refusalReason: message, tests: message });
}

function runTests(top, dir, { original, npmrc }, say) {
  function unavailable(reason) {
    const message = 'tests could not run on this host: npm ' + reason;
    throw Object.assign(noRetry(message), { refusalReason: message, tests: message });
  }
  const exe = which('npm');
  if (!exe) unavailable('is unavailable');
  const files = [process.execPath, exe].map(file => fs.realpathSync(file));
  if (files.some(file => inWritable(file, top))) unavailable('executable is in a writable location');
  // Keep lifecycle scripts pinned even if removed by the patch.
  const file = path.join(dir, 'package.json');
  const patched = fs.existsSync(file) ? readRegularFile(file) : null;
  const settings = path.join(dir, '.npmrc');
  const proposedSettings = fileState(settings);
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-tests-')));
  try {
    let definition = original;
    if (patched) {
      const parsed = JSON.parse(patched.toString());
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid package.json');
      definition = JSON.stringify({ ...parsed, scripts: JSON.parse(original).scripts });
    }
    fs.writeFileSync(file, definition);
    const profile = testProfile(top, dir, scratch, files);
    const pathDirs = [...new Set([path.dirname(files[0]), path.dirname(exe), ...files.slice(1).map(p => path.dirname(p)), '/usr/bin', '/bin'])]
      .filter(p => !inWritable(p, top));
    const env = { PATH: pathDirs.join(':'), HOME: scratch, TMPDIR: scratch };
    const user = path.join(scratch, 'userconfig');
    fs.writeFileSync(user, '', { flag: 'wx' });
    if (npmrc === null) fs.rmSync(settings, { force: true });
    else fs.writeFileSync(settings, npmrc);
    const testArgs = [files[1], '--userconfig', user, 'test'];
    let result;
    try {
      result = runUnderProfile(profile, files[0], testArgs, { cwd: dir, env });
    } catch { unavailable('sandbox could not start'); }
    if (result.error || result.code == null) unavailable('sandbox did not complete');
    if (result.code !== 0) {
      // sandbox-exec and ordinary test failures can both exit 1. Probe
      // independently so the proposed script cannot forge a host diagnostic.
      if (result.code === 1) {
        let probe;
        try {
          probe = runUnderProfile(profile, '/usr/bin/true', [], { cwd: dir, env });
        } catch { unavailable('sandbox could not start'); }
        if (probe.error || probe.code !== 0) unavailable('sandbox could not execute the test command');
      }
      if ([126, 127].includes(result.code)) unavailable('sandbox could not execute the test command');
      const tests = 'npm test failed. Output is not shown';
      throw Object.assign(new Error('Sandboxed ' + tests), { tests });
    }
    const status = 'npm test exited 0. Output is not shown';
    say(status + '.', 'tests');
    return status;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    if (proposedSettings) fs.writeFileSync(settings, proposedSettings.bytes);
    else fs.rmSync(settings, { force: true });
    if (patched) fs.writeFileSync(file, patched);
    else fs.rmSync(file, { force: true });
  }
}

async function indexEntries(top) {
  const entries = new Map();
  for (const item of (await git(top, ['ls-files', '-v', '-s', '-z'])).raw.split('\0').filter(Boolean)) {
    entries.set(item.slice(item.indexOf('\t') + 1), item);
  }
  return entries;
}

function fileState(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat ? { bytes: readRegularFile(file), mode: stat.mode } : null;
}

function sameFile(a, b) {
  return a === b || (a && b && a.mode === b.mode && a.bytes.equals(b.bytes));
}

async function snapshot(top, allowed, writer, task) {
  const base = (await git(top, ['rev-parse', 'HEAD'])).out;
  const index = new Map();
  for (const item of (await git(top, ['ls-tree', '-r', '-z', base])).raw.split('\0').filter(Boolean)) {
    index.set(item.slice(item.indexOf('\t') + 1), item.slice(0, 6));
  }
  const runner = await baseRunner(top, base, index);
  const initial = await indexEntries(top);
  function checkedTarget(name, entries, modes, root = top) {
    const file = target(root, name, index);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    const entry = entries.get(name);
    // ls-files -v uses lowercase for assume-unchanged and S for skip-worktree.
    const safe = index.has(name)
      ? entry?.startsWith('H ' + index.get(name) + ' ') && stat && [0o644, 0o755].includes(stat.mode & 0o7777)
      : !entry && !stat;
    if (!safe || entry !== initial.get(name)) throw noRetry('Unsafe target ' + name);
    // stat.mode includes the file type and all special permission bits.
    if (modes) {
      if (modes.has(name) && modes.get(name) !== stat?.mode) throw noRetry('Unsafe target ' + name);
      modes.set(name, stat?.mode);
    }
    return file;
  }
  function recheck(proposal, entries, dir) {
    for (const name of proposal.files) {
      checkedTarget(name, entries, proposal.baseModes);
      if (dir) checkedTarget(name, entries, proposal.baseModes, dir);
    }
  }
  const visible = [...index.keys()].filter(name => !privateMatchPath(name) && /^100(644|755)$/.test(index.get(name)));
  const names = visible.filter(name => allowed(name)).sort((a, b) => Number(task.includes(b)) - Number(task.includes(a)));
  const prompt = (request, repair) => {
    const prefix = request + '\n' + repair + '\nReturn exactly one fenced ```diff block with a unified diff, --- a/path and +++ b/path, no prose inside. Explain outside. No tools.\n';
    const note = '\n[File context truncated]';
    let room = 3 * (writer.context_tokens - 2 * Math.min(OUTPUT_RESERVE, Math.floor(writer.context_tokens / 4))) - promptBytes(prefix, note);
    if (room < 0) throw noRetry('Local code prompt exceeds context limit');
    let result = prefix;
    for (const name of names) {
      let file, sample;
      try {
        file = checkedTarget(name, initial);
        sample = readRegularFile(file, room + 1);
      } catch { continue; }
      if (sample.size > room && room < 64) return result + note;
      const content = '\nFile ' + name + '\n' + sample.bytes.toString();
      if (content.includes('\0')) continue;
      if (Buffer.byteLength(content) > room) return result + Buffer.from(content).subarray(0, Math.max(0, room - 3)).toString() + note;
      room -= Buffer.byteLength(content);
      result += content;
    }
    return result;
  };
  async function fresh() {
    if ((await git(top, ['rev-parse', 'HEAD'])).out !== base ||
        (await git(top, ['status', '--porcelain', '--ignore-submodules=dirty'])).out) throw noRetry('Stale base content');
  }
  async function stage(text, say) {
    const proposal = { ...parse(text, allowed), baseModes: new Map() };
    const entries = await indexEntries(top);
    for (const name of proposal.files) {
      checkedTarget(name, entries, proposal.baseModes);
    }
    say(proposal.diff.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
      ch => '\\x' + ch.charCodeAt(0).toString(16).padStart(2, '0')), 'diff');
    for (const name of proposal.files) {
      const file = target(top, name, index);
      if (index.has(name) && !validText(readRegularFile(file).toString('utf8'))) throw new Error('Binary or invalid UTF-8: ' + name);
    }
    say('Write scope passed.', 'scope');
    await fresh();
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-review-')));
    const close = () => fs.rmSync(dir, { recursive: true, force: true });
    try {
      if (visible.length) await git(top, ['checkout-index', '--prefix=' + dir + '/', '-z', '--stdin'], visible.join('\0') + '\0');
      for (const name of proposal.files) {
        if (index.has(name) && !readRegularFile(path.join(dir, name)).equals(readRegularFile(target(top, name, index)))) {
          throw noRetry('Stale base content for ' + name);
        }
      }
      await git(dir, ['init', '-q', '--template=']);
      recheck(proposal, await indexEntries(top), dir);
      const check = await gitWithoutFilters(['apply', '--check', '-'], dir, proposal.diff);
      if (check.code !== 0) {
        const detail = cleanGitError(check.err, 'patch does not apply');
        const error = new Error('Trial apply failed: ' + detail);
        // Only display a diagnostic for a validated target, never arbitrary stderr.
        for (const name of proposal.files) {
          const prefix = 'error: patch failed: ' + name + ':';
          const line = detail.split('\n').find(value => value.startsWith(prefix));
          if (line && /^\d+$/.test(line.slice(prefix.length))) { error.refusalReason = line; break; }
          if (detail.includes(name + ': patch does not apply')) error.refusalReason = name + ': patch does not apply';
        }
        throw error;
      }
      recheck(proposal, await indexEntries(top), dir);
      const context = [];
      let size = Buffer.byteLength(proposal.diff);
      function capture(label, name, exists) {
        const sample = exists && readRegularFile(path.join(dir, name), 16384);
        const content = sample ? sample.bytes.toString() + (sample.size > sample.bytes.length ? '\n[File text cut]' : '') : '[absent]';
        const section = '\n' + label + ' ' + name + '\n' + content;
        size += Buffer.byteLength(section);
        if (size > 96000) throw noRetry('Proposal exceeds review context limit');
        context.push(section);
      }
      for (const name of proposal.files) capture('Before', name, index.has(name));
      await git(dir, ['apply', '-'], proposal.diff);
      const expected = new Map();
      for (const name of proposal.files) {
        const file = path.join(dir, name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) throw new Error('Unexpected type for ' + name);
        capture('After', name, Boolean(stat));
        expected.set(name, stat ? (await git(top, ['hash-object', '--no-filters', '--', file])).out : null);
      }
      say('Trial apply passed.', 'trial');
      const tests = runTests(top, dir, runner, say);
      const configs = proposal.files.filter(name =>
        /^(?:package\.json|(?:gnu)?makefile|cargo\.toml|go\.mod|pyproject\.toml|setup\.cfg|tox\.ini)$/i.test(path.basename(name)) ||
        /test|spec|config|runner|jest|mocha|playwright/i.test(name));
      return { ...proposal, dir, close, expected, tests, configs, context: context.join('\n') };
    } catch (error) { close(); throw error; }
  }
  async function publish(proposal, guard, message, branch) {
    await guard();
    await fresh();
    const entries = await indexEntries(top);
    const before = new Map(), modes = new Map(index);
    for (const name of proposal.files) {
      before.set(name, fileState(checkedTarget(name, entries, proposal.baseModes)));
      if (!index.has(name)) modes.set(name, '100644');
    }
    await git(top, ['apply', '--index', '--check', '-'], proposal.diff);
    const createdDirs = new Set();
    for (const name of proposal.files) {
      for (let dir = path.dirname(path.join(top, name)); dir !== top && !fs.existsSync(dir); dir = path.dirname(dir)) {
        createdDirs.add(dir);
      }
    }
    function verifyModes() {
      for (const name of proposal.files) {
        const file = target(top, name, modes);
        const expected = proposal.expected.get(name) === null ? undefined : (proposal.baseModes.get(name) ?? 0o100644);
        if (fs.lstatSync(file, { throwIfNoEntry: false })?.mode !== expected) throw new Error('Mode changed for ' + name);
      }
    }
    recheck(proposal, await indexEntries(top));
    let appliedIndex;
    const applied = new Map();
    try {
      await git(top, ['apply', '--index', '-'], proposal.diff);
      for (const name of proposal.files) applied.set(name, fileState(target(top, name, modes)));
      appliedIndex = await indexEntries(top);
      await guard();
      verifyModes();
      // Bind publication to the exact tree checked here, including the old HEAD.
      const tree = (await git(top, ['write-tree'])).out;
      const changed = (await git(top, ['diff-tree', '-r', '--raw', '--no-abbrev', '--no-renames', '-z', base, tree])).raw.split('\0');
      if (changed.length !== proposal.files.length * 2 + 1) throw new Error('Staged paths changed');
      for (let i = 0; i < changed.length - 1; i += 2) {
        const [, mode, , blob] = changed[i].split(' ');
        const name = changed[i + 1], expected = proposal.expected.get(name);
        if (expected === undefined || (expected === null ? mode !== '000000' : blob !== expected || mode !== (index.get(name) || '100644'))) {
          throw new Error('Staged content changed for ' + name);
        }
      }
      verifyModes();
      const commit = await git(top, ['-c', 'user.name=spar', '-c', 'user.email=spar@localhost', 'commit-tree', tree, '-p', base, '-m', message]);
      await guard();
      verifyModes();
      await git(top, ['update-ref', '--no-deref', 'refs/heads/' + branch, commit.out, base]);
    } catch (error) {
      const failures = new Set();
      const undo = [];
      const currentIndex = await indexEntries(top).catch(() => null);
      for (const [name, prior] of before) {
        // Restore the index and worktree independently. A later edit belongs to the user.
        const expected = proposal.expected.get(name);
        const staged = expected ? 'H ' + modes.get(name) + ' ' + expected + ' 0\t' + name : undefined;
        const owned = appliedIndex ? appliedIndex.get(name) : staged;
        if (currentIndex && currentIndex.get(name) === owned) {
          undo.push(entries.get(name)?.slice(2) || '0 ' + '0'.repeat(base.length) + '\t' + name);
        } else if (!currentIndex || currentIndex.get(name) !== entries.get(name)) failures.add('index for ' + name);
        try {
          const file = target(top, name, modes);
          const current = fileState(file);
          if (sameFile(current, prior)) continue;
          const written = applied.get(name);
          const matches = applied.has(name)
            ? (written ? current?.bytes.equals(written.bytes) : !current)
            : current ? (await git(top, ['hash-object', '--no-filters', '--', file])).out === expected : expected === null;
          if (!matches) { failures.add(name); continue; }
          if (!prior) fs.unlinkSync(file);
          else {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, prior.bytes);
            fs.chmodSync(file, prior.mode);
          }
        } catch { failures.add(name); }
      }
      try {
        if (undo.length) await git(top, ['update-index', '-z', '--index-info'], undo.join('\0') + '\0');
        const restored = await indexEntries(top);
        for (const name of proposal.files) {
          if (restored.get(name) !== entries.get(name)) failures.add('index for ' + name);
        }
      } catch {
        failures.add('index for ' + proposal.files.join(', '));
      }
      for (const [name, prior] of before) {
        try {
          if (!sameFile(fileState(target(top, name, modes)), prior)) failures.add(name);
        } catch { failures.add(name); }
      }
      for (const dir of [...createdDirs].sort((a, b) => b.length - a.length)) {
        try { fs.rmdirSync(dir); } catch (e) {
          if (!['ENOENT', 'ENOTEMPTY'].includes(e.code)) failures.add(path.relative(top, dir));
        }
      }
      if (failures.size) {
        const reason = 'Rollback failed for ' + [...failures].join(', ');
        throw Object.assign(noRetry(error.message + '. ' + reason), { refusalReason: reason });
      }
      throw error;
    }
  }
  return { prompt, stage, publish };
}

module.exports = { snapshot, testProfile };
